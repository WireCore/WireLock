import prisma from '../database.js';
import type { Prisma, Team } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { lockOrg, lockUser, MANAGERS } from '../wirecloud/access.js';
import {
	changeAccess,
	dropGrants,
	heldKey,
	orgWraps,
	teamWraps,
	type MemberWithKeys,
} from './access.js';
import { record } from './AuditService.js';
import { inserted } from './ChangeService.js';
import { withProof } from './KeyProofService.js';
import {
	askForOrg,
	askTeamKeys,
	dropTeamKeys,
	heldTeams,
	keepForOthers,
	keepTeamHolder,
} from './KeyRequestService.js';
import {
	changeOrg,
	requireSender,
	requireWraps,
	type Caller,
	type Sent,
	type SentTo,
} from './OrgKeyService.js';
import { change, requireMember } from './OrgService.js';
import { requireNew } from './recipients.js';

type Tx = Prisma.TransactionClient;

/// Of an organisation
const MAX_TEAMS = 200;

/// A new team key: with a wrap for the caller, one for the org, or both.
interface NewKey {
	publicKey: string;
	grants: (SentTo & { granteeType: 'member' | 'org' })[];
}

export interface TeamDto {
	id: string;
	name: string;
	/// The memberships, resting ones too
	members: string[];
	/// null: none yet
	key: { keyId: number; publicKey: string; stale: boolean } | null;
	/// The wrap for the person
	own: Sent | null;
	/// The wrap for the org, only for who holds the org key
	org: Sent | null;
}

/// All teams of the organisation as this member sees them, always in the same order.
export async function teamsOf(
	tx: Tx,
	member: MemberWithKeys
): Promise<TeamDto[]> {
	const { organizationId } = member;
	const teams = await tx.team.findMany({
		where: { organizationId },
		include: { key: true },
		orderBy: { id: 'asc' },
	});
	if (!teams.length) return [];
	const rows = await tx.$queryRaw<{ teamId: string; memberId: string }[]>`
		SELECT tm.teamId, m.id AS memberId
		FROM Member m
		JOIN TeamMember tm ON tm.userId = m.userId
		JOIN Team t ON t.id = tm.teamId AND t.organizationId = m.organizationId
		WHERE m.organizationId = ${organizationId} ORDER BY m.id`;
	const members = new Map(teams.map(({ id }) => [id, [] as string[]]));
	for (const { teamId, memberId } of rows)
		members.get(teamId)!.push(memberId);
	const own = await teamWraps(tx, 'memberId', [member.id]);
	const org = heldKey(member) ? await orgWraps(tx, organizationId) : [];
	const wrapIn = (wraps: (Sent & { teamId: string })[], id: string) => {
		const found = wraps.find(({ teamId }) => teamId === id);
		return found ? { from: found.from, wrap: found.wrap } : null;
	};
	return teams.map(({ id, name, key }) => ({
		id,
		name,
		members: members.get(id)!,
		key: key && {
			keyId: key.keyId,
			publicKey: key.publicKey,
			stale: key.stale,
		},
		own: wrapIn(own, id),
		org: wrapIn(org, id),
	}));
}

export const list = (userId: string, organizationId: string) =>
	prisma.$transaction(
		async (tx) =>
			teamsOf(tx, await requireMember(tx, userId, organizationId)),
		// One view of the database for all of it
		{ isolationLevel: 'RepeatableRead' }
	);

/// A new team. The caller is in it exactly if they send a wrap for themselves; others
/// are added afterwards.
export const create = (
	{ userId, sessionId }: Caller,
	organizationId: string,
	{ id, name, key }: { id: string; name: string; key: NewKey }
): Promise<void> =>
	withProof(userId, sessionId, async (tx) => {
		// `TeamMember` refers to the person, too late after the organisation.
		await lockUser(tx, userId);
		await lockOrg(tx, organizationId);
		const member = await requireMember(
			tx,
			userId,
			organizationId,
			MANAGERS
		);
		const where = { organizationId: member.organizationId };
		if ((await tx.team.count({ where })) >= MAX_TEAMS)
			throw new ApiError(409, 'T-FL');
		const data = { id, name, ...where };
		if (!(await inserted(tx.team.createMany({ data }))))
			throw new ApiError(409, 'EX');
		if (key.grants.some(({ granteeType }) => granteeType === 'member'))
			await tx.teamMember.create({ data: { teamId: id, userId } });
		await storeKey(tx, member, id, { ...key, keyId: 1 });
		const created = { teamId: id, keyId: 1 };
		await record(tx, where.organizationId, userId, 'team.create', created);
	});

