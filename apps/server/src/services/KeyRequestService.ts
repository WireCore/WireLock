import { Prisma, type Member } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import {
	canOpen,
	heldKey,
	heldWraps,
	holders,
	mayHold,
	MAY_HOLD,
	memberIdsOf,
	orgWraps,
	teamWraps,
	touch,
	type Access,
	type MemberWithKeys,
} from './access.js';
import { record } from './AuditService.js';

// Who holds the org key and those of teams, and who waits for them, or for a grant of
// the org. Lock the organisation before whatever changes something.

type Tx = Prisma.TransactionClient;
type OfMember = Pick<Member, 'id' | 'organizationId'>;

/// The kinds of requests that are about the org key, by its `keyId`
export const ORG_KINDS = ['org_key', 'vault_org', 'team_org'];

/// Requests the org key for everybody who may hold it (`mayHold`), has a membership key and
/// does not hold it, or only for the member `id`. Nothing happens before there is one.
export async function askOrgKey(
	tx: Tx,
	organizationId: string,
	id?: string
): Promise<void> {
	const orgKey = await tx.orgKey.findUnique({ where: { organizationId } });
	if (!orgKey) return;
	const { keyId } = orgKey;
	const members = await tx.member.findMany({
		where: {
			...MAY_HOLD,
			id,
			organizationId,
			membershipKey: { isNot: null },
			orgKeyGrants: { none: { keyId } },
		},
	});
	await tx.keyRequest.createMany({
		data: members.map(({ id: memberId }) => ({
			kind: 'org_key',
			organizationId,
			memberId,
			keyId,
		})),
		skipDuplicates: true,
	});
}

/// Requests for the org, while managers see all vaults, a grant for every vault and the
/// key of every team that it does not have. Also for a closed vault: somebody who can
/// manage it may come back.
export async function askForOrg(tx: Tx, organizationId: string): Promise<void> {
	const orgKey = await tx.orgKey.findUnique({ where: { organizationId } });
	if (!orgKey?.adminsSeeAll) return;
	const vaults = await tx.vault.findMany({
		where: {
			organizationId,
			name: { not: null },
			grants: { none: { granteeType: 'org', wrap: { not: '' } } },
		},
		select: { id: true },
	});
	const wraps = await orgWraps(tx, organizationId);
	const teams = await tx.team.findMany({
		where: {
			organizationId,
			key: { isNot: null },
			id: { notIn: wraps.map(({ teamId }) => teamId) },
		},
		select: { id: true },
	});
	const { keyId } = orgKey;
	const basis = { organizationId, keyId };
	await tx.keyRequest.createMany({
		data: [
			...vaults.map(({ id: vaultId }) => ({
				...basis,
				kind: 'vault_org',
				vaultId,
			})),
			...teams.map(({ id: teamId }) => ({
				...basis,
				kind: 'team_org',
				teamId,
			})),
		],
		skipDuplicates: true,
	});
}

/// Requests the key of each team for those in it who have a membership key but not that
/// of the team, or only of this team or for this member.
export async function askTeamKeys(
	tx: Tx,
	organizationId: string,
	{ teamId, memberId }: { teamId?: string; memberId?: string }
): Promise<void> {
	const ofTeam = teamId ? Prisma.sql`AND t.id = ${teamId}` : Prisma.empty;
	const ofMember = memberId
		? Prisma.sql`AND m.id = ${memberId}`
		: Prisma.empty;
	const waiting = await tx.$queryRaw<
		{ teamId: string; memberId: string; keyId: number }[]
	>`
		SELECT t.id AS teamId, m.id AS memberId, k.keyId
		FROM Team t
		JOIN TeamKey k ON k.teamId = t.id
		JOIN TeamMember tm ON tm.teamId = t.id
		JOIN Member m ON m.organizationId = t.organizationId
			AND m.userId = tm.userId
		JOIN MembershipKey mk ON mk.memberId = m.id
		LEFT JOIN TeamKeyGrant g ON g.teamId = t.id AND g.keyId = k.keyId
			AND g.granteeType = 'member' AND g.granteeId = m.id
		WHERE t.organizationId = ${organizationId} AND g.teamId IS NULL
			${ofTeam} ${ofMember}`;
	await tx.keyRequest.createMany({
		data: waiting.map((row) => ({
			...row,
			kind: 'team_key',
			organizationId,
		})),
		skipDuplicates: true,
	});
}

/// Who may still get the org key (`mayHold`), with a membership key, unless it is about to
/// end. Their requests stay, for the case that it does not.
export const canReceive = {
	...MAY_HOLD,
	endsAt: null,
	membershipKey: { isNot: null },
};

/// Who may still get the key of a team: those in it with a membership key, unless the
/// membership is about to end.
export const canJoin = (teamId: string) => ({
	endsAt: null,
	membershipKey: { isNot: null },
	user: { teamMembers: { some: { teamId } } },
});

