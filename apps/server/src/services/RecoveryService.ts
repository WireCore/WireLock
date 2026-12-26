import prisma from '../database.js';
import type { Prisma, RecoveryRequest } from '../generated/prisma/client.js';
import { env } from '../lib/env.js';
import { ApiError } from '../lib/errors.js';
import type { AccountRecord } from '../lib/format.js';
import { sendRecovery, type Language } from '../lib/mails.js';
import { nextRevision } from '../lib/revision.js';
import { lockOrg, lockUser, MANAGERS } from '../wirecloud/access.js';
import {
	activeMembers,
	canOpen,
	heldKey,
	holders,
	type MemberWithKeys,
} from './access.js';
import { record as log } from './AuditService.js';
import { requireProof, sealedKeys, withProof } from './KeyProofService.js';
import { dropSealed, find, withKeys, type Keys } from './KeyService.js';
import { changeOrg, ownKey, type Caller } from './OrgKeyService.js';
import { requireMember } from './OrgService.js';
import { requireSet } from './recipients.js';

// Who has lost the master password and the recovery key makes a new account record, and
// somebody with the org key gives them the membership key for it, see docs/protocol.md,
// "Recovery". Requests of a person begin and end only while their `UserKeys` or the
// organisation are locked, or both.

type Tx = Prisma.TransactionClient;

/// How long a new record and a request wait.
const DAY_MS = 24 * 60 * 60_000;
const WAIT_MS = 7 * DAY_MS;
/// Of the requests of one member in one organisation
const MAILED_PER_DAY = 2;

/// That still wait: the daily job can be late.
const waiting = () => ({ createdAt: { gt: new Date(Date.now() - WAIT_MS) } });
const findPending = (tx: Tx, userId: string) =>
	tx.inactiveKeys.findFirst({
		where: { userId, state: 'pending', ...waiting() },
	});
const recordOf = ({ record }: { record: Prisma.JsonValue }) =>
	record as unknown as AccountRecord;

/// Stores the record that is to become the active one; an older one goes, with all
/// requests for it. 409 `K-VER` unless it is the next one of this account.
export const putNext = (
	{ userId, sessionId }: Caller,
	{ accountId, record }: { accountId: string; record: AccountRecord }
): Promise<void> =>
	withKeys(userId, async (tx, keys) => {
		const { keyId } = record;
		if (accountId !== keys.accountId || keyId !== keys.keyId + 1)
			throw new ApiError(409, 'K-VER');
		if (record.publicKey === keys.publicKey)
			throw new ApiError(400, 'V-IP');
		await dropPending(tx, userId);
		await withdrawAll(tx, userId);
		await tx.inactiveKeys.create({
			data: { userId, keyId, state: 'pending', record, sessionId },
		});
	});

/// Only with the active key: who has lost it can withdraw the requests.
export const removeNext = ({ userId, sessionId }: Caller): Promise<void> =>
	withProof(userId, sessionId, async (tx) => {
		if (!(await dropPending(tx, userId))) throw new ApiError(404, 'NF');
		await withdrawAll(tx, userId);
	});

const dropPending = async (tx: Tx, userId: string, until?: Date) => {
	const createdAt = { lte: until };
	const where = { userId, state: 'pending', createdAt };
	return (await tx.inactiveKeys.deleteMany({ where })).count;
};

/// Ends the requests of a person, or only some of them.
export async function withdrawAll(
	tx: Tx,
	userId: string,
	only: Prisma.RecoveryRequestWhereInput = {}
): Promise<void> {
	const requests = await tx.recoveryRequest.findMany({
		where: { ...only, key: { member: { userId } } },
	});
	for (const request of requests)
		await end(tx, request, userId, 'recovery.withdraw');
}

/// By its id alone, so that no row of others is locked. False if it is gone already.
async function end(
	tx: Tx,
	{ id, organizationId, memberId }: RecoveryRequest,
	actorId: string,
	action: 'recovery.withdraw' | 'recovery.deny'
): Promise<boolean> {
	const { count } = await tx.recoveryRequest.deleteMany({ where: { id } });
	if (count) await log(tx, organizationId, actorId, action, { memberId });
	return count > 0;
}

