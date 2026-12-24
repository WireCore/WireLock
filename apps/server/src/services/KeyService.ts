import prisma from '../database.js';
import { Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { newEpoch, type AccountRecord, type vault } from '../lib/format.js';
import type { z } from 'zod';

/// A passed proof of possession counts this long for its session.
const PROOF_MS = 2 * 60_000;

/// Runs `work` while the user's keys are locked, so that whatever changes or
/// proves them happens one after the other. 404 `K-NF` without keys.
export function withKeys<T>(
	userId: string,
	work: (
		tx: Prisma.TransactionClient,
		keys: { accountId: string; publicKey: string; revision: number }
	) => Promise<T>
): Promise<T> {
	return prisma.$transaction(
		async (tx) => {
			const [keys] = await tx.$queryRaw<
				{ accountId: string; publicKey: string; revision: number }[]
			>`SELECT accountId, publicKey, revision FROM UserKeys
				WHERE userId = ${userId} FOR UPDATE`;
			if (!keys) throw new ApiError(404, 'K-NF');
			return work(tx, keys);
		},
		{
			// The row lock is enough; the default would also lock gaps between
			// rows, where other accounts insert theirs.
			isolationLevel: 'ReadCommitted',
			// `remove` can have 50,000 entries to delete.
			timeout: 60_000,
		}
	);
}

export async function get(userId: string) {
	const keys = await prisma.userKeys.findUnique({ where: { userId } });
	if (!keys) throw new ApiError(404, 'K-NF');
	const { accountId, keyId, publicKey, password, recovery, pending } = keys;
	return {
		accountId,
		record: {
			keyId,
			publicKey,
			password,
			recovery,
			...(pending !== null && { pending }),
		},
		revision: keys.revision,
	};
}

/// The keys and their vaults, or nothing at all.
export async function create(
	userId: string,
	keys: {
		accountId: string;
		record: AccountRecord;
		vaults: z.infer<typeof vault>[];
	}
): Promise<void> {
	const { accountId, record, vaults } = keys;
	await prisma.$transaction(
		async (tx) => {
			await tx.userKeys
				.create({ data: { userId, accountId, ...record } })
				.catch(ifTaken(409, 'K-EX'));
			// An id that is taken belongs to someone else. The answer is the
			// same as for an id that is twice in the request.
			await tx.vault
				.createMany({
					data: vaults.map((v) => ({
						...v,
						userId,
						epoch: newEpoch(),
					})),
				})
				.catch(ifTaken(400, 'V-IP'));
			// It is back: a device must not drop its copy of it any more.
			await tx.resetAccount.deleteMany({ where: { userId, accountId } });
		},
		{ isolationLevel: 'ReadCommitted' }
	);
}

const ifTaken = (status: number, code: string) => (error: unknown) => {
	const taken =
		error instanceof Prisma.PrismaClientKnownRequestError &&
		error.code === 'P2002';
	throw taken ? new ApiError(status, code) : error;
};

export type KeyChange = Partial<
	Pick<AccountRecord, 'password' | 'recovery' | 'pending'>
>;

/// Replaces the named parts and uses up the proof of the session. Returns the
/// new revision.
export function change(
	userId: string,
	sessionId: string,
	revision: number,
	parts: KeyChange
): Promise<number> {
	return withKeys(userId, async (tx, keys) => {
		const { count } = await tx.sessionKeyProof.deleteMany({
			where: {
				sessionId,
				verifiedAt: { gt: new Date(Date.now() - PROOF_MS) },
			},
		});
		if (count !== 1) throw new ApiError(403, 'K-PR');
		// A conflict rolls back, so the proof stays.
		return write(tx, userId, keys.revision, revision, {
			password: parts.password,
			recovery: parts.recovery,
			// It is bound to the recovery wrap: an older one is worthless.
			pending: parts.recovery && (parts.pending ?? null),
		});
	});
}

export function clearPending(
	userId: string,
	revision: number
): Promise<number> {
	return withKeys(userId, (tx, keys) =>
		write(tx, userId, keys.revision, revision, { pending: null })
	);
}

async function write(
	tx: Prisma.TransactionClient,
	userId: string,
	stored: number,
	known: number,
	data: Prisma.UserKeysUpdateInput
): Promise<number> {
	if (stored !== known) throw new ApiError(409, 'S-CF');
	const revision = stored + 1;
	await tx.userKeys.update({
		where: { userId },
		data: { ...data, revision },
	});
	return revision;
}

/// Keys, vaults with their entries and open proofs. Remembers the account, so
/// that other devices may drop their copy.
export function remove(userId: string): Promise<void> {
	return withKeys(userId, async (tx, { accountId }) => {
		const ofUser = { where: { session: { userId } } };
		await tx.keyChallenge.deleteMany(ofUser);
		await tx.sessionKeyProof.deleteMany(ofUser);
		await tx.vault.deleteMany({ where: { userId } });
		await tx.userKeys.delete({ where: { userId } });
		// Not there yet: `create` removes it.
		await tx.resetAccount.create({ data: { userId, accountId } });
	});
}
