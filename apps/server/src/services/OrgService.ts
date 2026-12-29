import prisma from '../database.js';
import type { Member, Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { lockOrg, lockUser, MANAGERS } from '../wirecloud/access.js';
import { record, recordAll } from './AuditService.js';
import {
	changeAccess,
	dropGrants,
	suspendedOf,
	touch,
	WITH_KEYS,
	type MemberWithKeys,
} from './access.js';
import * as invites from './InviteService.js';
import {
	askOrgKey,
	dropOrgKey,
	dropTeamKeys,
	markSentBy,
	keepForOthers,
	keepHolder,
} from './KeyRequestService.js';
import { inTurn, transaction } from './KeyService.js';
import { end, lockProvisioner } from './ServiceAccountService.js';

type Tx = Prisma.TransactionClient;

const MAX_MEMBERS = 500;
const MAX_OPEN_INVITES = 500;
/// How many organisations one account may own when it creates another.
const MAX_OWNED = 20;

/// The membership of the person. 404 `NF` without one, while it rests or while the
/// company is suspended, 403 `A-NATR` if its role is not one of `roles`.
export async function requireMember(
	db: Tx,
	userId: string,
	organizationId: string,
	roles?: string[]
): Promise<MemberWithKeys> {
	const member = await db.member.findUnique({
		where: {
			organizationId_userId: { organizationId, userId },
			restingAt: null,
		},
		include: WITH_KEYS,
	});
	if (!member || (await suspendedOf(db, [member.organizationId])).size)
		throw new ApiError(404, 'NF');
	if (roles) requireRole(member, roles);
	return member;
}

function requireRole(member: Member, roles: string[]): void {
	if (!roles.includes(member.role)) throw new ApiError(403, 'A-NATR');
}

/// One transaction at a time for each person, so that nobody takes all the
/// connections for writing.
const write = <T>(userId: string, work: (tx: Tx) => Promise<T>): Promise<T> =>
	inTurn(userId, () => transaction(work));

/// Runs `work` while the organisation is locked, with the membership of the person
/// (see `requireMember`). `targetId`: the membership it is about, whose person is
/// locked before.
export const change = <T>(
	userId: string,
	organizationId: string,
	roles: string[] | undefined,
	work: (tx: Tx, actor: MemberWithKeys) => Promise<T>,
	targetId?: string,
	before?: (tx: Tx, organizationId: string) => Promise<void>
): Promise<T> =>
	write(userId, async (tx) => {
		await before?.(tx, organizationId);
		const target =
			targetId && (await find(tx, { organizationId }, targetId));
		if (target) await lockUser(tx, target.userId);
		await lockOrg(tx, organizationId);
		return work(tx, await requireMember(tx, userId, organizationId, roles));
	});

/// A new organisation with this person as its owner.
export const create = (userId: string, name: string) =>
	write(userId, async (tx) => {
		// Else two servers could both count before either adds one.
		await lockUser(tx, userId);
		const owned = await tx.member.count({
			where: { userId, role: 'owner' },
		});
		if (owned >= MAX_OWNED) throw new ApiError(409, 'O-MO');
		const { id } = await tx.organization.create({ data: { name } });
		const role = 'owner';
		const member = await tx.member.create({
			data: { organizationId: id, userId, role },
		});
		await record(tx, id, userId, 'org.create');
		return { id, name, role, memberId: member.id };
	});

export const rename = (userId: string, organizationId: string, name: string) =>
	change(userId, organizationId, MANAGERS, async (tx, actor) => {
		const { organizationId: id } = actor;
		await tx.organization.update({ where: { id }, data: { name } });
		await record(tx, id, userId, 'org.rename');
	});

/// With its members, teams and invitations; the log stays. 409 `O-VE` while there is
/// a vault with a grant. One without any can be opened by nobody and goes along.
export const remove = (userId: string, organizationId: string) =>
	change(
		userId,
		organizationId,
		['owner'],
		async (tx, actor) => {
			const { organizationId: id } = actor;
			// The rows of the vaults need no lock before it: who writes into one shares
			// that of the organisation.
			const vaults = await tx.vault.count({
				where: {
					organizationId: id,
					name: { not: null },
					grants: { some: {} },
				},
			});
			if (vaults) throw new ApiError(409, 'O-VE');
			await end(tx, id, userId);
			await tx.organization.delete({ where: { id } });
			await record(tx, id, userId, 'org.delete');
		},
		undefined,
		lockProvisioner
	);

export async function members(userId: string, organizationId: string) {
	await requireMember(prisma, userId, organizationId);
	const found = await prisma.member.findMany({
		where: { organizationId },
		include: {
			user: { select: { name: true, email: true } },
			membershipKey: { select: { keyId: true, publicKey: true } },
		},
		orderBy: { user: { email: 'asc' } },
	});
	return found.map(({ id, userId, user, role, ...member }) => ({
		id,
		userId,
		...user,
		// No person: there is nobody to call or write to.
		...(member.service && { email: '', service: true }),
		role,
		resting: member.restingAt !== null,
		ending: member.endsAt !== null,
		key: member.membershipKey,
	}));
}

export const changeRole = (
	userId: string,
	organizationId: string,
	memberId: string,
	role: string
) =>
	change(
		userId,
		organizationId,
		MANAGERS,
		async (tx, actor) => {
			const target = await find(tx, actor, memberId);
			if (!target) throw new ApiError(404, 'NF');
			if ([target.role, role].includes('owner'))
				requireRole(actor, ['owner']);
			if (target.role === role) return;
			await keepOwner(tx, target);
			if (!MANAGERS.includes(role)) await keepHolder(tx, target);
			await setRole(tx, target, role, userId);
		},
		memberId
	);

/// Gives a member another role, with what that means for the org key. 409 `O-LM` if a
/// vault loses its last manager, except without `refuse`, as for WireCloud. Lock the
/// person and the organisation first.
export async function setRole(
	tx: Tx,
	target: Member,
	role: string,
	actorId: string | null,
	refuse = true
): Promise<void> {
	const { id: memberId, organizationId, userId } = target;
	const manages = MANAGERS.includes(role);
	const work = async () => {
		await tx.member.update({ where: { id: memberId }, data: { role } });
		// The membership key stays: vaults can be shared with it.
		if (!manages) await dropOrgKey(tx, target, actorId);
	};
	await changeAccess(tx, [memberId], work, { refuse });
	const data = { memberId, userId, from: target.role, to: role };
	await record(tx, organizationId, actorId, 'member.role', data);
	if (manages) await askOrgKey(tx, organizationId, memberId);
	else await managersGone(tx, [target], actorId);
}

/// Removes a member, or lets the person leave.
export const removeMember = (
	userId: string,
	organizationId: string,
	memberId: string
) =>
	change(
		userId,
		organizationId,
		undefined,
		async (tx, actor) => {
			const target = await find(tx, actor, memberId);
			const leaves = target?.id === actor.id;
			if (!leaves) requireRole(actor, MANAGERS);
			if (!target) throw new ApiError(404, 'NF');
			if (target.role === 'owner') requireRole(actor, ['owner']);
			await keepOwner(tx, target);
			await keepHolder(tx, target);
			await endMembers(tx, [target], userId);
		},
		memberId
	);

/// Ends these memberships of one organisation, with all their keys and grants. 409 `T-LK`
/// or `O-LM` if others would lose a key or a manager by it, except without `refuse`, as
/// for WireCloud. Lock the people and the organisation first.
export async function endMembers(
	tx: Tx,
	members: Member[],
	actorId: string | null,
	refuse = true
): Promise<void> {
	if (!members[0]) return;
	const { organizationId } = members[0];
	const keys = await tx.membershipKey.findMany({
		where: { memberId: { in: members.map(({ id }) => id) } },
	});
	// All others have neither grants nor wraps nor requests.
	const having = new Set(keys.map(({ memberId }) => memberId));
	const work = async () => {
		const teamIds: string[] = [];
		for (const member of members) {
			if (!having.has(member.id)) continue;
			await dropOrgKey(tx, member, actorId);
			teamIds.push(...(await dropTeamKeys(tx, member, actorId)));
			await dropGrants(tx, member, actorId);
		}
		// With the membership keys
		const userId = { in: members.map((member) => member.userId) };
		await tx.teamMember.deleteMany({
			where: { userId, team: { organizationId } },
		});
		await tx.member.deleteMany({ where: { userId, organizationId } });
		if (refuse) await keepForOthers(tx, organizationId, teamIds);
	};
	await changeAccess(tx, [...having], work, { refuse });
	for (const { publicKey } of keys)
		await markSentBy(tx, organizationId, publicKey);
	await recordAll(
		tx,
		members.map(({ id: memberId, userId, role }) => {
			const leaves = userId === actorId;
			return {
				organizationId,
				actorId,
				action: leaves ? 'member.leave' : 'member.remove',
				data: { memberId, ...(!leaves && { userId }), role },
			};
		})
	);
	await managersGone(tx, members, actorId);
}

/// The membership goes on after all, for these people or for all in the organisation. A
/// vault that got a new key meanwhile asks for another one, so that they get it too. They
/// wait for the other keys already. Lock the organisation first.
export async function cancelEnds(
	tx: Tx,
	organizationId: string,
	userIds?: string[]
): Promise<void> {
	const where = {
		organizationId,
		userId: { in: userIds },
		endsAt: { not: null },
	};
	const members = await tx.member.findMany({ where });
	if (!members.length) return;
	await tx.member.updateMany({ where, data: { endsAt: null } });
	const grants = await tx.vaultGrant.findMany({
		where: {
			granteeType: 'member',
			granteeId: { in: members.map(({ id }) => id) },
		},
		include: { vault: { select: { keyVersion: true } } },
	});
	const outdated = grants.filter((g) => g.keyVersion !== g.vault.keyVersion);
	await touch(tx, [...new Set(outdated.map((g) => g.vaultId))], 'stale');
}

const find = (
	tx: Tx,
	{ organizationId }: Pick<Member, 'organizationId'>,
	id: string
) => tx.member.findUnique({ where: { id, organizationId, service: false } });

/// After these were removed, rest or became a member: a manager has seen every open code
/// and could come back with one or let others in, so all are withdrawn. The same goes for
/// an access for a provisioner that is not used yet. Whoever rests already went then: what
/// others have made since stays.
export async function managersGone(
	tx: Tx,
	gone: Member[],
	actorId: string | null
): Promise<void> {
	if (!gone.some((m) => MANAGERS.includes(m.role) && !m.restingAt)) return;
	const { organizationId } = gone[0]!;
	await withdrawOpen(tx, organizationId, actorId);
	const where = { organizationId, expiresAt: { not: null } };
	const unused = await tx.provisioner.findFirst({ where });
	if (!unused) return;
	await tx.provisioner.delete({ where: { organizationId } });
	const data = { memberId: unused.memberId };
	await record(tx, organizationId, actorId, 'provisioner.remove', data);
}

async function withdrawOpen(
	tx: Tx,
	organizationId: string,
	actorId: string | null,
	email?: string
): Promise<void> {
	const ids = await invites.removeOpen(tx, organizationId, email);
	const data = ids.map((inviteId) => ({ inviteId }));
	await record(tx, organizationId, actorId, 'invite.delete', data);
}

/// 409 `O-LO` if the organisation had no owner without this one. One who rests
/// could not do anything.
async function keepOwner(tx: Tx, target: Member): Promise<void> {
	if (target.role !== 'owner') return;
	const { id, organizationId } = target;
	const others = await tx.member.count({
		where: {
			organizationId,
			role: 'owner',
			restingAt: null,
			id: { not: id },
		},
	});
	if (!others) throw new ApiError(409, 'O-LO');
}

export async function listInvites(userId: string, organizationId: string) {
	await requireMember(prisma, userId, organizationId, MANAGERS);
	return invites.listOf(organizationId);
}

export const invite = (
	userId: string,
	organizationId: string,
	{ email, role, teamId }: { email: string; role: string; teamId?: string }
) =>
	change(userId, organizationId, MANAGERS, async (tx, actor) => {
		const { organizationId: id } = actor;
		const member = await tx.member.findFirst({
			where: { organizationId: id, user: { email } },
		});
		if (member) throw new ApiError(409, 'O-MB');
		if ((await invites.countOpen(tx, id)) >= MAX_OPEN_INVITES)
			throw new ApiError(409, 'O-MI');
		const team = { id: teamId, organizationId: id };
		if (teamId && !(await tx.team.count({ where: team })))
			throw new ApiError(404, 'NF');
		const created = await invites.createOf(tx, {
			organizationId: id,
			email,
			role,
			teamId,
		});
		const data = { inviteId: created.id, role, ...(teamId && { teamId }) };
		await record(tx, id, userId, 'invite.create', data);
		return created;
	});

export const withdraw = (
	userId: string,
	organizationId: string,
	inviteId: string
) =>
	change(userId, organizationId, MANAGERS, async (tx, actor) => {
		const { organizationId: id } = actor;
		if (!(await invites.remove(tx, id, inviteId)))
			throw new ApiError(404, 'NF');
		await record(tx, id, userId, 'invite.delete', { inviteId });
	});

/// What the holder of a code sees before joining.
export async function preview(code: string) {
	const found = await invites.findOf(prisma, code);
	if (!found) throw new ApiError(403, 'I-IV');
	const { role, team, organization } = found;
	return {
		...{ orgName: organization.name, role },
		...(team && { teamName: team.name }),
		...(organization.orgKey?.recovery && { recovery: true }),
	};
}

/// Joins the organisation of the code. What refuses it leaves the code as it was.
export const accept = (user: { id: string; email: string }, code: string) =>
	write(user.id, async (tx) => {
		// Before the organisation: a new member locks the person too.
		await lockUser(tx, user.id);
		const found = await invites.findOf(tx, code, user.email);
		if (!found) throw new ApiError(403, 'I-IV');
		const { id: organizationId, name } = found.organization;
		const { id: inviteId, role } = found;
		await lockOrg(tx, organizationId);
		if (!(await invites.useOf(tx, inviteId)))
			throw new ApiError(403, 'I-IV');
		const where = { organizationId, service: false };
		if (await tx.member.count({ where: { ...where, userId: user.id } }))
			throw new ApiError(409, 'O-MB');
		if ((await tx.member.count({ where })) >= MAX_MEMBERS)
			throw new ApiError(409, 'O-FL');
		const { id: memberId } = await tx.member.create({
			data: { organizationId, userId: user.id, role },
		});
		await record(tx, organizationId, user.id, 'member.join', {
			memberId,
			inviteId,
			role,
		});
		// Read only under the lock: the team may have been deleted meanwhile.
		const teamId = await invites.teamOf(tx, inviteId);
		if (teamId) {
			// Without a membership key they wait for nothing yet.
			await tx.teamMember.create({ data: { teamId, userId: user.id } });
			const data = { teamId, memberId };
			await record(tx, organizationId, user.id, 'team.add', data);
		}
		// Nobody comes back with another one after being removed.
		await withdrawOpen(tx, organizationId, user.id, user.email);
		return { id: organizationId, name, role, memberId };
	});
