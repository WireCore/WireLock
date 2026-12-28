import prisma from '../database.js';
import { Prisma, type Member } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { newEpoch, type AccountRecord, type vault } from '../lib/format.js';
import { clockRevision, nextRevision } from '../lib/revision.js';
import { lockOrg, lockUser } from '../wirecloud/access.js';
import { changeAccess, dropGrants } from './access.js';
import { dropOrgKey, dropTeamKeys, markSentBy } from './KeyRequestService.js';
import type { z } from 'zod';

/// A passed proof of possession counts this long for its session.
const PROOF_MS = 2 * 60_000;

/// One transaction, run once more if the database ended it to resolve a
/// deadlock, or because a row changed while a statement read: nothing of it was
/// kept then.
export async function transaction<T>(
	work: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> {
	const run = () =>
		prisma.$transaction(work, {
			// The row locks are enough; the default would also lock gaps
			// between rows, where other accounts insert theirs.
			isolationLevel: 'ReadCommitted',
			// `remove` can have 50,000 entries to delete.
			timeout: 60_000,
		});
	return inSlot(() =>
		run().catch((error: unknown) => {
			const code = repeatCode(error);
			if (!code) throw error;
			tellRepeat(code);
			return run();
		})
	);
}

interface DriverMeta {
	driverAdapterError?: { cause?: { kind?: string; code?: number } };
}

/// `ER_CHECKREAD` of MariaDB, "try restarting transaction"
const ROW_CHANGED = 1020;

/// The code with which the database asks for another try. Prisma has one of its own for
/// a deadlock, but not for `$queryRaw`.
function repeatCode(error: unknown): string | undefined {
	if (!(error instanceof Prisma.PrismaClientKnownRequestError))
		return undefined;
	const cause = (error.meta as DriverMeta | undefined)?.driverAdapterError
		?.cause;
	if (cause?.code === ROW_CHANGED) return String(ROW_CHANGED);
	return error.code === 'P2034' || cause?.kind === 'TransactionWriteConflict'
		? 'P2034'
		: undefined;
}

let tellRepeat: (code: string) => void = () => {};
/// Who hears of a transaction that is run again: the log of the server.
export const onRepeat = (tell: typeof tellRepeat): void => {
	tellRepeat = tell;
};

// Who finds no free connection within 2 s fails (`database.ts`), so the
// transactions that write wait here instead, without one: at most 5 of the 10
// connections are theirs, and only one for each user, whose others would hold
// theirs just to wait for the row lock.
let slots = 5;
const waiting: (() => void)[] = [];

async function inSlot<T>(work: () => Promise<T>): Promise<T> {
	if (slots > 0) slots--;
	else await new Promise<void>((resolve) => waiting.push(resolve));
	try {
		return await work();
	} finally {
		const next = waiting.shift();
		if (next) next();
		else slots++;
	}
}

/// How many of a user may wait: each has a body of up to 4 MB in memory.
const MAX_WAITING = 30;

/// For each user, what runs or waits in this process.
const turns = new Map<string, { count: number; last: Promise<unknown> }>();

/// Runs `work` after what came before it for this user. 429 `RL` if too much
/// waits already. `work` must not call this again, it would wait for itself.
export async function inTurn<T>(
	userId: string,
	work: () => Promise<T>
): Promise<T> {
	const turn = turns.get(userId) ?? { count: 0, last: Promise.resolve() };
	if (turn.count > MAX_WAITING) throw new ApiError(429, 'RL');
	turns.set(userId, turn);
	turn.count++;
	const result = turn.last.then(work);
	turn.last = result.catch(() => undefined);
	try {
		return await result;
	} finally {
		turn.count--;
		if (turn.count === 0) turns.delete(userId);
	}
}

/// The active ones of a person
export interface Keys {
	userId: string;
	accountId: string;
	keyId: number;
	publicKey: string;
	revision: number;
}

/// Runs `work` while the user's keys are locked, so that whatever changes or
/// proves them happens one after the other, also with several servers. Vaults
/// and entries change only in here. 404 `K-NF` without keys. `otherId`: a person
/// whose keys change too; both are locked in the order of their ids.
export function withKeys<T>(
	userId: string,
	work: (tx: Prisma.TransactionClient, keys: Keys) => Promise<T>,
	otherId = userId
): Promise<T> {
	return inTurn(userId, () =>
		transaction(async (tx) => {
			const found = await tx.$queryRaw<Keys[]>`
				SELECT userId, accountId, keyId, publicKey, revision
				FROM UserKeys FORCE INDEX (PRIMARY)
				WHERE userId IN (${userId}, ${otherId})
				ORDER BY userId FOR UPDATE`;
			const keys = found.find((row) => row.userId === userId);
			if (!keys) throw new ApiError(404, 'K-NF');
			return work(tx, keys);
		})
	);
}

export async function get(userId: string) {
	const keys = await find(prisma, userId);
	if (!keys) throw new ApiError(404, 'K-NF');
	return keys;
}

export async function find(db: Prisma.TransactionClient, userId: string) {
	const keys = await db.userKeys.findUnique({
		where: { userId },
		include: {
			inactive: {
				where: { state: 'sealed' },
				select: { keyId: true, record: true },
				orderBy: { keyId: 'asc' },
			},
		},
	});
	if (!keys) return null;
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
		/// The records before a recovery that something is still sealed to
		...(keys.inactive.length && { sealed: keys.inactive }),
	};
}

