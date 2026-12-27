import prisma from '../database.js';
import type { Prisma, Vault } from '../generated/prisma/client.js';
import { env } from '../lib/env.js';
import { ApiError } from '../lib/errors.js';
import { newEpoch } from '../lib/format.js';
import { nextRevision } from '../lib/revision.js';
import { lockOrg } from '../wirecloud/access.js';
import {
	accessible,
	changeAccess,
	orgWraps,
	requireRight,
	teamWraps,
	touch,
	type Access,
	type MemberWithKeys,
	type Right,
} from './access.js';
import { record } from './AuditService.js';
import { inserted } from './ChangeService.js';
import { withProof } from './KeyProofService.js';
import { askForOrg } from './KeyRequestService.js';
import {
	changeOrg,
	requireSender,
	requireWraps,
	type Caller,
	type Sent,
	type SentTo,
} from './OrgKeyService.js';
import { requireMember } from './OrgService.js';
import { requireRenewed } from './recipients.js';

type Tx = Prisma.TransactionClient;

/// Living ones of an organisation
const MAX_VAULTS = 200;

/// A wrap of the vault key `keyVersion`, made for the key `keyId` of the grantee.
interface SentGrant extends SentTo {
	keyVersion: number;
	/// Not for the org
	proof?: string;
}
type RightGrant = SentGrant & { right: Right };
/// Who has a grant that a request can change
interface Grantee {
	granteeType: 'member' | 'team';
	granteeId: string;
}

/// A new vault of the organisation, which the caller manages; while managers see all
/// vaults, with a grant for the org, or a request for it while the org key is stale. 409
/// `O-VER` as in `requireWraps`.
export const create = (
	caller: Caller,
	organizationId: string,
	vault: { id: string; name: string; grants: [RightGrant, SentGrant?] }
) =>
	changeOrg(caller, organizationId, undefined, async (tx, member) => {
		const { organizationId, userId } = member;
		const [own, forOrg] = vault.grants;
		if (own.right !== 'manage') throw new ApiError(400, 'V-IP');
		await requireWraps(tx, member, own, forOrg);
		const living = { organizationId, name: { not: null } };
		const count = await tx.vault.count({ where: living });
		if (count >= MAX_VAULTS) throw new ApiError(409, 'S-FL');
		if (count + 1 > (await planVaults(tx, organizationId)))
			throw new ApiError(409, 'O-LIM');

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
		else await askForOrg(tx, organizationId);
		await record(tx, organizationId, userId, 'vault.create', {
			vaultId: id,
		});
		return { revision, epoch };
	});

/// How many vaults the plan of the company allows. Anything but a number from 0 on is no
/// limit. Vaults that are there already stay as they are.
async function planVaults(tx: Tx, organizationId: string): Promise<number> {
	if (env.AUTH_MODE !== 'wirecloud') return Infinity;
	const ownerKey = `o:${organizationId}`;
	const plan = await tx.planLimit.findUnique({ where: { ownerKey } });
	const vaults = (plan?.limits as { vaults?: unknown } | undefined)?.vaults;
	return typeof vaults === 'number' && vaults >= 0 ? vaults : Infinity;
}

const rowOf = (
	vaultId: string,
	granteeType: 'member' | 'team' | 'org',
	{ granteeId, right, keyVersion, from, wrap, proof }: RightGrant
) => ({
	vaultId,
	granteeType,
	granteeId,
	right,
	keyVersion,
	from,
	wrap,
	proof,
});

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
			const teams = await tx.team.findMany({
				where: { id: { in: ids } },
				select: { id: true },
			});
			const known = {
				member: members,
				team: teams,
				org: [{ id: vault.organizationId }],
			};
			return (
				vault.grants
					// Only to be safe: grants go with their member or team.
					.filter((g) =>
						known[g.granteeType as keyof typeof known].some(
							({ id }) => id === g.granteeId
						)
					)
					.map(({ granteeType, granteeId, right }) => ({
						granteeType,
						granteeId,
						right,
					}))
			);
		},
		// One view of the database for all of it
		{ isolationLevel: 'RepeatableRead' }
	);

/// Gives a member or a team access. 409 `G-EX` if they have a grant.
export const share = (
	caller: Caller,
	vaultId: string,
	grant: RightGrant & Grantee
): Promise<void> =>
	change(caller, vaultId, async (tx, vault, member, access) => {
		requireRight(access, 'manage');
		await requireSender(tx, member, grant);
		if (vault.keyVersion !== grant.keyVersion)
			throw new ApiError(409, 'V-VER');
		const { organizationId } = member;
		const { granteeType, granteeId } = grant;
		const where = { id: granteeId, organizationId };
		if (granteeType === 'member') {
			const target = await tx.member.findUnique({
				where: { ...where, endsAt: null },
				include: { membershipKey: true },
			});
			if (!target) throw new ApiError(404, 'NF');
			if (target.membershipKey?.keyId !== grant.keyId)
				throw new ApiError(409, 'M-VER');
		} else {
			const include = { key: true };
			const target = await tx.team.findUnique({ where, include });
			if (!target) throw new ApiError(404, 'NF');
			if (target.key?.keyId !== grant.keyId)
				throw new ApiError(409, 'T-VER');
			requireRenewed(target.key);
		}
		const data = rowOf(vaultId, granteeType, grant);
		if (!(await inserted(tx.vaultGrant.createMany({ data }))))
			throw new ApiError(409, 'G-EX');
		await touch(tx, [vaultId]);
		await record(tx, organizationId, caller.userId, 'grant.give', {
			vaultId,
			granteeType,
			granteeId,
			right: grant.right,
		});
	});