/// The teams whose key a member can give to others, by id with the `keyId`. `own`: by
/// a wrap for themselves, else also by that for the org, if they hold the org key.
export async function openTeams(
	tx: Tx,
	member: MemberWithKeys
): Promise<Map<string, { keyId: number; own: boolean }>> {
	const teams = new Map<string, { keyId: number; own: boolean }>();
	if (heldKey(member)) {
		for (const { teamId, keyId } of await orgWraps(
			tx,
			member.organizationId
		))
			teams.set(teamId, { keyId, own: false });
	}
	for (const { teamId, keyId } of await teamWraps(tx, 'memberId', [
		member.id,
	]))
		teams.set(teamId, { keyId, own: true });
	return teams;
}

/// The requests that a member can fulfil, by id and after the id `after`: for the org
/// key if they hold it, for the org if they manage the vault or have a wrap of the team
/// key, for the key of a team if they can open it. None for the org while its key is
/// stale: nothing new is wrapped for it. Nor any for who cannot open the own membership
/// key. A provisioner has only those for the key of a team. `access`: that of the person.
export async function openRequests(
	tx: Tx,
	member: MemberWithKeys,
	access: Map<string, Access>,
	after?: string
) {
	const { organizationId } = member;
	const { orgKey } = member.organization;
	const holds = heldKey(member) !== null;
	const manages = [...access.values()].some(
		({ right, via }) => right === 'manage' && via !== 'user'
	);
	const teams = await openTeams(tx, member);
	if (!manages && !holds && !teams.size) return [];
	if (!(await canOpen(tx, [member.id])).size) return [];
	const found = await tx.keyRequest.findMany({
		where: {
			organizationId,
			id: { gt: after },
			...(member.service && { kind: 'team_key' }),
			OR: [
				{
					kind: { in: orgKey?.stale ? ['org_key'] : ORG_KINDS },
					// 0: none, while there is no org key
					keyId: orgKey?.keyId ?? 0,
				},
				{ kind: 'team_key', teamId: { in: [...teams.keys()] } },
			],
		},
		orderBy: { id: 'asc' },
	});
	const waiting = await tx.member.findMany({
		where: {
			endsAt: null,
			membershipKey: { isNot: null },
			id: { in: found.map((r) => r.memberId) },
		},
		select: {
			...{ id: true, role: true, service: true },
			user: {
				select: {
					teamMembers: {
						where: { teamId: { in: [...teams.keys()] } },
					},
				},
			},
		},
	});
	const members = new Map(waiting.map((m) => [m.id, m]));
	return found.filter(({ kind, memberId, vaultId, teamId, keyId }) => {
		const target = members.get(memberId);
		const team = teams.get(teamId);
		switch (kind) {
			case 'org_key':
				return holds && target && mayHold(target);
			case 'vault_org': {
				const own = access.get(vaultId);
				return own?.right === 'manage' && own.grant?.wrap !== '';
			}
			case 'team_key':
				return (
					team?.keyId === keyId &&
					target?.user.teamMembers.some((t) => t.teamId === teamId)
				);
			case 'team_org':
				return team?.own;
			default:
				return false;
		}
	});
}

/// 409 `O-LK` if only this member holds the org key and others stay without it. If it is
/// the last one who has it but cannot open it now, 409 `T-LK` with the teams whose key
/// would be lost with it.
export async function keepHolder(
	tx: Tx,
	{ id, organizationId }: OfMember
): Promise<void> {
	const others = { organizationId, id: { not: id } };
	if (!(await tx.member.count({ where: others }))) return;
	const held = await holders(tx, organizationId);
	if (held.length === 1 && held[0] === id) throw new ApiError(409, 'O-LK');
	if (held.length) return;
	const orgKey = await tx.orgKey.findUnique({ where: { organizationId } });
	if (!orgKey) return;
	const { keyId } = orgKey;
	const grants = await tx.orgKeyGrant.findMany({
		where: { organizationId, keyId, member: { service: false } },
	});
	if (grants.length !== 1 || grants[0]!.memberId !== id) return;
	const wraps = await orgWraps(tx, organizationId);
	await keepTeamHolder(
		tx,
		organizationId,
		wraps.map(({ teamId }) => teamId)
	);
}