/// Drops the records from before a recovery that neither a private vault nor a membership
/// key, resting or not, is sealed to any more. The devices hear of it by the revision of
/// the keys, which stays with `silent`.
export async function dropSealed(
	tx: Prisma.TransactionClient,
	userId: string,
	silent = false
): Promise<void> {
	const sealed = await tx.inactiveKeys.findMany({
		where: { userId, state: 'sealed' },
		select: { keyId: true },
	});
	let dropped = 0;
	for (const { keyId } of sealed) {
		const used =
			(await tx.vault.count({
				where: { userId, userKeyId: keyId, key: { not: null } },
			})) ||
			(await tx.membershipKey.count({
				where: { userKeyId: keyId, member: { userId } },
			}));
		if (used) continue;
		const where = { userId_keyId: { userId, keyId } };
		await tx.inactiveKeys.delete({ where });
		dropped++;
	}
	if (!dropped || silent) return;
	const where = { userId };
	const { revision } = await tx.userKeys.findUniqueOrThrow({ where });
	const data = { revision: nextRevision(revision) };
	await tx.userKeys.update({ where, data });
}

/// The keys and their vaults, or nothing at all. Returns the revision. An account that was deleted on
/// purpose comes back only with `again`.
export async function create(
	userId: string,
	keys: {
		accountId: string;
		record: AccountRecord;
		vaults: z.infer<typeof vault>[];
		again?: true;
	}
): Promise<number> {
	const { accountId, record, vaults, again } = keys;
	const work = async (tx: Prisma.TransactionClient) => {
		const revision = clockRevision();
		await tx.userKeys
			.create({ data: { userId, accountId, ...record, revision } })
			.catch(ifTaken(409, 'K-EX'));
		// Only now: the line above waits for a deletion that is under way.
		const reset = await tx.resetAccount.deleteMany({
			where: { userId, accountId },
		});
		if (reset.count && !again) throw new ApiError(409, 'K-RS');
		// An id that is taken belongs to someone else. The answer is the
		// same as for an id that is twice in the request.
		await tx.vault
			.createMany({
				data: vaults.map((v) => ({
					...v,
					userId,
					userKeyId: record.keyId,
					revision,
					epoch: newEpoch(),
				})),
			})
			.catch(ifTaken(400, 'V-IP'));
		return revision;
	};
	return inTurn(userId, () => transaction(work));
}

