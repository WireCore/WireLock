import type { Member, Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { MANAGERS } from '../wirecloud/access.js';
import {
	heldKey,
	holders,
	type Access,
	type MemberWithKeys,
} from './access.js';
import { record } from './AuditService.js';

// Who holds the org key and who waits for it, or for a grant of the org. Lock the
// organisation before whatever changes something.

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

/// Requests a grant for the org for every vault that has none, while managers see all
/// of them.
export async function askVaults(tx: Tx, organizationId: string): Promise<void> {
	const orgKey = await tx.orgKey.findUnique({ where: { organizationId } });
	if (!orgKey?.adminsSeeAll) return;
	const vaults = await tx.vault.findMany({
		where: {
			organizationId,
			name: { not: null },
			grants: { none: { granteeType: 'org' } },
		},
		select: { id: true },
	});
	const { keyId } = orgKey;
	await tx.keyRequest.createMany({
		data: vaults.map(({ id: vaultId }) => ({
			kind: 'vault_org',
			organizationId,
			vaultId,
			keyId,
		})),
		skipDuplicates: true,
	});
}

/// Who may still get the org key: managers with a membership key.
export const canReceive = {
	role: { in: MANAGERS },
	membershipKey: { isNot: null },
};

/// The requests that a member can fulfil, by id and after the id `after`: for the org
/// key if they hold it, for the org if they manage the vault. `access`: that of the
/// person.
export async function openRequests(
	tx: Tx,
	member: MemberWithKeys,
	access: Map<string, Access>,
	after?: string
) {
	const { organizationId, organization } = member;
	if (!organization.orgKey) return [];
	const manages = [...access.values()].some(
		({ right, via }) => right === 'manage' && via !== 'user'
	);
	if (!manages && !heldKey(member)) return [];
	const found = await tx.keyRequest.findMany({
		where: {
			organizationId,
			keyId: organization.orgKey.keyId,
			id: { gt: after },
		},
		orderBy: { id: 'asc' },
	});
	const waiting = await tx.member.findMany({
		where: {
			...canReceive,
			id: { in: heldKey(member) ? found.map((r) => r.memberId) : [] },
		},
		select: { id: true },
	});
	const members = new Set(waiting.map(({ id }) => id));
	return found.filter(({ kind, memberId, vaultId }) =>
		kind === 'org_key'
			? members.has(memberId)
			: kind === 'vault_org' && access.get(vaultId)?.right === 'manage'
	);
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