/// The memberships that reach something by a grant for this member or team
export async function peopleOf(
	tx: Tx,
	{ granteeType, granteeId }: Grantee
): Promise<string[]> {
	if (granteeType === 'member') return [granteeId];
	const wraps = await teamWraps(tx, 'teamId', [granteeId]);
	return wraps.map(({ memberId }) => memberId);
}

export const changeRight = (
	caller: Caller,
	vaultId: string,
	grantee: Grantee,
	right: Right
): Promise<void> =>
	change(caller, vaultId, async (tx, _vault, member, access) => {
		requireRight(access, 'manage');
		const key = { vaultId, ...grantee };
		const where = { vaultId_granteeType_granteeId: key };
		const grant = await tx.vaultGrant.findUnique({ where });
		if (!grant) throw new ApiError(404, 'NF');
		if (grant.right === right) return;
		const work = async () => {
			await tx.vaultGrant.update({ where, data: { right } });
		};
		const people = await peopleOf(tx, grantee);
		await changeAccess(tx, people, work, { vaultIds: [vaultId] });
		const data = { ...key, from: grant.right, to: right };
		const { organizationId } = member;
		await record(tx, organizationId, caller.userId, 'grant.change', data);
	});

/// Takes the grant of a member or team, or gives up the own one, which needs no right.
export const withdraw = (
	caller: Caller,
	vaultId: string,
	grantee: Grantee
): Promise<void> =>
	change(caller, vaultId, async (tx, _vault, member, access) => {
		const { granteeType, granteeId } = grantee;
		if (granteeType !== 'member' || granteeId !== member.id)
			requireRight(access, 'manage');
		const where = { vaultId, ...grantee };
		const work = async () => {
			const { count } = await tx.vaultGrant.deleteMany({ where });
			if (!count) throw new ApiError(404, 'NF');
		};
		const people = await peopleOf(tx, grantee);
		await changeAccess(tx, people, work, { vaultIds: [vaultId] });
		const { organizationId } = member;
		if (granteeType === 'team')
			await markOpenedByOrg(tx, organizationId, vaultId, granteeId);
		await record(
			tx,
			organizationId,
			caller.userId,
			'grant.withdraw',
			where
		);
	});

/// After a team has lost a vault: who holds the org key could open it by the key of the
/// team, if the org has that, and can not any more without a grant for the org.
export async function markOpenedByOrg(
	tx: Tx,
	organizationId: string,
	vaultId: string,
	teamId: string
): Promise<void> {
	const wraps = await orgWraps(tx, organizationId);
	if (!wraps.some((wrap) => wrap.teamId === teamId)) return;
	const where = { vaultId, granteeType: 'org' };
	if (!(await tx.vaultGrant.count({ where })))
		await touch(tx, [vaultId], 'stale');
}

/// Notes that everything was done that somebody's exit asks for: the vault does not
/// count as exposed any more. `seen`: the time the caller knows, in ms; 409 `S-CF` if it
/// is another one by now, after another exit.
export const clearExposure = (
	caller: Caller,
	vaultId: string,
	seen: number
): Promise<void> =>
	change(caller, vaultId, async (tx, vault, { organizationId }, access) => {
		requireRight(access, 'manage');
		if (vault.exposedAt?.getTime() !== seen)
			throw new ApiError(409, 'S-CF');
		await tx.vault.update({
			where: { id: vaultId },
			data: { exposedAt: null },
		});
		await touch(tx, [vaultId]);
		const data = { vaultId };
		await record(tx, organizationId, caller.userId, 'vault.cleared', data);
	});

/// Replaces the caller's wrap by one of their own.
export const adopt = (
	caller: Caller,
	vaultId: string,
	{
		keyVersion,
		from,
		wrap,
		proof,
	}: Sent & {
		keyVersion: number;
		proof: string;
	}
): Promise<void> =>
	change(caller, vaultId, async (tx, vault, member) => {
		await requireSender(tx, member, { from, wrap });
		if (vault.keyVersion !== keyVersion) throw new ApiError(409, 'V-VER');
		const { count } = await tx.vaultGrant.updateMany({
			where: { vaultId, granteeType: 'member', granteeId: member.id },
			data: { keyVersion, from, wrap, proof },
		});
		if (!count) throw new ApiError(404, 'NF');
		await touch(tx, [vaultId]);
	});