/// Another error for a row that exists already
export const ifTaken = (status: number, code: string) => (error: unknown) => {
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
				keyId: keys.keyId,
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
	const revision = nextRevision(stored);
	await tx.userKeys.update({
		where: { userId },
		data: { ...data, revision },
	});
	return revision;
}

/// Keys, also pending and sealed ones, private vaults with their entries, open proofs
/// and what the person has of the keys of organisations and their vaults; the
/// memberships stay. Remembers the account, so that other devices may drop their copy.
/// `seen`: the keys and private vaults the client has; 409 `S-CF` if anything has
/// changed since.
export function remove(
	userId: string,
	seen?: {
		revision: number;
		vaults: Record<string, { seq: number; epoch: string }>;
	}
): Promise<void> {
	return withKeys(userId, async (tx, { accountId, revision }) => {
		if (seen) {
			const vaults = await tx.vault.findMany({
				where: { userId, key: { not: null } },
				select: { id: true, seq: true, epoch: true },
			});
			const known = new Map(Object.entries(seen.vaults));
			const isSame =
				seen.revision === revision &&
				vaults.length === known.size &&
				vaults.every(({ id, seq, epoch }) => {
					const vault = known.get(id);
					return vault?.seq === seq && vault.epoch === epoch;
				});
			if (!isSame) throw new ApiError(409, 'S-CF');
		}
		// Only private ones. `UserKeys` guards them, so they can come before `User`
		// in the order of the locks.
		await tx.vault.deleteMany({ where: { userId } });
		// After the entries, which can take long: others wait for these locks.
		await removeOrgKeys(tx, userId);
		// These lock the sessions, as an event of WireCloud does after `User`.
		await dropProofs(tx, userId);
		await tx.userKeys.delete({ where: { userId } });
		// Not there yet: `create` removes it.
		await tx.resetAccount.create({ data: { userId, accountId } });
	});
}

/// Of all sessions of the person. By their ids: a condition on `session` would read the
/// rows of everybody, and wait for whoever is just proving a key.
export async function dropProofs(
	tx: Prisma.TransactionClient,
	userId: string
): Promise<void> {
	const sessions = await tx.session.findMany({
		where: { userId },
		select: { id: true },
	});
	const where = { sessionId: { in: sessions.map(({ id }) => id) } };
	await tx.keyChallenge.deleteMany({ where });
	await tx.sessionKeyProof.deleteMany({ where });
}

/// In all organisations of the person. `Member.lastKeyId` stays, so that no old
/// wrap fits the next membership key. Never refused, so that a vault can be left
/// that nobody can manage, and a team whose key nobody holds. The keys of the vaults
/// are stale, but not exposed: the person stays a member.
async function removeOrgKeys(
	tx: Prisma.TransactionClient,
	userId: string
): Promise<void> {
	await lockUser(tx, userId);
	const members = await tx.member.findMany({
		where: { userId, membershipKey: { isNot: null } },
		include: { membershipKey: true },
		orderBy: { organizationId: 'asc' },
	});
	for (const { organizationId } of members) await lockOrg(tx, organizationId);
	for (const member of members)
		await dropMembershipKey(tx, member, member.membershipKey!.publicKey);
}

/// Takes the membership key `publicKey` of a member and all that hangs on it, as in a
/// reset. Lock the organisation first.
export async function dropMembershipKey(
	tx: Prisma.TransactionClient,
	member: Member,
	publicKey: string
): Promise<void> {
	const { id: memberId, organizationId, userId } = member;
	const work = async () => {
		await dropOrgKey(tx, member, userId);
		await dropTeamKeys(tx, member, userId);
		await dropGrants(tx, member, userId);
	};
	await changeAccess(tx, [memberId], work, { mark: 'stale', refuse: false });
	await markSentBy(tx, organizationId, publicKey);
	await tx.membershipKey.delete({ where: { memberId } });
	// Sealed to this key
	await tx.keyVouch.deleteMany({ where: { recipientId: memberId } });
}
