import type { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

/// Everything that gives or takes access of a person does this first, so that
/// it happens one after the other: a code issued before a withdrawal is deleted
/// by it, and none is redeemed beside it. Take `UserKeys` never after it, that
/// is the order of `withKeys`.
export async function lockUser(tx: Tx, userId: string): Promise<void> {
	await tx.$queryRaw`SELECT id FROM User WHERE id = ${userId} FOR UPDATE`;
}

/// Takes the person's access to these companies: memberships and teams, never
/// data. Lock the person first.
export async function removeAccess(
	tx: Tx,
	userId: string,
	organizationIds: string[]
): Promise<void> {
	const organizationId = { in: organizationIds };
	await tx.teamMember.deleteMany({
		where: { userId, team: { organizationId } },
	});
	await tx.member.deleteMany({ where: { userId, organizationId } });
}

/// Ends all sessions of the person, also those that a sign-in under way or a
/// code not yet redeemed would start. Lock the person first.
export async function endSessions(tx: Tx, userId: string): Promise<void> {
	await tx.cloudSignIn.deleteMany({ where: { userId } });
	await tx.session.deleteMany({ where: { userId } });
	await tx.user.updateMany({
		where: { id: userId },
		data: { accessEndedAt: new Date() },
	});
}
