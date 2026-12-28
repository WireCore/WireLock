import { createHash, randomBytes } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import prisma from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { newEpoch } from '../lib/format.js';
import { clockRevision } from '../lib/revision.js';
import { lockOrg, lockUser, MANAGERS } from '../wirecloud/access.js';
import { changeAccess } from './access.js';
import { record } from './AuditService.js';
import { askOrgKey, dropOrgKey, markSentBy } from './KeyRequestService.js';
import { ifTaken, inTurn, transaction } from './KeyService.js';
import { change, requireMember } from './OrgService.js';
import { sessionTokenOf } from './WireCloudAuthService.js';

type Tx = Prisma.TransactionClient;

const ACCESS_MS = 24 * 60 * 60_000;

const hash = (token: string) =>
	new Uint8Array(createHash('sha256').update(token).digest());
/// The same for a token that is unknown, used or out of date
const denied = () => new ApiError(403, 'PV-IV');

/// What the managers see of it, null without one: `expiresAt` until its access is used,
/// `tag` and `seenAt` after that.
export async function get(userId: string, organizationId: string) {
	await requireMember(prisma, userId, organizationId, MANAGERS);
	const found = await prisma.provisioner.findUnique({
		where: { organizationId },
	});
	if (!found) return null;
	const { memberId, expiresAt, tag, seenAt } = found;
	if (expiresAt && expiresAt.getTime() <= Date.now()) return null;
	return {
		memberId,
		tag,
		expiresAt: expiresAt?.getTime() ?? null,
		seenAt: seenAt?.getTime() ?? null,
		hasKey: !!(await prisma.orgKeyGrant.count({ where: { memberId } })),
	};
}

/// The token of an access that sets up the provisioner once, within 24 hours. It replaces
/// one that is not used yet; 409 `PV-EX` if the organisation has a provisioner.
export const create = (
	userId: string,
	organizationId: string,
	memberId: string
): Promise<string> =>
	change(userId, organizationId, MANAGERS, async (tx, member) => {
		const { organizationId, organization } = member;
		const { orgKey } = organization;
		if (!orgKey) throw new ApiError(409, 'O-NK');
		if (!orgKey.adminsSeeAll) throw new ApiError(409, 'PV-D36');
		const where = { organizationId };
		const old = await tx.provisioner.findUnique({ where });
		if (old && !old.expiresAt) throw new ApiError(409, 'PV-EX');
		// It becomes the id of both
		const taken = { where: { id: memberId } };
		if ((await tx.user.count(taken)) || (await tx.member.count(taken)))
			throw new ApiError(400, 'V-IP');
		const token = randomBytes(32).toString('base64url');
		const access = {
			memberId,
			tokenHash: hash(token),
			expiresAt: new Date(Date.now() + ACCESS_MS),
		};
		await tx.provisioner
			.upsert({ where, create: { ...where, ...access }, update: access })
			.catch(ifTaken(400, 'V-IP'));
		const data = { memberId };
		await record(tx, organizationId, userId, 'provisioner.create', data);
		return token;
	});

