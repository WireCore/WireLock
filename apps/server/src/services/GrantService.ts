import prisma from '../database.js';
import type { Prisma, Vault } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { newEpoch } from '../lib/format.js';
import { nextRevision } from '../lib/revision.js';
import { lockOrg } from '../wirecloud/access.js';
import {
	accessible,
	activeMembers,
	changeAccess,
	requireRight,
	touch,
	type Access,
	type MemberWithKeys,
	type Right,
} from './access.js';
import { record } from './AuditService.js';
import { inserted } from './ChangeService.js';
import { withProof } from './KeyProofService.js';
import {
	changeOrg,
	requireSender,
	type Caller,
	type Sent,
} from './OrgKeyService.js';
import { requireMember } from './OrgService.js';

type Tx = Prisma.TransactionClient;

/// Living ones of an organisation
const MAX_VAULTS = 200;

/// A wrap of the vault key `keyVersion`, made for the key `keyId` of the grantee.
interface SentGrant extends Sent {
	granteeId: string;
	keyId: number;
	keyVersion: number;
}
type MemberGrant = SentGrant & { right: Right };

/// A new vault of the organisation, which the caller manages; while managers see all
/// vaults, with a grant for the org. 409 `O-VER` if that is missing or not wanted: the
/// caller does not know the current org key or policy.
export const create = (
	caller: Caller,
	organizationId: string,
	vault: { id: string; name: string; grants: [MemberGrant, SentGrant?] }
) =>
	changeOrg(caller, organizationId, undefined, async (tx, member) => {
		const { id: memberId, organizationId, organization, userId } = member;
		const active = await activeMembers(tx, userId);
		if (!active.some(({ id }) => id === memberId))
			throw new ApiError(404, 'NF');
		const [own, forOrg] = vault.grants;
		const { keyId } = await requireSender(tx, member, own);
		if (own.granteeId !== memberId || own.right !== 'manage')
			throw new ApiError(400, 'V-IP');
		if (own.keyId !== keyId) throw new ApiError(409, 'M-VER');
		const { orgKey } = organization;
		const wanted = orgKey?.adminsSeeAll ? orgKey.keyId : undefined;
		if (forOrg?.keyId !== wanted) throw new ApiError(409, 'O-VER');
		if (forOrg) {
			await requireSender(tx, member, forOrg);
			if (forOrg.granteeId !== organizationId)
				throw new ApiError(400, 'V-IP');
		}
		const living = { organizationId, name: { not: null } };
		if ((await tx.vault.count({ where: living })) >= MAX_VAULTS)
			throw new ApiError(409, 'S-FL');

		const { id, name } = vault;
		const revision = nextRevision(0);
		const epoch = newEpoch();
		const data = { id, organizationId, name, revision, epoch };
		if (!(await inserted(tx.vault.createMany({ data }))))
			throw new ApiError(409, 'EX');
		await tx.vaultGrant.create({ data: rowOf(id, 'member', own) });
		if (forOrg)
			await tx.vaultGrant.create({
				data: rowOf(id, 'org', { ...forOrg, right: 'manage' }),
			});
		await record(tx, organizationId, userId, 'vault.create', {
			vaultId: id,
		});
		return { revision, epoch };
	});

const rowOf = (
	vaultId: string,
	granteeType: 'member' | 'org',
	{ granteeId, right, keyVersion, from, wrap }: MemberGrant
) => ({ vaultId, granteeType, granteeId, right, keyVersion, from, wrap });

/// Runs `work` after the proof, while the organisation of the vault is locked, with
/// the membership and the access of the caller. 404 `NF` without access.
const change = <T>(
	{ userId, sessionId }: Caller,
	vaultId: string,
	work: (
		tx: Tx,
		vault: Vault,
		caller: MemberWithKeys,
		access: Access
	) => Promise<T>
): Promise<T> =>
	withProof(userId, sessionId, async (tx) => {
		// Nobody else can lock an organisation by one of its vaults.
		const ofPerson = { members: { some: { userId } } };
		const where = { id: vaultId, organization: ofPerson };
		const organizationId = (await tx.vault.findFirst({ where }))
			?.organizationId;
		if (!organizationId) throw new ApiError(404, 'NF');
		await lockOrg(tx, organizationId);
		const access = (await accessible(tx, userId, [vaultId])).get(vaultId);
		const vault = await tx.vault.findUnique({ where });
		if (!access || !vault || vault.name === null)
			throw new ApiError(404, 'NF');
		const caller = await requireMember(tx, userId, organizationId);
		return work(tx, vault, caller, access);
	});