/// The key `keyId` of a team without wraps: the caller, if they are in it, and the org
/// get theirs, all others a request. 409 `T-LK` if nobody would hold it.
async function storeKey(
	tx: Tx,
	member: MemberWithKeys,
	teamId: string,
	{ keyId, publicKey, grants }: NewKey & { keyId: number }
): Promise<void> {
	const { organizationId, userId } = member;
	const own = grants.find((g) => g.granteeType === 'member');
	const forOrg = grants.find((g) => g.granteeType === 'org');
	await requireWraps(tx, member, own, forOrg);
	const where = { teamId };
	if (own && !(await tx.teamMember.count({ where: { ...where, userId } })))
		throw new ApiError(400, 'V-IP');
	const key = { keyId, publicKey, stale: false };
	await tx.teamKey.upsert({ where, create: { teamId, ...key }, update: key });
	await tx.teamKeyGrant.createMany({
		data: grants.map(({ granteeType, granteeId, from, wrap }) => ({
			teamId,
			keyId,
			granteeType,
			granteeId,
			from,
			wrap,
		})),
	});
	await keepTeamHolder(tx, organizationId, [teamId]);
	await askTeamKeys(tx, organizationId, { teamId });
	if (!forOrg) await askForOrg(tx, organizationId);
}

/// The organisation of a team, if the person is one of its members; else 404 `NF`.
export async function orgOf(userId: string, id: string): Promise<string> {
	const ofPerson = { members: { some: { userId } } };
	const where = { id, organization: ofPerson };
	const team = await prisma.team.findUnique({ where });
	if (!team) throw new ApiError(404, 'NF');
	return team.organizationId;
}

export async function findTeam(
	tx: Tx,
	member: MemberWithKeys,
	id: string
): Promise<Team> {
	const { organizationId } = member;
	const team = await tx.team.findUnique({ where: { id, organizationId } });
	if (!team) throw new ApiError(404, 'NF');
	return team;
}

/// Runs `work` while the organisation of the team is locked. `targetId`: see `change`.
async function changeTeam(
	userId: string,
	teamId: string,
	roles: string[] | undefined,
	work: (tx: Tx, actor: MemberWithKeys) => Promise<void>,
	targetId?: string
): Promise<void> {
	const organizationId = await orgOf(userId, teamId);
	const inTeam = async (tx: Tx, actor: MemberWithKeys) => {
		await findTeam(tx, actor, teamId);
		await work(tx, actor);
	};
	await change(userId, organizationId, roles, inTeam, targetId);
}

export const rename = (userId: string, id: string, name: string) =>
	changeTeam(userId, id, MANAGERS, async (tx, { organizationId }) => {
		await tx.team.update({ where: { id }, data: { name } });
		await record(tx, organizationId, userId, 'team.rename', { teamId: id });
	});

/// With its members, key and requests; invitations stay without it. 409 `T-VG` while a
/// vault is shared with it.
export const remove = (userId: string, id: string) =>
	changeTeam(userId, id, MANAGERS, async (tx, { organizationId }) => {
		const shared = await tx.vaultGrant.findMany({
			where: {
				granteeType: 'team',
				granteeId: id,
				vault: { name: { not: null } },
			},
			orderBy: { vaultId: 'asc' },
		});
		const vaultIds = shared.map(({ vaultId }) => vaultId);
		if (vaultIds.length) throw new ApiError(409, 'T-VG', { vaultIds });
		// Those of deleted vaults, which nobody has to hear of by this team any more
		await dropGrants(tx, { id, organizationId }, userId, 'team');
		await tx.keyRequest.deleteMany({
			where: { organizationId, teamId: id },
		});
		await tx.team.delete({ where: { id } });
		await record(tx, organizationId, userId, 'team.delete', { teamId: id });
	});

