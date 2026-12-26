import type { Member, Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { MANAGERS } from '../wirecloud/access.js';
import { record } from './AuditService.js';

// Who holds the org key and who waits for it. Lock the organisation before any
// of these.

type Tx = Prisma.TransactionClient;
type OfMember = Pick<Member, 'id' | 'organizationId'>;

/// Requests the org key for every manager with a membership key who does not hold
/// it, or only for the member `id`. Nothing happens before there is one.
export async function askOrgKey(
	tx: Tx,
	organizationId: string,
	id?: string
): Promise<void> {
	const orgKey = await tx.orgKey.findUnique({ where: { organizationId } });
	if (!orgKey) return;
	const { keyId } = orgKey;
	const members = await tx.member.findMany({
		where: {
			id,
			organizationId,
			role: { in: MANAGERS },
			membershipKey: { isNot: null },
			orgKeyGrants: { none: { keyId } },
		},
	});
	await tx.keyRequest.createMany({
		data: members.map(({ id: memberId }) => ({
			kind: 'org_key',
			organizationId,
			memberId,
			keyId,
		})),
		skipDuplicates: true,
	});
}

/// Who has the current org key, also while the membership rests.
async function holders(tx: Tx, organizationId: string): Promise<string[]> {
	const orgKey = await tx.orgKey.findUnique({ where: { organizationId } });
	if (!orgKey) return [];
	const grants = await tx.orgKeyGrant.findMany({
		where: { organizationId, keyId: orgKey.keyId },
		select: { memberId: true },
	});
	return grants.map(({ memberId }) => memberId);
}

/// 409 `O-LK` if only this member holds the org key and others stay without it.
export async function keepHolder(
	tx: Tx,
	{ id, organizationId }: OfMember
): Promise<void> {
	const held = await holders(tx, organizationId);
	if (held.length !== 1 || held[0] !== id) return;
	const others = { organizationId, id: { not: id } };
	if (await tx.member.count({ where: others }))
		throw new ApiError(409, 'O-LK');
}

/// Takes the org key from a member, and the request for it. It is stale then: the
/// person may have kept it. Not if nobody else holds it, who could renew it.
export async function dropOrgKey(
	tx: Tx,
	{ id: memberId, organizationId }: OfMember,
	actorId: string
): Promise<void> {
	const where = { organizationId, memberId };
	await tx.keyRequest.deleteMany({ where });
	const grants = await tx.orgKeyGrant.findMany({ where });
	if (!grants.length) return;
	await tx.orgKeyGrant.deleteMany({ where });
	if ((await holders(tx, organizationId)).length)
		await tx.orgKey.update({
			where: { organizationId },
			data: { stale: true },
		});
	const data = grants.map(({ keyId }) => ({ memberId, keyId }));
	await record(tx, organizationId, actorId, 'orgkey.lose', data);
}
