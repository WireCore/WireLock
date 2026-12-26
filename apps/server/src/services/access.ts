import { Prisma } from '../generated/prisma/client.js';
import type { VaultGrant } from '../generated/prisma/client.js';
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

/// The current org key with the member's own wrap, null for who is no manager or
/// has none.
export function heldKey({ role, orgKeyGrants, organization }: MemberWithKeys) {
	const { orgKey } = organization;
	const own = orgKeyGrants.find(({ keyId }) => keyId === orgKey?.keyId);
	return orgKey && own && MANAGERS.includes(role) ? { ...orgKey, own } : null;
}

/// Who has the current org key, also while the membership rests.
export async function holders(
	tx: Tx,
	organizationId: string
): Promise<string[]> {
	const orgKey = await tx.orgKey.findUnique({ where: { organizationId } });
	if (!orgKey) return [];
	const grants = await tx.orgKeyGrant.findMany({
		where: { organizationId, keyId: orgKey.keyId },
		select: { memberId: true },
	});
	return grants.map(({ memberId }) => memberId);
}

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
	if (env.AUTH_MODE !== 'wirecloud' || !members.length) return members;
	const keyOf = (member: MemberWithKeys) => `o:${member.organizationId}`;
	const suspended = await tx.suspension.findMany({
		where: { ownerKey: { in: members.map(keyOf) } },
	});
	const keys = new Set(suspended.map(({ ownerKey }) => ownerKey));
	return members.filter((member) => !keys.has(keyOf(member)));
}

/// What these memberships reach, whether they give access now or not, by the id of
/// the vault, or only of `vaultIds`.
export async function reach(
	tx: Tx,
	members: MemberWithKeys[],
	vaultIds?: string[]
): Promise<Map<string, Access>> {
	const best = new Map<string, Access>();
	const grantees = members.flatMap((member) => [
		{ granteeType: 'member', granteeId: member.id },
		...(heldKey(member)
			? [{ granteeType: 'org', granteeId: member.organizationId }]
			: []),
	]);
	if (!grantees.length) return best;
	const grants = await tx.vaultGrant.findMany({
		where: { vaultId: { in: vaultIds }, OR: grantees },
	});
	for (const grant of grants) {
		const access = {
			right: grant.right as Right,
			via: grant.granteeType as Access['via'],
			grant,
		};
		const other = best.get(grant.vaultId);
		if (!other || compare(access, other) < 0)
			best.set(grant.vaultId, access);
	}
	return best;
}

const compare = (a: Access, b: Access) =>
	rank(b.right) - rank(a.right) || WAYS.indexOf(a.via) - WAYS.indexOf(b.via);

/// Every vault the person has access to, private and of organisations, or only those
/// of `vaultIds`. Deleted ones too: they had it. `members`: the active ones, if the
/// caller has them.
export async function accessible(
	tx: Tx,
	userId: string,
	vaultIds?: string[],
	members?: MemberWithKeys[]
): Promise<Map<string, Access>> {
	members ??= await activeMembers(tx, userId);
	const access = await reach(tx, members, vaultIds);
	const own = await tx.vault.findMany({
		where: { userId, id: { in: vaultIds } },
		select: { id: true },
	});
	for (const { id } of own) access.set(id, { right: 'manage', via: 'user' });
	return access;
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

/// Runs `work`, which changes what a member reaches: a grant, the role, the org key
/// or the membership itself. What they could read before and not after gets `mark`;
/// where only the right or the way is another one, the devices learn of it. 409
/// `O-LM` if a vault loses the last one who can manage it, except without `refuse`.
/// `vaultIds`: the only ones it can concern, if that is known.
export async function changeAccess(
	tx: Tx,
	memberId: string,
	work: () => Promise<void>,
	{
		mark = 'exposed',
		refuse = true,
		vaultIds,
	}: { mark?: Mark; refuse?: boolean; vaultIds?: string[] } = {}
): Promise<void> {
	const find = async () => {
		const where = { id: memberId };
		const include = WITH_KEYS;
		const member = await tx.member.findUnique({ where, include });
		return reach(tx, member ? [member] : [], vaultIds);
	};
	const before = await find();
	await work();
	const after = await find();
	const lost: string[] = [];
	const changed: string[] = [];
	const unmanaged: string[] = [];
	for (const [id, { right, via }] of before) {
		const now = after.get(id);
		if (!now) lost.push(id);
		else if (now.right !== right || now.via !== via) changed.push(id);
		if (right === 'manage' && now?.right !== 'manage') unmanaged.push(id);
	}
	await touch(tx, lost, mark);
	await touch(tx, changed);
	if (refuse) await keepManager(tx, unmanaged);
}

/// 409 `O-LM` with those of these vaults that nobody can manage: neither a member,
/// resting or not, nor the organisation by somebody who holds the org key.
export async function keepManager(tx: Tx, vaultIds: string[]): Promise<void> {
	const vaults = await tx.vault.findMany({
		where: { id: { in: vaultIds }, name: { not: null } },
		include: { grants: { where: { right: 'manage' } } },
		orderBy: { id: 'asc' },
	});
	const grants = vaults.flatMap((vault) => vault.grants);
	const members = await tx.member.findMany({
		where: { id: { in: grants.map((grant) => grant.granteeId) } },
		select: { id: true },
	});
	const able = new Set(members.map(({ id }) => id));
	// All are of the same organisation.
	const organizationId = vaults[0]?.organizationId;
	if (organizationId && (await holders(tx, organizationId)).length)
		able.add(organizationId);
	const left = vaults.filter(
		(vault) => !vault.grants.some(({ granteeId }) => able.has(granteeId))
	);
	if (left.length)
		throw new ApiError(409, 'O-LM', { vaultIds: left.map(({ id }) => id) });
}

/// Takes all grants of a member. Call it in `changeAccess`.
export async function dropGrants(
	tx: Tx,
	{ id: granteeId, organizationId }: { id: string; organizationId: string },
	actorId: string
): Promise<void> {
	const where = { granteeType: 'member', granteeId };
	const grants = await tx.vaultGrant.findMany({ where });
	await tx.vaultGrant.deleteMany({ where });
	const data = grants.map(({ vaultId }) => ({ vaultId, ...where }));
	await record(tx, organizationId, actorId, 'grant.withdraw', data);
}
