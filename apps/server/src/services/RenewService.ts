import type { Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { nextRevision } from '../lib/revision.js';
import { MANAGERS, shareOrgs } from '../wirecloud/access.js';
import {
	accessible,
	granteeOf,
	heldKey,
	reach,
	requireRight,
	teamWraps,
	touch,
	type MemberWithKeys,
} from './access.js';
import { record } from './AuditService.js';
import { lockVaults } from './ChangeService.js';
import { withProof } from './KeyProofService.js';
import {
	askForOrg,
	markTeams,
	openTeams,
	ORG_KINDS,
	orgWraps,
} from './KeyRequestService.js';
import {
	changeOrg,
	ownKey,
	type Caller,
	type Sent,
	type SentTo,
} from './OrgKeyService.js';
import { requireMember } from './OrgService.js';
import {
	requireRenewed,
	requireSet,
	storeVouches,
	type SentVouch,
} from './recipients.js';
import { findTeam, orgOf } from './TeamService.js';

// New keys, each in one request that is stored as a whole or not at all: with a wrap for
// everybody who has the old one, so that nobody is locked out. docs/protocol.md has the
// order in which a client renews them.

type Tx = Prisma.TransactionClient;

/// `keyId`: of the membership key it was made for
type ForMember = Sent & { memberId: string; keyId: number };
/// `keyId`: of the key of the team, which stays
type OfTeam = Sent & { teamId: string; keyId: number };
/// `keyVersion`: of the key of the vault, which stays
type OfVault = Sent & { vaultId: string; keyVersion: number };
type ForGrantee = SentTo & { granteeType: 'member' | 'team' | 'org' };

/// With the `keyId` after the current one
interface NewKey {
	keyId: number;
	publicKey: string;
}

/// Entries per statement: with the longest `k` it stays below what the database takes at
/// once, 16 MiB by default.
const BATCH = 2_500;

const teamKeyOf = (one: Pick<OfTeam, 'teamId' | 'keyId'>) => [
	one.teamId,
	one.keyId,
];
const memberKeyOf = (one: Pick<ForMember, 'memberId' | 'keyId'>) => [
	one.memberId,
	one.keyId,
];
const granteeKeyOf = (one: {
	granteeType: string;
	granteeId: string;
	keyId: number;
}) => [one.granteeType, one.granteeId, one.keyId];

/// 409 `R-VER` unless `next` comes right after the key that is there.
function requireNext(next: number, current: number): void {
	if (next !== current + 1) throw new ApiError(409, 'R-VER');
}

/// 400 `V-IP` unless all wraps name this public key as their sender.
function requireFrom(publicKey: string, sent: Sent[]): void {
	if (sent.some(({ from }) => from !== publicKey))
		throw new ApiError(400, 'V-IP');
}

/// Replaces the wraps in all living vaults of one grantee, who keeps the right to each.
/// Returns their ids.
async function rewrapGrants(
	tx: Tx,
	grantee: { granteeType: string; granteeId: string },
	sent: OfVault[]
): Promise<string[]> {
	const where = { ...grantee, vault: { name: { not: null } } };
	const grants = await tx.vaultGrant.findMany({ where });
	requireSet<Omit<OfVault, keyof Sent>>(sent, grants, (one) => [
		one.vaultId,
		one.keyVersion,
	]);
	const rights = new Map(grants.map((g) => [g.vaultId, g.right]));
	await tx.vaultGrant.deleteMany({ where });
	await tx.vaultGrant.createMany({
		data: sent.map((one) => ({
			...one,
			...grantee,
			right: rights.get(one.vaultId)!,
		})),
	});
	return grants.map(({ vaultId }) => vaultId);
}

/// Replaces the wraps of the current team keys for one grantee; `current` are those that
/// they have.
async function rewrapTeams(
	tx: Tx,
	grantee: { granteeType: string; granteeId: string },
	current: Pick<OfTeam, 'teamId' | 'keyId'>[],
	sent: OfTeam[]
): Promise<void> {
	requireSet<Omit<OfTeam, keyof Sent>>(sent, current, teamKeyOf);
	await tx.teamKeyGrant.deleteMany({ where: grantee });
	await tx.teamKeyGrant.createMany({
		data: sent.map((one) => ({ ...one, ...grantee })),
	});
}

/// A new membership key for the caller. Whatever the old one could open or still names as
/// its sender is stale afterwards: others may know the old key, and who comes later cannot
/// check an outdated sender. Their wraps stay until those keys are renewed too.
export const renewMembershipKey = (
	caller: Caller,
	organizationId: string,
	key: NewKey & {
		wrap: string;
		pinsRevision: number;
		pins: string;
		/// The own wrap of the org key
		org?: Sent & { keyId: number };
		teams: OfTeam[];
		vaults: OfVault[];
		vouches: SentVouch[];
	}
): Promise<void> =>
	changeOrg(caller, organizationId, undefined, async (tx, member) => {
		const { id: memberId, organizationId } = member;
		const { keyId, publicKey, wrap, pins, org, teams, vaults } = key;
		const old = await ownKey(tx, member);
		requireNext(keyId, member.lastKeyId);
		if (key.pinsRevision !== old.pinsRevision)
			throw new ApiError(409, 'S-CF');
		// They are sealed to the old key.
		if (await tx.keyVouch.count({ where: { recipientId: memberId } }))
			throw new ApiError(409, 'R-ORD');
		requireFrom(publicKey, [...(org ? [org] : []), ...teams, ...vaults]);

		const held = heldKey(member);
		const opened = await openTeams(tx, member);
		const reached = (await reach(tx, [member])).get(memberId)!;

		await tx.membershipKey.update({
			where: { memberId },
			data: {
				keyId,
				publicKey,
				wrap,
				pins,
				pinsRevision: nextRevision(old.pinsRevision),
				stale: false,
			},
		});
		await tx.member.update({
			where: { id: memberId },
			data: { lastKeyId: keyId },
		});
		requireSet<{ keyId: number }>(
			org ? [org] : [],
			held ? [held] : [],
			(one) => [one.keyId]
		);
		await tx.orgKeyGrant.deleteMany({ where: { memberId } });
		if (org)
			await tx.orgKeyGrant.create({
				data: { ...org, organizationId, memberId },
			});
		const grantee = { granteeType: 'member', granteeId: memberId };
		const own = await teamWraps(tx, 'memberId', [memberId]);
		await rewrapTeams(tx, grantee, own, teams);
		await rewrapGrants(tx, grantee, vaults);
		await storeVouches(tx, member, key.vouches, {
			subject: memberId,
			keyId,
			from: old.publicKey,
		});

		// The own ones are made anew: what still has the old sender is for others.
		const from = old.publicKey;
		const ofOrg = { from, organizationId };
		if (held || (await tx.orgKeyGrant.count({ where: ofOrg })))
			await tx.orgKey.update({
				where: { organizationId },
				data: { stale: true },
			});
		const teamGrants = await tx.teamKeyGrant.findMany({
			where: { from, team: { organizationId } },
		});
		await markTeams(tx, organizationId, [
			...new Set([
				...opened.keys(),
				...teamGrants.map(({ teamId }) => teamId),
			]),
		]);
		const grants = await tx.vaultGrant.findMany({
			where: { from, vault: { organizationId } },
		});
		const vaultIds = [
			...reached.keys(),
			...grants.map(({ vaultId }) => vaultId),
		];
		await touch(tx, vaultIds, 'stale');
		const data = { memberId, keyId };
		await record(tx, organizationId, caller.userId, 'member.renew', data);
	});

/// A new org key for all managers with a membership key, also those who only waited for
/// the old one, and for the team keys and vaults that the org has.
export const renewOrgKey = (
	caller: Caller,
	organizationId: string,
	key: NewKey & {
		grants: ForMember[];
		teams: OfTeam[];
		vaults: OfVault[];
		vouches: SentVouch[];
	}
): Promise<void> =>
	changeOrg(caller, organizationId, MANAGERS, async (tx, member) => {
		const { organizationId } = member;
		const { keyId, publicKey, grants, teams, vaults } = key;
		const held = heldKey(member);
		if (!held) throw new ApiError(403, 'A-NATR');
		requireNext(keyId, held.keyId);
		const own = await ownKey(tx, member);
		requireRenewed(own);
		requireFrom(own.publicKey, [...grants, ...teams, ...vaults]);

		const where = { organizationId };
		const managers = await tx.membershipKey.findMany({
			where: { member: { ...where, role: { in: MANAGERS } } },
		});
		requireSet<Omit<ForMember, keyof Sent>>(grants, managers, memberKeyOf);
		const data = { keyId, publicKey, stale: false };
		await tx.orgKey.update({ where, data });
		await tx.orgKeyGrant.deleteMany({ where });
		await tx.orgKeyGrant.createMany({
			data: grants.map((one) => ({ ...one, ...where, keyId })),
		});
		const grantee = { granteeType: 'org', granteeId: organizationId };
		const wraps = await orgWraps(tx, organizationId);
		await rewrapTeams(tx, grantee, wraps, teams);
		await touch(tx, await rewrapGrants(tx, grantee, vaults));
		await storeVouches(tx, member, key.vouches, {
			subject: 'org',
			keyId,
			from: own.publicKey,
		});
		await tx.keyRequest.deleteMany({
			where: { ...where, kind: { in: ORG_KINDS } },
		});
		await askForOrg(tx, organizationId);
		const { userId } = caller;
		await record(tx, organizationId, userId, 'orgkey.renew', { keyId });
	});

/// A new key for all in the team with a membership key and, while managers see all
/// vaults, for the org, with the vaults of the team. By a manager who can open the old
/// one.
export async function renewTeamKey(
	caller: Caller,
	teamId: string,
	key: NewKey & { grants: ForGrantee[]; vaults: OfVault[] }
): Promise<void> {
	const { userId } = caller;
	const organizationId = await orgOf(userId, teamId);
	await changeOrg(caller, organizationId, MANAGERS, async (tx, member) => {
		await findTeam(tx, member, teamId);
		const { organizationId } = member;
		const { keyId, publicKey, grants, vaults } = key;
		const held = (await openTeams(tx, member)).get(teamId);
		if (!held) throw new ApiError(403, 'A-NATR');
		requireNext(keyId, held.keyId);
		const own = await ownKey(tx, member);
		const { orgKey } = member.organization;
		const forOrg = orgKey?.adminsSeeAll ? orgKey : null;
		requireRenewed(own, forOrg);
		requireFrom(own.publicKey, [...grants, ...vaults]);

		const members = await tx.membershipKey.findMany({
			where: {
				member: {
					organizationId,
					user: { teamMembers: { some: { teamId } } },
				},
			},
		});
		const recipients = members.map(({ memberId, keyId }) => ({
			granteeType: 'member',
			granteeId: memberId,
			keyId,
		}));
		if (forOrg)
			recipients.push({
				granteeType: 'org',
				granteeId: organizationId,
				keyId: forOrg.keyId,
			});
		requireSet(grants, recipients, granteeKeyOf);
		const where = { teamId };
		const data = { keyId, publicKey, stale: false };
		await tx.teamKey.update({ where, data });
		await tx.teamKeyGrant.deleteMany({ where });
		await tx.teamKeyGrant.createMany({
			data: grants.map((one) => ({ ...one, teamId, keyId })),
		});
		// Everybody who waited has it now.
		await tx.keyRequest.deleteMany({ where: { organizationId, teamId } });
		const grantee = { granteeType: 'team', granteeId: teamId };
		await touch(tx, await rewrapGrants(tx, grantee, vaults));
		const event = { teamId, keyId };
		await record(tx, organizationId, userId, 'teamkey.renew', event);
	});
}

/// A new key for a vault of an organisation: with a wrap for everybody who has a grant
/// and the item keys of all entries that are not deleted for good, sealed anew. Only
/// shares the lock of the organisation, so that others go on writing into other vaults.
export const renewVault = (
	{ userId, sessionId }: Caller,
	vaultId: string,
	sent: {
		epoch: string;
		seq: number;
		/// The one after the current version
		version: number;
		name: string;
		grants: ForGrantee[];
		items: { id: string; k: string }[];
	}
): Promise<void> =>
	withProof(userId, sessionId, async (tx) => {
		const where = { id: vaultId };
		const ofPerson = { members: { some: { userId } } };
		const organizationId = (
			await tx.vault.findFirst({
				where: { ...where, organization: ofPerson },
			})
		)?.organizationId;
		if (!organizationId) throw new ApiError(404, 'NF');
		await shareOrgs(tx, [organizationId]);
		const access = (await accessible(tx, userId, [vaultId])).get(vaultId);
		if (!access) throw new ApiError(404, 'NF');
		const [vault] = await lockVaults(tx, [vaultId]);
		if (!vault || vault.name === null) throw new ApiError(404, 'NF');
		requireRight(access, 'manage');
		const { version, name, grants, items } = sent;
		if (sent.epoch !== vault.epoch) throw new ApiError(409, 'S-EP');
		if (sent.seq !== vault.seq) throw new ApiError(409, 'S-CF');
		requireNext(version, vault.keyVersion);

		const member = await requireMember(tx, userId, organizationId);
		const own = await ownKey(tx, member);
		const current = await recipientsOf(tx, vaultId, member.organization);
		requireRenewed(
			own,
			...current.filter((one) => one.granteeType !== 'member')
		);
		requireFrom(own.publicKey, grants);
		requireSet<(typeof current)[number] | ForGrantee>(
			grants,
			current,
			granteeKeyOf
		);
		const living = await tx.item.findMany({
			where: { vaultId, purgedAt: null },
			select: { id: true },
		});
		requireSet<{ id: string }>(items, living, ({ id }) => [id]);

		const rights = new Map(
			current.map((one) => [
				granteeOf(one.granteeType, one.granteeId),
				one.right,
			])
		);
		await tx.vaultGrant.deleteMany({ where: { vaultId } });
		await tx.vaultGrant.createMany({
			data: grants.map(({ granteeType, granteeId, from, wrap }) => ({
				vaultId,
				granteeType,
				granteeId,
				right: rights.get(granteeOf(granteeType, granteeId))!,
				from,
				wrap,
				keyVersion: version,
			})),
		});
		for (let start = 0; start < items.length; start += BATCH) {
			const batch = JSON.stringify(items.slice(start, start + BATCH));
			await tx.$executeRaw`
				UPDATE JSON_TABLE(${batch}, '$[*]' COLUMNS (
					number FOR ORDINALITY,
					id CHAR(22) CHARACTER SET ascii COLLATE ascii_bin
						PATH '$.id',
					k TEXT PATH '$.k'
				)) AS sent STRAIGHT_JOIN Item ON Item.id = sent.id
				SET Item.k = sent.k, Item.kv = ${version},
					Item.seq = ${vault.seq + start} + sent.number`;
		}
		// `keyStale`: whoever marks it locks the organisation, so before this, which
		// raised `seq`, or after it.
		await tx.vault.update({
			where,
			data: {
				name,
				keyVersion: version,
				keyStale: false,
				revision: nextRevision(vault.revision),
				seq: vault.seq + items.length + 1,
			},
		});
		const data = { vaultId, version };
		await record(tx, organizationId, userId, 'vault.renew', data);
	});

/// Who has a grant for a vault, with their right and current key. Without those that an
/// event of WireCloud has left behind, whose member, team or key is gone.
async function recipientsOf(
	tx: Tx,
	vaultId: string,
	{ id: organizationId, orgKey }: MemberWithKeys['organization']
) {
	const grants = await tx.vaultGrant.findMany({ where: { vaultId } });
	const ids = grants.map(({ granteeId }) => granteeId);
	const members = await tx.membershipKey.findMany({
		where: { memberId: { in: ids }, member: { organizationId } },
	});
	const teams = await tx.teamKey.findMany({
		where: { teamId: { in: ids }, team: { organizationId } },
	});
	return grants.flatMap(({ granteeType, granteeId, right }) => {
		const key =
			granteeType === 'member'
				? members.find(({ memberId }) => memberId === granteeId)
				: granteeType === 'team'
					? teams.find(({ teamId }) => teamId === granteeId)
					: orgKey;
		if (!key) return [];
		const { keyId, stale } = key;
		return [{ granteeType, granteeId, right, keyId, stale }];
	});
}
