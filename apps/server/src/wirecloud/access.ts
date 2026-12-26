import { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

/// Who manages an organisation.
export const MANAGERS = ['owner', 'admin'];

/// Everything that gives or takes access of people does this first, so that
/// it happens one after the other: a code issued before a withdrawal is deleted
/// by it, and none is redeemed beside it. Take `UserKeys` never after it, that
/// is the order of `withKeys`.
export async function lockUser(tx: Tx, ...userIds: string[]): Promise<void> {
	if (!userIds.length) return;
	await tx.$queryRaw`
		SELECT id FROM User WHERE id IN (${Prisma.join(userIds)})
		ORDER BY id FOR UPDATE`;
}

/// Whatever changes an organisation, its members, invitations or who has which
/// right to its vaults does this first, so that it happens one after the other. Lock
/// people before it, never after. Several are locked in the order of their ids.
export async function lockOrg(tx: Tx, ...ids: string[]): Promise<void> {
	if (!ids.length) return;
	await tx.$queryRaw`
		SELECT id FROM Organization FORCE INDEX (PRIMARY)
		WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
}

/// Before writing into vaults of these organisations: many can do that at once, but
/// not beside `lockOrg`. So nobody loses a right in the middle of it.
export async function shareOrgs(tx: Tx, ids: string[]): Promise<void> {
	await tx.$queryRaw`
		SELECT id FROM Organization FORCE INDEX (PRIMARY)
		WHERE id IN (${Prisma.join(ids)}) ORDER BY id LOCK IN SHARE MODE`;
}

/// After access, a role or a team of these people was taken: a sign-in under way
/// with what WireCloud granted before fails, and who has neither a company nor
/// private access left is signed out, except for `spared`. A membership that rests gives
/// no access. Lock the people first.
export async function accessTaken(
	tx: Tx,
	userIds: string[],
	spared = new Set<string | undefined>()
): Promise<void> {
	const id = { in: userIds };
	await tx.user.updateMany({
		where: { id },
		data: { accessEndedAt: new Date() },
	});
	const lost = await tx.user.findMany({
		where: {
			id,
			privateAccess: false,
			members: { none: { restingAt: null } },
		},
		select: { id: true },
	});
	const ids = lost.map((user) => user.id);
	await endSessions(tx, ...ids.filter((id) => !spared.has(id)));
}

/// Ends all sessions of these people, also those that a sign-in under way or a
/// code not yet redeemed would start. Lock the people first.
export async function endSessions(tx: Tx, ...userIds: string[]): Promise<void> {
	const userId = { in: userIds };
	await tx.cloudSignIn.deleteMany({ where: { userId } });
	await tx.session.deleteMany({ where: { userId } });
	await tx.user.updateMany({
		where: { id: userId },
		data: { accessEndedAt: new Date() },
	});
}