/// The user key that a membership key can be sealed to by a recovery: the pending one,
/// or the active one, after a recovery elsewhere or while the wrap of a recovery has not
/// proven to open. Null if there is nothing to recover.
function targetOf(
	pending: { record: Prisma.JsonValue } | null | undefined,
	active: { keyId: number; publicKey: string } | null,
	membershipKey: { userKeyId: number; releasedBy: string | null }
): { keyId: number; publicKey: string } | null {
	if (pending) return recordOf(pending);
	const { userKeyId, releasedBy } = membershipKey;
	return active?.keyId === userKeyId && !releasedBy ? null : active;
}

/// Who else can approve something for this member: managers who hold the org key and do
/// not rest.
const helpersOf = async (
	tx: Tx,
	{ id, organizationId }: { id: string; organizationId: string }
) =>
	tx.member.findMany({
		where: {
			id: { in: await holders(tx, organizationId), not: id },
			role: { in: MANAGERS },
			restingAt: null,
		},
		include: { user: true },
	});

/// Asks the holders of the org key for the own membership key. Returns the open request
/// if there is one. 409 `RC-NH` if nobody else could approve it. `isTold`: whether to send
/// mails: only for a new one, and not for more than two on a day.
export const request = (
	userId: string,
	organizationId: string
): Promise<{ id: string; memberId: string; isTold: boolean }> =>
	withKeys(userId, async (tx, keys) => {
		await lockOrg(tx, organizationId);
		const member = await requireMember(tx, userId, organizationId);
		const { id: memberId, organization } = member;
		const { orgKey } = organization;
		if (!orgKey?.recovery) throw new ApiError(409, 'RC-OFF');
		const key = await tx.membershipKey.findUnique({
			where: { memberId },
		});
		if (!key) throw new ApiError(409, 'M-NF');
		if (key.recoveryOrgKeyId !== orgKey.keyId)
			throw new ApiError(409, 'RC-NW');
		const target = targetOf(await findPending(tx, userId), keys, key);
		if (!target) throw new ApiError(409, 'RC-NK');
		if (!(await helpersOf(tx, member)).length)
			throw new ApiError(409, 'RC-NH');
		const where = { memberId, userKeyId: target.keyId, ...waiting() };
		const open = await tx.recoveryRequest.findFirst({ where });
		if (open) return { id: open.id, memberId, isTold: false };
		// One that is over, which the daily job has not seen yet
		await dropAll(tx, { memberId });
		const { id } = await tx.recoveryRequest.create({
			data: {
				organizationId: member.organizationId,
				memberId,
				userKeyId: target.keyId,
				membershipKeyId: key.keyId,
			},
		});
		const data = { memberId, keyId: key.keyId };
		const action = 'recovery.request';
		await log(tx, member.organizationId, userId, action, data);
		// By the log, because a request that was withdrawn is gone.
		const today = await tx.auditEvent.count({
			where: {
				organizationId: member.organizationId,
				actorId: userId,
				action,
				at: { gt: new Date(Date.now() - DAY_MS) },
			},
		});
		return { id, memberId, isTold: today <= MAILED_PER_DAY };
	});

/// The open requests of others that this member can approve, with all that it takes.
/// None for who does not hold the org key, or cannot open the own membership key.
export async function openRecoveries(tx: Tx, member: MemberWithKeys) {
	const orgKey = heldKey(member);
	if (!orgKey?.recovery) return [];
	if (!(await canOpen(tx, [member.id])).size) return [];
	const requests = await tx.recoveryRequest.findMany({
		where: {
			organizationId: member.organizationId,
			...waiting(),
			key: {
				recoveryOrgKeyId: orgKey.keyId,
				member: { userId: { not: member.userId }, endsAt: null },
			},
		},
		include: { key: { include: { member: { include: ofPerson() } } } },
		orderBy: { createdAt: 'asc' },
	});
	return requests.flatMap(({ key, ...request }) => {
		const { keys } = key.member.user;
		const target = targetOf(keys?.inactive[0], keys, key);
		if (target?.keyId !== request.userKeyId) return [];
		return {
			id: request.id,
			memberId: request.memberId,
			userKeyId: target.keyId,
			publicKey: target.publicKey,
			membershipKeyId: key.keyId,
			membershipPublicKey: key.publicKey,
			orgKeyId: orgKey.keyId,
			wrap: key.recoveryWrap!,
			since: request.createdAt.getTime(),
		};
	});
}
const ofPerson = () => {
	const where = { state: 'pending', ...waiting() };
	return {
		user: { select: { keys: { include: { inactive: { where } } } } },
	} satisfies Prisma.MemberInclude;
};