/// Uses the access up: the account of the provisioner, its membership and its only key,
/// which is user key and membership key at once. Then it waits for the org key.
/// `newToken`: made by it, for its sessions.
export const setup = ({
	token,
	newToken,
	key: { publicKey, wrap },
	tag,
}: {
	token: string;
	newToken: string;
	key: { publicKey: string; wrap: string };
	tag: string;
}): Promise<void> =>
	transaction(async (tx) => {
		const found = await tx.provisioner.findUnique({
			where: { tokenHash: hash(token) },
		});
		if (!found) throw denied();
		const { organizationId, memberId: id } = found;
		const keyId = 1;
		// People come before the organisation. Of two at the same moment one waits here.
		await tx.user
			.create({
				data: {
					...{ id, name: '', role: 'service' },
					email: `${id}@service.invalid`,
					keys: {
						create: {
							accountId: newEpoch(),
							...{ keyId, publicKey, password: {}, recovery: {} },
							revision: clockRevision(),
						},
					},
				},
			})
			.catch(ifTaken(403, 'PV-IV'));
		await lockOrg(tx, organizationId);
		const { count } = await tx.provisioner.updateMany({
			where: {
				organizationId,
				tokenHash: hash(token),
				expiresAt: { gt: new Date() },
			},
			data: { tokenHash: hash(newToken), expiresAt: null, tag },
		});
		if (count !== 1) throw denied();
		await tx.member.create({
			data: {
				...{ id, organizationId, userId: id },
				...{ role: 'member', service: true, lastKeyId: keyId },
				membershipKey: {
					create: { keyId, publicKey, wrap, userKeyId: keyId },
				},
			},
		});
		const data = { memberId: id, keyId };
		await record(tx, organizationId, id, 'provisioner.setup', data);
		await askOrgKey(tx, organizationId, id);
	});

/// A new session, in place of the one before. It reaches only `SERVICE_ROUTES`, for ten
/// minutes, and nothing of the organisation without a proof of the key.
export const startSession = (
	token: string,
	log: FastifyBaseLogger
): Promise<string> =>
	transaction(async (tx) => {
		const where = { tokenHash: hash(token), expiresAt: null };
		const found = await tx.provisioner.findFirst({ where });
		if (!found) throw denied();
		const { memberId: userId } = found;
		await lockUser(tx, userId);
		// Not if it was removed meanwhile
		const { count } = await tx.provisioner.updateMany({
			where,
			data: { seenAt: new Date() },
		});
		if (count !== 1) throw denied();
		await tx.session.deleteMany({ where: { userId } });
		return (await sessionTokenOf(tx, userId, log)).token;
	});

/// Before `lockOrg`, if `end` may follow: nothing the provisioner does then waits for the
/// organisation while it holds a row that has to go.
export async function lockProvisioner(
	tx: Tx,
	organizationId: string
): Promise<void> {
	const where = { organizationId };
	const found = await tx.provisioner.findUnique({ where });
	if (!found) return;
	await tx.$queryRaw`
		SELECT userId FROM UserKeys WHERE userId = ${found.memberId} FOR UPDATE`;
	await lockUser(tx, found.memberId);
}

/// Ends the provisioner or its unused access, if there is one, with its account and its
/// sessions. What it could open is stale then. Lock the organisation first.
export async function end(
	tx: Tx,
	organizationId: string,
	actorId: string | null
): Promise<boolean> {
	const where = { organizationId };
	const found = await tx.provisioner.findUnique({ where });
	if (!found) return false;
	const { memberId } = found;
	const member = await tx.member.findUnique({
		where: { id: memberId, organizationId, service: true },
		include: { membershipKey: true },
	});
	if (member) {
		const work = async () => {
			await dropOrgKey(tx, member, actorId);
			await tx.member.delete({ where: { id: memberId } });
		};
		await changeAccess(tx, [memberId], work, {
			mark: 'stale',
			refuse: false,
		});
		await markSentBy(tx, organizationId, member.membershipKey!.publicKey);
		await tx.user.delete({ where: { id: memberId } });
	}
	await tx.provisioner.delete({ where });
	const data = { memberId };
	await record(tx, organizationId, actorId, 'provisioner.remove', data);
	return true;
}

export const remove = (userId: string, organizationId: string): Promise<void> =>
	inTurn(userId, () =>
		transaction(async (tx) => {
			await requireMember(tx, userId, organizationId, MANAGERS);
			await lockProvisioner(tx, organizationId);
			await lockOrg(tx, organizationId);
			const member = await requireMember(
				tx,
				userId,
				organizationId,
				MANAGERS
			);
			if (!(await end(tx, member.organizationId, userId)))
				throw new ApiError(404, 'NF');
		})
	);
