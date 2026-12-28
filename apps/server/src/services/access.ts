import { Prisma } from '../generated/prisma/client.js';
import type { Member, VaultGrant } from '../generated/prisma/client.js';
import { env } from '../lib/env.js';
import { ApiError } from '../lib/errors.js';
import { clockRevision } from '../lib/revision.js';
import { MANAGERS } from '../wirecloud/access.js';
import { record } from './AuditService.js';

// Who may do what with which vault. Whoever changes something of it locks the
// organisation first (`lockOrg`), and whoever writes into its vaults shares that
// lock (`shareOrgs`) and reads the access only then.

type Tx = Prisma.TransactionClient;

/// Each includes those before it.
export const RIGHTS = ['read', 'write', 'manage'] as const;
export type Right = (typeof RIGHTS)[number];

const rank = (right: string) => RIGHTS.indexOf(right as Right);

/// 403 `A-NATR` if the right is weaker than `needed`.
export function requireRight({ right }: Access, needed: Right): void {
	if (!allows(right, needed)) throw new ApiError(403, 'A-NATR');
}

export const allows = (right: Right, needed: Right) =>
	rank(right) >= rank(needed);

/// The best one first, among those with the same right.
const WAYS = ['user', 'member', 'team', 'org'] as const;

export interface Access {
	right: Right;
	/// `user`: a private vault of the person
	via: (typeof WAYS)[number];
	/// Which it comes from, not for `user`
	grant?: VaultGrant;
}

/// What it takes to know what a membership reaches.
export const WITH_KEYS = {
	orgKeyGrants: true,
	organization: { include: { orgKey: true } },
} satisfies Prisma.MemberInclude;
export type MemberWithKeys = Prisma.MemberGetPayload<{
	include: typeof WITH_KEYS;
}>;

/// Who may have the org key: managers, and the provisioner.
export const mayHold = ({ role, service }: Pick<Member, 'role' | 'service'>) =>
	service || MANAGERS.includes(role);
export const MAY_HOLD = {
	OR: [{ role: { in: MANAGERS } }, { service: true }],
} satisfies Prisma.MemberWhereInput;

/// The current org key with the member's own wrap, null for who may not hold it or
/// has none.
export function heldKey(member: MemberWithKeys) {
	const { orgKeyGrants, organization } = member;
	const { orgKey } = organization;
	const own = orgKeyGrants.find(({ keyId }) => keyId === orgKey?.keyId);
	return orgKey && own && mayHold(member) ? { ...orgKey, own } : null;
}

/// Those of these memberships whose key the person can open, also while they rest. After a
/// recovery elsewhere it can still be sealed to an old user key. Who cannot open it holds
/// neither the org key nor that of a team, though the wraps are there.
export async function canOpen(tx: Tx, ids: string[]): Promise<Set<string>> {
	if (!ids.length) return new Set();
	const found = await tx.$queryRaw<{ memberId: string }[]>`
		SELECT mk.memberId
		FROM MembershipKey mk
		JOIN Member m ON m.id = mk.memberId
		JOIN UserKeys k ON k.userId = m.userId AND k.keyId = mk.userKeyId
		WHERE mk.memberId IN (${Prisma.join(ids)})`;
	return new Set(found.map(({ memberId }) => memberId));
}

/// Who holds the current org key (`canOpen`), also while the membership rests. Not the
/// provisioner: nobody can do anything with the key there.
export async function holders(
	tx: Tx,
	organizationId: string
): Promise<string[]> {
	const orgKey = await tx.orgKey.findUnique({ where: { organizationId } });
	if (!orgKey) return [];
	const grants = await tx.orgKeyGrant.findMany({
		where: {
			organizationId,
			keyId: orgKey.keyId,
			member: { service: false },
		},
		select: { memberId: true },
	});
	return [
		...(await canOpen(
			tx,
			grants.map(({ memberId }) => memberId)
		)),
	];
}

interface TeamWrap {
	teamId: string;
	memberId: string;
	keyId: number;
	publicKey: string;
	from: string;
	wrap: string;
}

