import prisma from '../database.js';
import type { Member, Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { lockUser, removeAccess } from '../wirecloud/access.js';
import { record } from './AuditService.js';
import * as invites from './InviteService.js';
import { transaction } from './KeyService.js';

type Tx = Prisma.TransactionClient;

const MAX_MEMBERS = 500;
/// Who manages an organisation.
export const MANAGERS = ['owner', 'admin'];

/// The membership of the person. 404 `NF` without one or while it rests, 403
/// `A-NATR` if its role is not one of `roles`.
export async function requireMember(
	db: Tx,
	userId: string,
	organizationId: string,
	roles?: string[]
): Promise<Member> {
	const member = await db.member.findUnique({
		where: {
			organizationId_userId: { organizationId, userId },
			restingAt: null,
		},
	});
	if (!member) throw new ApiError(404, 'NF');
	if (roles) requireRole(member, roles);
	return member;
}

function requireRole(member: Member, roles: string[]): void {
	if (!roles.includes(member.role)) throw new ApiError(403, 'A-NATR');
}

/// Whatever changes an organisation, its members or invitations does this first,
/// so that it happens one after the other. Lock people before it, never after.
export async function lockOrg(tx: Tx, id: string): Promise<void> {
	await tx.$queryRaw`
		SELECT id FROM Organization WHERE id = ${id} FOR UPDATE`;
}

/// Runs `work` while the organisation is locked, with the membership of the person
/// (see `requireMember`).
const change = <T>(
	userId: string,
	organizationId: string,
	roles: string[] | undefined,
	work: (tx: Tx, actor: Member) => Promise<T>
): Promise<T> =>
	transaction(async (tx) => {
		await lockOrg(tx, organizationId);
		return work(tx, await requireMember(tx, userId, organizationId, roles));
	});

/// A new organisation with this person as its owner.
export const create = (userId: string, name: string) =>
	transaction(async (tx) => {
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

/// With its members, teams and invitations; the log stays.
export const remove = (userId: string, organizationId: string) =>
	change(userId, organizationId, ['owner'], async (tx, actor) => {
		const { organizationId: id } = actor;
		await tx.organization.delete({ where: { id } });
		await record(tx, id, userId, 'org.delete');
	});

export async function members(userId: string, organizationId: string) {
	await requireMember(prisma, userId, organizationId);
	const found = await prisma.member.findMany({
		where: { organizationId },
		include: { user: { select: { name: true, email: true } } },
		orderBy: { user: { email: 'asc' } },
	});
	return found.map(({ id, userId, user, role, restingAt }) => ({
		id,
		userId,
		...user,
		role,
		resting: restingAt !== null,
		key: null,
	}));
}

export const changeRole = (
	userId: string,
	organizationId: string,
	memberId: string,
	role: string
) =>
	change(userId, organizationId, MANAGERS, async (tx, actor) => {
		const target = await find(tx, actor, memberId);
		if (!target) throw new ApiError(404, 'NF');
		if ([target.role, role].includes('owner'))
			requireRole(actor, ['owner']);
		if (target.role === role) return;
		await keepOwner(tx, target);
		await tx.member.update({ where: { id: memberId }, data: { role } });
		await record(tx, actor.organizationId, userId, 'member.role', {
			memberId,
			userId: target.userId,
			from: target.role,
			to: role,
		});
	});

/// Removes a member, or lets the person leave.
export const removeMember = (
	userId: string,
	organizationId: string,
	memberId: string
) =>
	change(userId, organizationId, undefined, async (tx, actor) => {
		const target = await find(tx, actor, memberId);
		const leaves = target?.id === actor.id;
		if (!leaves) requireRole(actor, MANAGERS);
		if (!target) throw new ApiError(404, 'NF');
		if (target.role === 'owner') requireRole(actor, ['owner']);
		await keepOwner(tx, target);
		await removeAccess(tx, [target.userId], [actor.organizationId]);
		await record(
			tx,
			actor.organizationId,
			userId,
			leaves ? 'member.leave' : 'member.remove',
			{
				memberId,
				...(!leaves && { userId: target.userId }),
				role: target.role,
			}
		);
	});

const find = (tx: Tx, { organizationId }: Member, id: string) =>
	tx.member.findUnique({ where: { id, organizationId } });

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
	{ email, role }: { email: string; role: string }
) =>
	change(userId, organizationId, MANAGERS, async (tx, actor) => {
		const { organizationId: id } = actor;
		const member = await tx.member.findFirst({
			where: { organizationId: id, user: { email } },
		});
		if (member) throw new ApiError(409, 'O-MB');
		const created = await invites.createOf(tx, {
			organizationId: id,
			email,
			role,
		});
		const data = { inviteId: created.id, role };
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
	return { orgName: found.organization.name, role: found.role };
}

/// Joins the organisation of the code. What refuses it leaves the code as it was.
export const accept = (user: { id: string; email: string }, code: string) =>
	transaction(async (tx) => {
		// Before the organisation: a new member locks the person too.
		await lockUser(tx, user.id);
		const found = await invites.findOf(tx, code, user.email);
		if (!found) throw new ApiError(403, 'I-IV');
		const { id: organizationId, name } = found.organization;
		const { id: inviteId, role } = found;
		await lockOrg(tx, organizationId);
		if (!(await invites.useOf(tx, organizationId, inviteId, user.email)))
			throw new ApiError(403, 'I-IV');
		const where = { organizationId };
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
		return { id: organizationId, name, role, memberId };
	});