/// With whom a vault is shared, for everyone with access.
export const list = (userId: string, vaultId: string) =>
	prisma.$transaction(
		async (tx) => {
			const access = (await accessible(tx, userId, [vaultId])).get(
				vaultId
			);
			const where = { id: vaultId, name: { not: null } };
			const include = { grants: true };
			const vault = await tx.vault.findUnique({ where, include });
			if (!access?.grant || !vault) throw new ApiError(404, 'NF');
			const ids = vault.grants.map((grant) => grant.granteeId);
			const members = await tx.member.findMany({
				where: { id: { in: ids } },
				select: { id: true },
			});
			const known = new Set(members.map(({ id }) => id));
			return (
				vault.grants
					// An event of WireCloud can end a membership and leave its grants.
					.filter(
						(g) =>
							g.granteeType !== 'member' || known.has(g.granteeId)
					)
					.map(({ granteeType, granteeId, right }) => ({
						granteeType,
						granteeId,
						right,
					}))
			);
		},
		// One view of the database for all three
		{ isolationLevel: 'RepeatableRead' }
	);

/// Gives a member access. 409 `G-EX` if they have a grant.
export const share = (
	caller: Caller,
	vaultId: string,
	grant: MemberGrant
): Promise<void> =>
	change(caller, vaultId, async (tx, vault, member, access) => {
		requireRight(access, 'manage');
		await requireSender(tx, member, grant);
		if (vault.keyVersion !== grant.keyVersion)
			throw new ApiError(409, 'V-VER');
		const { organizationId } = member;
		const target = await tx.member.findUnique({
			where: { id: grant.granteeId, organizationId },
			include: { membershipKey: true },
		});
		if (!target) throw new ApiError(404, 'NF');
		if (target.membershipKey?.keyId !== grant.keyId)
			throw new ApiError(409, 'M-VER');
		const data = rowOf(vaultId, 'member', grant);
		if (!(await inserted(tx.vaultGrant.createMany({ data }))))
			throw new ApiError(409, 'G-EX');
		await touch(tx, [vaultId]);
		await record(tx, organizationId, caller.userId, 'grant.give', {
			...grantee(vaultId, target.id),
			right: grant.right,
		});
	});

const grantee = (vaultId: string, granteeId: string) => ({
	vaultId,
	granteeType: 'member',
	granteeId,
});
const keyOf = (vaultId: string, memberId: string) => ({
	vaultId_granteeType_granteeId: grantee(vaultId, memberId),
});

export const changeRight = (
	caller: Caller,
	vaultId: string,
	memberId: string,
	right: Right
): Promise<void> =>
	change(caller, vaultId, async (tx, _vault, member, access) => {
		requireRight(access, 'manage');
		const where = keyOf(vaultId, memberId);
		const grant = await tx.vaultGrant.findUnique({ where });
		if (!grant) throw new ApiError(404, 'NF');
		if (grant.right === right) return;
		const work = async () => {
			await tx.vaultGrant.update({ where, data: { right } });
		};
		await changeAccess(tx, memberId, work, { vaultIds: [vaultId] });
		const data = {
			...grantee(vaultId, memberId),
			from: grant.right,
			to: right,
		};
		const { organizationId } = member;
		await record(tx, organizationId, caller.userId, 'grant.change', data);
	});

/// Takes the grant of a member, or gives up the own one, which needs no right.
export const withdraw = (
	caller: Caller,
	vaultId: string,
	memberId: string
): Promise<void> =>
	change(caller, vaultId, async (tx, _vault, member, access) => {
		if (memberId !== member.id) requireRight(access, 'manage');
		const where = grantee(vaultId, memberId);
		const work = async () => {
			const { count } = await tx.vaultGrant.deleteMany({ where });
			if (!count) throw new ApiError(404, 'NF');
		};
		await changeAccess(tx, memberId, work, { vaultIds: [vaultId] });
		const { organizationId } = member;
		await record(
			tx,
			organizationId,
			caller.userId,
			'grant.withdraw',
			where
		);
	});

/// Replaces the caller's wrap by one of their own.
export const adopt = (
	caller: Caller,
	vaultId: string,
	{ keyVersion, from, wrap }: Sent & { keyVersion: number }
): Promise<void> =>
	change(caller, vaultId, async (tx, vault, member) => {
		await requireSender(tx, member, { from, wrap });
		if (vault.keyVersion !== keyVersion) throw new ApiError(409, 'V-VER');
		const { count } = await tx.vaultGrant.updateMany({
			where: grantee(vaultId, member.id),
			data: { keyVersion, from, wrap },
		});
		if (!count) throw new ApiError(404, 'NF');
		await touch(tx, [vaultId]);
	});