/// The wraps of the current key of teams that members have for themselves, by team:
/// all of these members, or all in these teams. Only of who is still in the team, also
/// while the membership rests. This is what makes somebody reach its vaults.
export async function teamWraps(
	tx: Tx,
	by: 'memberId' | 'teamId',
	ids: string[]
): Promise<TeamWrap[]> {
	if (!ids.length) return [];
	const column = Prisma.raw(by === 'memberId' ? 'g.granteeId' : 'g.teamId');
	return tx.$queryRaw<TeamWrap[]>`
		SELECT g.teamId, g.granteeId AS memberId, g.keyId, k.publicKey,
			g.\`from\`, g.wrap
		FROM TeamKeyGrant g
		JOIN TeamKey k ON k.teamId = g.teamId AND k.keyId = g.keyId
		JOIN Team t ON t.id = g.teamId
		JOIN Member m ON m.id = g.granteeId
			AND m.organizationId = t.organizationId
		JOIN TeamMember tm ON tm.teamId = g.teamId AND tm.userId = m.userId
		WHERE g.granteeType = 'member' AND ${column} IN (${Prisma.join(ids)})
		ORDER BY g.teamId`;
}

/// Those of `teamWraps` for these teams whose member holds the key (`canOpen`).
export async function heldWraps(tx: Tx, teamIds: string[]) {
	const wraps = await teamWraps(tx, 'teamId', teamIds);
	const able = await canOpen(
		tx,
		wraps.map(({ memberId }) => memberId)
	);
	return wraps.filter(({ memberId }) => able.has(memberId));
}

/// The wraps of the current team keys for the org.
export async function orgWraps(tx: Tx, organizationId: string) {
	const grants = await tx.teamKeyGrant.findMany({
		where: { granteeType: 'org', granteeId: organizationId },
		include: { team: { include: { key: true } } },
	});
	return grants.filter(({ keyId, team }) => team.key?.keyId === keyId);
}

/// The ids of all memberships. For a change of `MembershipKey`: with a condition on
/// `member` instead, it would go through the keys of everybody on the server, wait for
/// whoever changes theirs, and fail then. With these ids it usually reads only their rows.
export const memberIdsOf = async (tx: Tx, organizationId: string) =>
	(
		await tx.member.findMany({
			where: { organizationId },
			select: { id: true },
		})
	).map(({ id }) => id);

/// The memberships that give access now: neither resting nor, with WireCloud, in a
/// suspended company.
export async function activeMembers(
	tx: Tx,
	userId: string
): Promise<MemberWithKeys[]> {
	const members = await tx.member.findMany({
		where: { userId, restingAt: null },
		include: WITH_KEYS,
	});
	const suspended = await suspendedOf(
		tx,
		members.map((member) => member.organizationId)
	);
	return members.filter((member) => !suspended.has(member.organizationId));
}

/// Those of these organisations that WireCloud has suspended. None in the mode `local`.
export async function suspendedOf(
	tx: Tx,
	organizationIds: string[]
): Promise<Set<string>> {
	if (env.AUTH_MODE !== 'wirecloud' || !organizationIds.length)
		return new Set();
	const suspended = await tx.suspension.findMany({
		where: { ownerKey: { in: organizationIds.map((id) => `o:${id}`) } },
	});
	return new Set(suspended.map(({ ownerKey }) => ownerKey.slice(2)));
}

/// Never the id alone: whoever makes a team chooses its id, which could be that of a
/// member.
export const granteeOf = (type: string, id: string) => `${type} ${id}`;

/// What each of these memberships reaches, whether it gives access now or not, by its
/// id and that of the vault, or only of `vaultIds`.
export async function reach(
	tx: Tx,
	members: MemberWithKeys[],
	vaultIds?: string[]
): Promise<Map<string, Map<string, Access>>> {
	const reached = new Map(
		members.map(({ id }) => [id, new Map<string, Access>()])
	);
	if (!members.length) return reached;
	const ids = members.map(({ id }) => id);
	const teams = await teamWraps(tx, 'memberId', ids);
	const orgs = members.filter(heldKey);
	const grants = await tx.vaultGrant.findMany({
		where: {
			vaultId: { in: vaultIds },
			OR: [
				{ granteeType: 'member', granteeId: { in: ids } },
				{
					granteeType: 'team',
					granteeId: { in: teams.map(({ teamId }) => teamId) },
				},
				{
					granteeType: 'org',
					granteeId: { in: orgs.map((m) => m.organizationId) },
				},
			],
		},
		include: { vault: { select: { keyVersion: true } } },
		// Of two teams with the same right always the same one
		orderBy: { granteeId: 'asc' },
	});
	const people = new Map<string, string[]>();
	for (const [grantee, id] of [
		...ids.map((id) => [granteeOf('member', id), id] as const),
		...teams.map((t) => [granteeOf('team', t.teamId), t.memberId] as const),
		...orgs.map((m) => [granteeOf('org', m.organizationId), m.id] as const),
	])
		people.set(grantee, [...(people.get(grantee) ?? []), id]);
	for (const grant of grants) {
		// The vault got a new key while the membership was about to end.
		if (grant.keyVersion !== grant.vault.keyVersion) continue;
		const access = {
			right: grant.right as Right,
			via: grant.granteeType as Access['via'],
			grant,
		};
		const grantee = granteeOf(grant.granteeType, grant.granteeId);
		for (const id of people.get(grantee)!) {
			const best = reached.get(id)!;
			const other = best.get(grant.vaultId);
			best.set(grant.vaultId, other ? both(access, other) : access);
		}
	}
	return reached;
}

