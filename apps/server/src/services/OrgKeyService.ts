import type {
	Member,
	MembershipKey,
	Prisma,
} from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { lockOrg, MANAGERS } from '../wirecloud/access.js';
import { record } from './AuditService.js';
import { withProof } from './KeyProofService.js';
import { askOrgKey } from './KeyRequestService.js';
import { nextRevision } from './KeyService.js';
import { requireMember } from './OrgService.js';

type Tx = Prisma.TransactionClient;

/// Who sends a request, with the session that has to have a proof.
export interface Caller {
	userId: string;
	sessionId: string;
}
/// A wrap and the public key of who made it.
interface Sent {
	from: string;
	wrap: string;
}

/// How many requests one answer has.
const MAX_REQUESTS = 50;

/// Runs `work` after the proof, while the organisation is locked, with the
/// membership of the caller (see `requireMember`).
const change = <T>(
	{ userId, sessionId }: Caller,
	organizationId: string,
	roles: string[] | undefined,
	work: (tx: Tx, member: Member) => Promise<T>
): Promise<T> =>
	withProof(userId, sessionId, async (tx) => {
		await lockOrg(tx, organizationId);
		return work(tx, await requireMember(tx, userId, organizationId, roles));
	});

/// The membership key of the caller; 409 `M-NF` without one.
async function ownKey(tx: Tx, { id }: Member): Promise<MembershipKey> {
	const where = { memberId: id };
	const key = await tx.membershipKey.findUnique({ where });
	if (!key) throw new ApiError(409, 'M-NF');
	return key;
}

/// 400 `V-IP` unless the wrap names the caller's own key as its sender.
async function requireSender(tx: Tx, member: Member, { from }: Sent) {
	if ((await ownKey(tx, member)).publicKey !== from)
		throw new ApiError(400, 'V-IP');
}

export const createMembershipKey = (
	caller: Caller,
	organizationId: string,
	key: { keyId: number; publicKey: string; wrap: string }
): Promise<void> =>
	change(caller, organizationId, undefined, async (tx, member) => {
		const { id: memberId, organizationId } = member;
		const { keyId } = key;
		if (await tx.membershipKey.count({ where: { memberId } }))
			throw new ApiError(409, 'M-KE');
		if (keyId !== member.lastKeyId + 1) throw new ApiError(409, 'M-VER');
		await tx.membershipKey.create({ data: { memberId, ...key } });
		await tx.member.update({
			where: { id: memberId },
			data: { lastKeyId: keyId },
		});
		const data = { memberId, keyId };
		await record(tx, organizationId, caller.userId, 'member.key', data);
		await askOrgKey(tx, organizationId, memberId);
	});

/// Replaces the pins and returns their new revision.
export const putPins = (
	caller: Caller,
	organizationId: string,
	{ revision, pins }: { revision: number; pins: string }
): Promise<number> =>
	change(caller, organizationId, undefined, async (tx, member) => {
		const { memberId, pinsRevision } = await ownKey(tx, member);
		if (pinsRevision !== revision) throw new ApiError(409, 'S-CF');
		const next = nextRevision(revision);
		await tx.membershipKey.update({
			where: { memberId },
			data: { pins, pinsRevision: next },
		});
		return next;
	});

/// The first org key, which the caller then holds.
export const createOrgKey = (
	caller: Caller,
	organizationId: string,
	{ publicKey, from, wrap }: Sent & { publicKey: string }
): Promise<void> =>
	change(caller, organizationId, MANAGERS, async (tx, member) => {
		const { id: memberId, organizationId } = member;
		await requireSender(tx, member, { from, wrap });
		if (await tx.orgKey.count({ where: { organizationId } }))
			throw new ApiError(409, 'O-KE');
		const keyId = 1;
		await tx.orgKey.create({ data: { organizationId, keyId, publicKey } });
		await tx.orgKeyGrant.create({
			data: { organizationId, keyId, memberId, from, wrap },
		});
		const { userId } = caller;
		await record(tx, organizationId, userId, 'orgkey.create', { keyId });
		await askOrgKey(tx, organizationId);
	});