/// Takes the org key from a member, and the request for it. It is stale then: the
/// person may have kept it. Also if nobody else holds it, so that nothing new is wrapped
/// for it until another one replaces it. The same goes for the keys of teams that they
/// could open only with it: `dropTeamKeys` comes after this. And for the membership keys
/// of others that ever had a recovery wrap, also if the policy is off by now.
export async function dropOrgKey(
	tx: Tx,
	{ id: memberId, organizationId }: OfMember,
	actorId: string | null
): Promise<void> {
	const where = { organizationId, memberId };
	await tx.keyRequest.deleteMany({ where: { ...where, kind: 'org_key' } });
	const grants = await tx.orgKeyGrant.findMany({ where });
	if (!grants.length) return;
	await tx.orgKeyGrant.deleteMany({ where });
	await markOrgKey(tx, organizationId);
	const own = await teamWraps(tx, 'memberId', [memberId]);
	const kept = new Set(own.map(({ teamId }) => teamId));
	const teamIds = (await orgWraps(tx, organizationId))
		.map(({ teamId }) => teamId)
		.filter((id) => !kept.has(id));
	await markTeams(tx, teamIds);
	const ids = await memberIdsOf(tx, organizationId);
	await tx.membershipKey.updateMany({
		where: { escrowed: true, memberId: { in: ids, not: memberId } },
		data: { stale: true },
	});
	const data = grants.map(({ keyId }) => ({ memberId, keyId }));
	await record(tx, organizationId, actorId, 'orgkey.lose', data);
}

/// Those of these teams whose current key somebody holds: a member of the team, resting
/// or not, or the org by somebody who holds the org key.
export async function heldTeams(
	tx: Tx,
	organizationId: string,
	teamIds: string[]
): Promise<Set<string>> {
	const wraps = [
		...(await heldWraps(tx, teamIds)),
		...((await holders(tx, organizationId)).length
			? await orgWraps(tx, organizationId)
			: []),
	];
	const held = new Set(wraps.map(({ teamId }) => teamId));
	return new Set(teamIds.filter((id) => held.has(id)));
}

/// 409 `T-LK` with those of these teams whose key nobody holds.
export async function keepTeamHolder(
	tx: Tx,
	organizationId: string,
	teamIds: string[]
): Promise<void> {
	const held = await heldTeams(tx, organizationId, teamIds);
	const left = teamIds.filter((id) => !held.has(id));
	if (left.length) throw new ApiError(409, 'T-LK', { teamIds: left });
}

export async function markOrgKey(
	tx: Tx,
	organizationId: string
): Promise<void> {
	const data = { stale: true };
	await tx.orgKey.update({ where: { organizationId }, data });
}

/// After somebody lost the keys of these teams: they are stale, also where nobody else
/// holds them.
export async function markTeams(tx: Tx, teamIds: string[]): Promise<void> {
	await tx.teamKey.updateMany({
		where: { teamId: { in: teamIds } },
		data: { stale: true },
	});
}

/// After a membership key is gone, by a reset, an exit or a renewal: whatever still names
/// it as its sender in a wrap for somebody else is stale, because who comes later cannot
/// check it. Call it once the own wraps are gone.
export async function markSentBy(
	tx: Tx,
	organizationId: string,
	from: string
): Promise<void> {
	if (await tx.orgKeyGrant.count({ where: { from, organizationId } }))
		await markOrgKey(tx, organizationId);
	const wraps = await tx.teamKeyGrant.findMany({
		where: { from, team: { organizationId } },
	});
	await markTeams(
		tx,
		wraps.map(({ teamId }) => teamId)
	);
	const grants = await tx.vaultGrant.findMany({
		where: { from, vault: { organizationId } },
	});
	const vaultIds = new Set(grants.map(({ vaultId }) => vaultId));
	await touch(tx, [...vaultIds], 'stale');
}

/// Takes the keys of all teams from a member, or that of one, and the requests for
/// them. Returns the teams whose key they held. Call it in `changeAccess`.
export async function dropTeamKeys(
	tx: Tx,
	{ id: memberId, organizationId }: OfMember,
	actorId: string | null,
	teamId?: string
): Promise<string[]> {
	await tx.keyRequest.deleteMany({
		where: { organizationId, kind: 'team_key', memberId, teamId },
	});
	const wraps = (await teamWraps(tx, 'memberId', [memberId])).filter(
		(wrap) => !teamId || wrap.teamId === teamId
	);
	await tx.teamKeyGrant.deleteMany({
		where: { granteeType: 'member', granteeId: memberId, teamId },
	});
	const teamIds = wraps.map((wrap) => wrap.teamId);
	await markTeams(tx, teamIds);
	const data = wraps.map(({ teamId, keyId }) => ({
		teamId,
		memberId,
		keyId,
	}));
	await record(tx, organizationId, actorId, 'teamkey.lose', data);
	return teamIds;
}

/// After somebody who held the keys of these teams has left them: 409 `T-LK` if others
/// stay in one whose key nobody holds.
export async function keepForOthers(
	tx: Tx,
	organizationId: string,
	teamIds: string[]
): Promise<void> {
	const left = await tx.team.findMany({
		where: { id: { in: teamIds }, members: { some: {} } },
		select: { id: true },
	});
	await keepTeamHolder(
		tx,
		organizationId,
		left.map(({ id }) => id)
	);
}