export const list = (caller: Caller, organizationId: string) =>
	changeOrg(caller, organizationId, undefined, async (tx, member) => {
		await requireHolder(tx, member);
		return openRecoveries(tx, member);
	});

/// The org key of who can use it: else 403 `A-NATR`, or see `ownKey`.
async function requireHolder(tx: Tx, member: MemberWithKeys) {
	const orgKey = heldKey(member);
	if (!orgKey) throw new ApiError(403, 'A-NATR');
	await ownKey(tx, member);
	return orgKey;
}

/// The own request, also while the membership rests, or one in an organisation of this
/// person. Without a lock, to know whom to lock. 404 `NF` for any other.
async function findRequest(userId: string, id: string) {
	const members = { some: { userId, restingAt: null } };
	const found = await prisma.recoveryRequest.findFirst({
		where: {
			id,
			key: {
				member: { OR: [{ userId }, { organization: { members } }] },
			},
		},
		include: { key: { include: { member: true } } },
	});
	if (!found) throw new ApiError(404, 'NF');
	return found;
}

/// What was approved, as the admin has seen it. `wrap`: the membership key for that user
/// key.
interface Approval {
	userKeyId: number;
	publicKey: string;
	membershipKeyId: number;
	orgKeyId: number;
	wrap: string;
}

/// Gives a member the membership key again. A pending record becomes the active one:
/// what the old user key opens stays sealed to it, and what it has proven ends, with all
/// sessions but the one of the new record. 409 `RC-GONE` if anything is not as it was
/// seen. Returns the membership.
export async function approve(
	caller: Caller,
	requestId: string,
	sent: Approval
): Promise<string> {
	const { id, organizationId, memberId, key } = await findRequest(
		caller.userId,
		requestId
	);
	const targetId = key.member.userId;
	const work = async (tx: Tx) => {
		await lockUser(tx, targetId);
		await lockOrg(tx, organizationId);
		const { userId } = caller;
		const member = await requireMember(tx, userId, organizationId);
		if (targetId === userId) throw new ApiError(403, 'RC-SELF');
		const orgKey = await requireHolder(tx, member);
		const seen = (await openRecoveries(tx, member)).find(
			(one) => one.id === id
		);
		if (!seen) throw new ApiError(404, 'NF');
		if (
			seen.userKeyId !== sent.userKeyId ||
			seen.publicKey !== sent.publicKey ||
			seen.membershipKeyId !== sent.membershipKeyId ||
			seen.orgKeyId !== sent.orgKeyId
		)
			throw new ApiError(409, 'RC-GONE');
		await tx.membershipKey.update({
			where: { memberId },
			data: {
				wrap: sent.wrap,
				userKeyId: seen.userKeyId,
				releasedBy: orgKey.publicKey,
			},
		});
		await activate(tx, targetId, seen.userKeyId);
		await dropSealed(tx, targetId);
		// The daily job may have ended it since: it does not wait for these locks.
		const { count } = await tx.recoveryRequest.deleteMany({
			where: { id },
		});
		if (!count) throw new ApiError(404, 'NF');
		const data = { memberId, keyId: seen.membershipKeyId };
		await log(tx, organizationId, userId, 'recovery.approve', data);
	};
	await withProof(caller.userId, caller.sessionId, work, targetId);
	return memberId;
}