/// The first key of a team from WireCloud, or another one after nobody holds the
/// current one any more, 409 `T-KE` before that. What was wrapped for the old one goes.
export const putKey = async (
	caller: Caller,
	teamId: string,
	key: NewKey & { keyId: number }
): Promise<void> => {
	const { userId } = caller;
	const organizationId = await orgOf(userId, teamId);
	await changeOrg(caller, organizationId, MANAGERS, async (tx, member) => {
		await findTeam(tx, member, teamId);
		const { organizationId } = member;
		if ((await heldTeams(tx, organizationId, [teamId])).size)
			throw new ApiError(409, 'T-KE');
		const where = { teamId };
		const old = await tx.teamKey.findUnique({ where });
		const { keyId } = key;
		if (keyId !== (old?.keyId ?? 0) + 1) throw new ApiError(409, 'T-VER');
		requireNew(key.publicKey, old);
		await dropOldKey(tx, member, teamId);
		await storeKey(tx, member, teamId, key);
		const data = { teamId, keyId };
		await record(tx, organizationId, userId, 'teamkey.create', data);
	});
};

/// Takes what is wrapped with or for a team key that nobody holds. Only who cannot open
/// the own membership key can still have it, by a wrap of it or of the org key. They lose
/// it as in a reset, because the old user key may come back.
async function dropOldKey(
	tx: Tx,
	{ organizationId, userId }: MemberWithKeys,
	teamId: string
): Promise<void> {
	const wraps = await teamWraps(tx, 'teamId', [teamId]);
	const having = new Set(wraps.map(({ memberId }) => memberId));
	const grants = await tx.orgKeyGrant.findMany({ where: { organizationId } });
	const left = [...having, ...grants.map(({ memberId }) => memberId)];
	const work = async () => {
		for (const id of having)
			await dropTeamKeys(tx, { id, organizationId }, userId, teamId);
		await tx.teamKeyGrant.deleteMany({ where: { teamId } });
		await tx.keyRequest.deleteMany({ where: { organizationId, teamId } });
		// After an event of WireCloud there can be some without a key.
		await dropGrants(tx, { id: teamId, organizationId }, userId, 'team');
	};
	await changeAccess(tx, left, work, { mark: 'stale', refuse: false });
}

/// Replaces the caller's wrap of the team key by one of their own.
export const adopt = async (
	caller: Caller,
	teamId: string,
	{ keyId, from, wrap }: Sent & { keyId: number }
): Promise<void> => {
	const organizationId = await orgOf(caller.userId, teamId);
	await changeOrg(caller, organizationId, undefined, async (tx, member) => {
		await findTeam(tx, member, teamId);
		await requireSender(tx, member, { from, wrap });
		const held = await teamWraps(tx, 'memberId', [member.id]);
		const own = held.find((w) => w.teamId === teamId);
		if (!own) throw new ApiError(404, 'NF');
		if (own.keyId !== keyId) throw new ApiError(409, 'T-VER');
		await tx.teamKeyGrant.updateMany({
			where: {
				teamId,
				keyId,
				granteeType: 'member',
				granteeId: member.id,
			},
			data: { from, wrap },
		});
	});
};

/// Adds a member, who then waits for the key. Nothing happens if they are in the team.
export const addMember = (userId: string, teamId: string, memberId: string) =>
	changeTeam(
		userId,
		teamId,
		MANAGERS,
		async (tx, { organizationId }) => {
			const where = { id: memberId, organizationId };
			const target = await tx.member.findUnique({ where });
			if (!target) throw new ApiError(404, 'NF');
			const { count } = await tx.teamMember.createMany({
				data: { teamId, userId: target.userId },
				skipDuplicates: true,
			});
			if (!count) return;
			await askTeamKeys(tx, organizationId, { teamId, memberId });
			const data = { teamId, memberId };
			await record(tx, organizationId, userId, 'team.add', data);
		},
		memberId
	);

/// Takes a member out of the team, or lets the person leave it.
export const removeMember = (
	userId: string,
	teamId: string,
	memberId: string
) =>
	changeTeam(
		userId,
		teamId,
		undefined,
		async (tx, actor) => {
			const { organizationId } = actor;
			if (memberId !== actor.id && !MANAGERS.includes(actor.role))
				throw new ApiError(403, 'A-NATR');
			const where = { id: memberId, organizationId };
			const target = await tx.member.findUnique({ where });
			if (!target) throw new ApiError(404, 'NF');
			await changeAccess(tx, [memberId], async () => {
				// While they are still in the team
				const held = await dropTeamKeys(tx, target, userId, teamId);
				const { count } = await tx.teamMember.deleteMany({
					where: { teamId, userId: target.userId },
				});
				if (!count) throw new ApiError(404, 'NF');
				await keepForOthers(tx, organizationId, held);
			});
			const data = { teamId, memberId };
			await record(tx, organizationId, userId, 'team.remove', data);
		},
		memberId
	);