/// Whether there is a wrap: not in a closed vault, whose last one did not open.
const isOpen = ({ grant }: Access) => grant?.wrap !== '';

const compare = (a: Access, b: Access) =>
	Number(isOpen(b)) - Number(isOpen(a)) ||
	rank(b.right) - rank(a.right) ||
	WAYS.indexOf(a.via) - WAYS.indexOf(b.via);

/// The better way, with the higher right of the two.
function both(a: Access, b: Access): Access {
	const best = compare(a, b) < 0 ? a : b;
	return { ...best, right: allows(a.right, b.right) ? a.right : b.right };
}

/// Every vault the person has access to, private and of organisations, or only those
/// of `vaultIds`. Deleted ones too: they had it. `members`: the active ones, if the
/// caller has them. None for a provisioner: what it could open is up to `reach`.
export async function accessible(
	tx: Tx,
	userId: string,
	vaultIds?: string[],
	members?: MemberWithKeys[]
): Promise<Map<string, Access>> {
	members ??= await activeMembers(tx, userId);
	const people = members.filter(({ service }) => !service);
	const reached = await reach(tx, people, vaultIds);
	// Each is of another organisation, and so are its vaults.
	const access = new Map([...reached.values()].flatMap((of) => [...of]));
	const own = await tx.vault.findMany({
		where: { userId, id: { in: vaultIds } },
		select: { id: true },
	});
	for (const { id } of own) access.set(id, { right: 'manage', via: 'user' });
	return access;
}

/// The vaults that are shared with one of these teams, or only those of `vaultIds`.
export async function vaultsOfTeams(
	tx: Tx,
	teamIds: string[],
	vaultIds?: string[]
): Promise<string[]> {
	const grants = await tx.vaultGrant.findMany({
		where: {
			granteeType: 'team',
			granteeId: { in: teamIds },
			vaultId: { in: vaultIds },
		},
		select: { vaultId: true },
	});
	return grants.map(({ vaultId }) => vaultId);
}

/// What the loss of an access leaves. `stale`: the vault should get a new key.
/// `exposed`: that too, and somebody who has to stay out may have kept the old one.
type Mark = 'stale' | 'exposed';

/// Raises `revision` and `seq` of these vaults, so that every device gets them
/// again.
export async function touch(tx: Tx, ids: string[], mark?: Mark): Promise<void> {
	if (!ids.length) return;
	const exposed = mark === 'exposed';
	await tx.$executeRaw`
		UPDATE Vault SET
			keyStale = keyStale OR ${mark !== undefined},
			exposedAt = IF(${exposed}, ${new Date()}, exposedAt),
			revision = GREATEST(revision + 1, ${clockRevision()}),
			seq = seq + 1
		WHERE id IN (${Prisma.join(ids)}) AND name IS NOT NULL`;
}