/// Makes the record `keyId` the active one, unless it is that already.
async function activate(tx: Tx, userId: string, keyId: number): Promise<void> {
	const pending = await tx.inactiveKeys.findUnique({
		where: { userId_keyId: { userId, keyId }, state: 'pending' },
	});
	if (!pending) return;
	const { record: old, revision } = (await find(tx, userId))!;
	await tx.inactiveKeys.delete({
		where: { userId_keyId: { userId, keyId } },
	});
	await tx.inactiveKeys.create({
		data: { userId, keyId: old.keyId, state: 'sealed', record: old },
	});
	const next = recordOf(pending);
	await tx.userKeys.update({
		where: { userId },
		data: {
			...next,
			pending: next.pending ?? null,
			revision: nextRevision(revision),
		},
	});
	// So that every device hears that they are sealed now
	await tx.vault.updateMany({
		where: { userId, userKeyId: old.keyId, key: { not: null } },
		data: { seq: { increment: 1 } },
	});
	const ofUser = { where: { session: { userId } } };
	await tx.keyChallenge.deleteMany(ofUser);
	await tx.sessionKeyProof.deleteMany(ofUser);
	await tx.session.deleteMany({
		where: { userId, id: { not: pending.sessionId ?? '' } },
	});
	// Nor does a sign-in under way or a code start another one, see `endSessions`.
	await tx.cloudSignIn.deleteMany({ where: { userId } });
	await tx.user.update({
		where: { id: userId },
		data: { accessEndedAt: new Date() },
	});
}

/// The member withdraws it, without a proof: the key is lost. Anybody else has to hold
/// the org key.
export async function removeRequest(
	caller: Caller,
	requestId: string
): Promise<void> {
	const { userId } = caller;
	const found = await findRequest(userId, requestId);
	const { organizationId, key } = found;
	const isOwn = key.member.userId === userId;
	const isEnded = isOwn
		? await withKeys(userId, (tx) =>
				end(tx, found, userId, 'recovery.withdraw')
			)
		: await changeOrg(
				caller,
				organizationId,
				undefined,
				async (tx, member) => {
					await requireHolder(tx, member);
					return end(tx, found, userId, 'recovery.deny');
				}
			);
	if (!isEnded) throw new ApiError(404, 'NF');
}

/// What was sealed to an old user key, sealed to the active one.
interface Restored {
	keyId: number;
	vaults: { id: string; key: string }[];
	memberships: { orgId: string; keyId: number; wrap: string }[];
}

/// Brings all private vaults and membership keys of the sealed user key `keyId` over to
/// the active one. The session has to have proven both. The old record goes, except while
/// the key of a resting membership needs it. Returns the revision of the keys.
export const restore = (
	{ userId, sessionId }: Caller,
	{ keyId, vaults, memberships }: Restored
): Promise<number> =>
	withProof(userId, sessionId, async (tx, active) => {
		await requireProof(tx, sessionId, keyId);
		await sealedKeys(tx, userId, keyId);
		await lockUser(tx, userId);
		const sealed = { userKeyId: keyId, member: { userId } };
		const all = await tx.membershipKey.findMany({
			where: sealed,
			include: { member: true },
			orderBy: { member: { organizationId: 'asc' } },
		});
		for (const { member } of all) await lockOrg(tx, member.organizationId);
		await restoreVaults(tx, active, keyId, vaults);

		const members = await activeMembers(tx, userId);
		const memberIds = new Map(members.map((m) => [m.organizationId, m.id]));
		const keys = await tx.membershipKey.findMany({
			where: { ...sealed, memberId: { in: [...memberIds.values()] } },
			include: { member: true },
		});
		requireSet(
			memberships.map(({ orgId, keyId }) => ({ orgId, keyId })),
			keys.map(({ keyId, member }) => ({
				orgId: member.organizationId,
				keyId,
			})),
			(one) => [one.orgId, one.keyId]
		);
		for (const { orgId, wrap } of memberships)
			await tx.membershipKey.update({
				where: { memberId: memberIds.get(orgId)! },
				data: { wrap, userKeyId: active.keyId, releasedBy: null },
			});
		// Nothing is left for the requests there.
		const memberId = { in: keys.map((key) => key.memberId) };
		await withdrawAll(tx, userId, { memberId });
		await dropSealed(tx, userId, true);
		const revision = nextRevision(active.revision);
		await tx.userKeys.update({ where: { userId }, data: { revision } });
		return revision;
	});