/// Replaces the caller's wrap of the org key by one of their own.
export const adoptOrgKey = (
	caller: Caller,
	organizationId: string,
	{ keyId, from, wrap }: Sent & { keyId: number }
): Promise<void> =>
	change(caller, organizationId, MANAGERS, async (tx, member) => {
		const { id: memberId, organizationId } = member;
		await requireSender(tx, member, { from, wrap });
		const orgKey = await tx.orgKey.findUnique({
			where: { organizationId },
		});
		if (orgKey && orgKey.keyId !== keyId) throw new ApiError(409, 'O-VER');
		const { count } = await tx.orgKeyGrant.updateMany({
			where: { organizationId, keyId, memberId },
			data: { from, wrap },
		});
		if (!count) throw new ApiError(404, 'NF');
	});

/// The current org key if the member may hand it on, else null.
async function heldBy(tx: Tx, { id, organizationId, role }: Member) {
	const orgKey = await tx.orgKey.findUnique({ where: { organizationId } });
	if (!orgKey || !MANAGERS.includes(role)) return null;
	const { keyId } = orgKey;
	const where = { organizationId, keyId, memberId: id };
	return (await tx.orgKeyGrant.count({ where })) ? orgKey : null;
}

/// Who may still get the org key: managers with a membership key.
const canReceive = {
	role: { in: MANAGERS },
	membershipKey: { isNot: null },
};

/// What the caller can fulfil, with all that the wrap needs.
export const listRequests = (
	{ userId, sessionId }: Caller,
	organizationId: string
) =>
	withProof(userId, sessionId, async (tx) => {
		const member = await requireMember(tx, userId, organizationId);
		const orgKey = await heldBy(tx, member);
		if (!orgKey) return [];
		const requests = await tx.keyRequest.findMany({
			where: {
				kind: 'org_key',
				organizationId: member.organizationId,
				keyId: orgKey.keyId,
			},
		});
		const ids = new Map(requests.map((r) => [r.memberId, r.id]));
		const members = await tx.member.findMany({
			where: { ...canReceive, id: { in: [...ids.keys()] } },
			include: { membershipKey: true },
			orderBy: { id: 'asc' },
			take: MAX_REQUESTS,
		});
		return members.map(({ id, membershipKey }) => ({
			id: ids.get(id)!,
			kind: 'org_key',
			memberId: id,
			keyId: membershipKey!.keyId,
			publicKey: membershipKey!.publicKey,
			orgKeyId: orgKey.keyId,
		}));
	});

/// Stores the wrap that a request asks for; `keyId` is that of the membership key
/// it was made for.
export const fulfill = (
	{ userId, sessionId }: Caller,
	id: string,
	{ keyId, from, wrap }: Sent & { keyId: number }
): Promise<void> =>
	withProof(userId, sessionId, async (tx) => {
		const where = { id };
		const found = await tx.keyRequest.findUnique({ where });
		if (!found) throw new ApiError(404, 'NF');
		const { organizationId, memberId } = found;
		await lockOrg(tx, organizationId);
		const caller = await requireMember(tx, userId, organizationId);
		const orgKey = await heldBy(tx, caller);
		if (!orgKey) throw new ApiError(403, 'A-NATR');
		await requireSender(tx, caller, { from, wrap });
		const target = await tx.member.findUnique({
			where: { ...canReceive, id: memberId },
			include: { membershipKey: true },
		});
		// Fulfilled, or its member gone, while this waited for the lock
		const { count } = await tx.keyRequest.deleteMany({ where });
		if (!count || !target) throw new ApiError(404, 'NF');
		if (found.keyId !== orgKey.keyId) throw new ApiError(409, 'O-VER');
		if (target.membershipKey!.keyId !== keyId)
			throw new ApiError(409, 'M-VER');
		await tx.orgKeyGrant.create({
			data: { organizationId, keyId: orgKey.keyId, memberId, from, wrap },
		});
		const data = { memberId, keyId: orgKey.keyId };
		await record(tx, organizationId, userId, 'orgkey.give', data);
	});

/// Whether managers see all vaults. It comes with the org key: 409 `O-NK` before.
export const setPolicy = (
	caller: Caller,
	organizationId: string,
	adminsSeeAll: boolean
): Promise<void> =>
	change(caller, organizationId, MANAGERS, async (tx, member) => {
		const where = { organizationId: member.organizationId };
		const orgKey = await tx.orgKey.findUnique({ where });
		if (!orgKey) throw new ApiError(409, 'O-NK');
		if (orgKey.adminsSeeAll === adminsSeeAll) return;
		await tx.orgKey.update({ where, data: { adminsSeeAll } });
		await record(
			tx,
			member.organizationId,
			caller.userId,
			'policy.change',
			{ adminsSeeAll }
		);
	});