/// Runs `work`, which changes what these members reach: a grant, the role, the org
/// key, a team or its key, or the membership itself. What they could read before and
/// not after gets `mark`, also what they could only open, by the wrap of a team key for
/// the org, which gives no access. Where only the right or the way is another one, the
/// devices learn of it. 409 `O-LM` if a vault loses the last one who can manage it,
/// except without `refuse`. `vaultIds`: the only ones it can concern, if that is known.
export async function changeAccess(
	tx: Tx,
	memberIds: string[],
	work: () => Promise<void>,
	{
		mark = 'exposed',
		refuse = true,
		vaultIds,
	}: { mark?: Mark; refuse?: boolean; vaultIds?: string[] } = {}
): Promise<void> {
	const find = async () => {
		const where = { id: { in: memberIds } };
		const include = WITH_KEYS;
		const members = await tx.member.findMany({ where, include });
		const reached = await reach(tx, members, vaultIds);
		// All are of the same organisation.
		const holding = members.filter(heldKey);
		const wraps = holding[0]
			? await orgWraps(tx, holding[0].organizationId)
			: [];
		const teamIds = wraps.map(({ teamId }) => teamId);
		return {
			reached,
			holding: new Set(holding.map(({ id }) => id)),
			openable: new Set(await vaultsOfTeams(tx, teamIds, vaultIds)),
		};
	};
	const before = await find();
	await work();
	const after = await find();
	const lost = new Set<string>();
	const changed = new Set<string>();
	const unmanaged = new Set<string>();
	for (const [memberId, vaults] of before.reached) {
		const left = after.reached.get(memberId);
		if (before.holding.has(memberId))
			for (const id of before.openable)
				if (
					!left?.has(id) &&
					!(after.holding.has(memberId) && after.openable.has(id))
				)
					lost.add(id);
		for (const [id, access] of vaults) {
			const { right, via, grant } = access;
			const now = left?.get(id);
			if (!now) lost.add(id);
			else if (
				now.right !== right ||
				now.via !== via ||
				// Of another team
				now.grant?.granteeId !== grant?.granteeId
			)
				changed.add(id);
			const manages = now?.right === 'manage' && isOpen(now);
			if (right === 'manage' && isOpen(access) && !manages)
				unmanaged.add(id);
		}
	}
	await touch(tx, [...lost], mark);
	await touch(
		tx,
		[...changed].filter((id) => !lost.has(id))
	);
	if (refuse) await keepManager(tx, [...unmanaged]);
}

/// 409 `O-LM` with those of these vaults that nobody can manage.
export async function keepManager(tx: Tx, vaultIds: string[]): Promise<void> {
	const left = await unmanagedOf(tx, vaultIds);
	if (left.length) throw new ApiError(409, 'O-LM', { vaultIds: left });
}

/// Those of these vaults that nobody can manage: neither a member, resting or not, nor a
/// team by a member with its key, nor the organisation by somebody who holds the org key.
/// All of them only with a wrap, and if they can open their own key.
export async function unmanagedOf(
	tx: Tx,
	vaultIds: string[]
): Promise<string[]> {
	const vaults = await tx.vault.findMany({
		where: { id: { in: vaultIds }, name: { not: null } },
		include: { grants: { where: { right: 'manage', wrap: { not: '' } } } },
		orderBy: { id: 'asc' },
	});
	const ids = vaults.flatMap((vault) => vault.grants.map((g) => g.granteeId));
	const members = await canOpen(tx, ids);
	const teams = await heldWraps(tx, ids);
	const able = new Set([
		...[...members].map((id) => granteeOf('member', id)),
		...teams.map(({ teamId }) => granteeOf('team', teamId)),
	]);
	// All are of the same organisation.
	const organizationId = vaults[0]?.organizationId;
	if (organizationId && (await holders(tx, organizationId)).length)
		able.add(granteeOf('org', organizationId));
	return vaults
		.filter(
			(vault) =>
				!vault.grants.some(
					(g) =>
						g.keyVersion === vault.keyVersion &&
						able.has(granteeOf(g.granteeType, g.granteeId))
				)
		)
		.map(({ id }) => id);
}

/// Takes all grants of a member or team. Call it in `changeAccess`, if somebody
/// reaches something by them.
export async function dropGrants(
	tx: Tx,
	{ id: granteeId, organizationId }: { id: string; organizationId: string },
	actorId: string | null,
	granteeType: 'member' | 'team' = 'member'
): Promise<void> {
	const where = { granteeType, granteeId };
	const grants = await tx.vaultGrant.findMany({ where });
	await tx.vaultGrant.deleteMany({ where });
	const data = grants.map(({ vaultId }) => ({ vaultId, ...where }));
	await record(tx, organizationId, actorId, 'grant.withdraw', data);
}