async function restoreVaults(
	tx: Tx,
	{ userId, keyId: userKeyId }: Keys,
	oldKeyId: number,
	sent: Restored['vaults']
): Promise<void> {
	const stored = await tx.vault.findMany({
		where: { userId, userKeyId: oldKeyId, key: { not: null } },
		select: { id: true, revision: true },
		orderBy: { id: 'asc' },
	});
	requireSet<{ id: string }>(sent, stored, ({ id }) => [id]);
	const keys = new Map(sent.map(({ id, key }) => [id, key]));
	for (const { id, revision } of stored)
		await tx.vault.update({
			where: { id },
			data: {
				key: keys.get(id)!,
				userKeyId,
				revision: nextRevision(revision),
				seq: { increment: 1 },
			},
		});
}

/// What waits for a person: since when a new record, and where it was asked for help.
/// Every device shows it, so that somebody who still has the key can cancel it.
export async function recoveryOf(tx: Tx, userId: string, activeKeyId?: number) {
	const pending = await findPending(tx, userId);
	const requests = await tx.recoveryRequest.findMany({
		where: {
			key: { member: { userId } },
			// Without those for a record that waited too long
			userKeyId: pending?.keyId ?? activeKeyId,
			...waiting(),
		},
		orderBy: { createdAt: 'asc' },
	});
	if (!pending && !requests.length) return undefined;
	return {
		next: pending && {
			keyId: pending.keyId,
			publicKey: recordOf(pending).publicKey,
			since: pending.createdAt.getTime(),
		},
		requests: requests.map(({ id, organizationId: org, createdAt }) => ({
			id,
			org,
			since: createdAt.getTime(),
		})),
	};
}

/// Ends new records and requests that nobody has answered in seven days, without a line
/// in the log of the organisation. And old records whose last membership was taken by
/// others, who do not lock the keys of the person. An error of one account is thrown only
/// after all others.
export async function clearRecoveries(): Promise<void> {
	const until = new Date(Date.now() - WAIT_MS);
	const createdAt = { lte: until };
	const old = await prisma.inactiveKeys.findMany({
		where: { OR: [{ state: 'pending', createdAt }, { state: 'sealed' }] },
		select: { userId: true },
		distinct: ['userId'],
	});
	const errors: unknown[] = [];
	for (const { userId } of old) {
		try {
			await withKeys(userId, async (tx) => {
				await dropSealed(tx, userId);
				if (!(await dropPending(tx, userId, until))) return;
				const where = { key: { member: { userId } } };
				await dropAll(tx, where);
			});
		} catch (error) {
			// Reset meanwhile, or busy until the next time
			if (!(error instanceof ApiError)) errors.push(error);
		}
	}
	await dropAll(prisma, { createdAt });
	if (errors.length) throw errors[0];
}

async function dropAll(
	tx: Tx,
	where: Prisma.RecoveryRequestWhereInput
): Promise<void> {
	const found = await tx.recoveryRequest.findMany({ where });
	const id = { in: found.map((request) => request.id) };
	await tx.recoveryRequest.deleteMany({ where: { id } });
}

/// Mails after a request, to the member and to who can help, or after an approval, to
/// the member. One after the other, whatever becomes of each. Without mail nothing. The
/// server knows no language of the recipients, so all get that of who sent the request.
export async function tell(
	what: 'request' | 'approval',
	memberId: string,
	language: Language,
	onError: (error: unknown) => void
): Promise<void> {
	if (!env.SMTP_HOST) return;
	try {
		const member = await prisma.member.findUnique({
			where: { id: memberId },
			include: { user: true, organization: true },
		});
		if (!member) return;
		const { user, organization } = member;
		const { email } = user;
		const about = { org: organization.name.replace(/\s+/g, ' '), email };
		const send = (kind: 'asked' | 'waits' | 'done', to: string) =>
			sendRecovery(kind, to, about, language).catch(onError);
		if (what === 'approval') return await send('done', email);
		await send('asked', email);
		for (const { user } of await helpersOf(prisma, member))
			await send('waits', user.email);
	} catch (error) {
		onError(error);
	}
}
