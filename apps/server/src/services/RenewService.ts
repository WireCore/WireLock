import prisma from '../database.js';
import type { Member, Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { nextRevision } from '../lib/revision.js';
import { MANAGERS, shareOrgs } from '../wirecloud/access.js';
import {
	accessible,
	changeAccess,
	granteeOf,
	heldKey,
	orgWraps,
	reach,
	requireRight,
	teamWraps,
	touch,
	unmanagedOf,
	vaultsOfTeams,
	type MemberWithKeys,
} from './access.js';
import { record } from './AuditService.js';
import { lockVaults } from './ChangeService.js';
import { withProof } from './KeyProofService.js';
import {
	askForOrg,
	askOrgKey,
	askTeamKeys,
	dropOrgKey,
	dropTeamKeys,
	markOrgKey,
	markSentBy,
	markTeams,
	openTeams,
	ORG_KINDS,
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
	othersOf,
	requireNew,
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
/// `wrap` null: the old one did not open.
type Rewrapped = Omit<Sent, 'wrap'> & { wrap: string | null };
/// `keyId`: of the key of the team, which stays
type OfTeam = Rewrapped & { teamId: string; keyId: number };
/// `keyVersion`: of the key of the vault, which stays
/// `proof`: only with the own grants of a member
type OfVault = Rewrapped & {
	vaultId: string;
	keyVersion: number;
	proof?: string;
};
/// The recovery wrap of a member. `wrap` null: the old one did not open.
interface Recovery {
	memberId: string;
	keyId: number;
	wrap: string | null;
}
type ForGrantee = SentTo & {
	granteeType: 'member' | 'team' | 'org';
	/// Not for the org
	proof?: string;
};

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
const vaultKeyOf = (one: Pick<OfVault, 'vaultId' | 'keyVersion'>) => [
	one.vaultId,
	one.keyVersion,
];
const memberKeyOf = (one: { memberId: string; keyId: number }) => [
	one.memberId,
	one.keyId,
];
const granteeKeyOf = (one: {
	granteeType: string;
	granteeId: string;
	keyId: number;
}) => [one.granteeType, one.granteeId, one.keyId];

/// 409 `R-VER` unless `sent` is the number that comes next.
function requireNext(sent: number, next: number): void {
	if (sent !== next) throw new ApiError(409, 'R-VER');
}

/// 400 `V-IP` unless all wraps name this public key as their sender.
function requireFrom(publicKey: string, sent: Pick<Sent, 'from'>[]): void {
	if (sent.some(({ from }) => from !== publicKey))
		throw new ApiError(400, 'V-IP');
}

interface Grantee {
	granteeType: 'member' | 'team' | 'org';
	granteeId: string;
}

/// The wraps in all living vaults of one grantee, except in closed ones, with the lineage
/// of the vault key, for a team also with the proofs
async function grantsOf(tx: Tx, grantee: Grantee) {
	const grants = await tx.vaultGrant.findMany({
		where: {
			...grantee,
			wrap: { not: '' },
			vault: { name: { not: null } },
		},
		include: { vault: { select: { lineage: true } } },
	});
	return grants.map((grant) => {
		const { vaultId, keyVersion, right, from, wrap, proof, vault } = grant;
		return {
			...{ vaultId, keyVersion, right, from, wrap },
			lineage: vault.lineage ?? undefined,
			proof: grantee.granteeType === 'team' && proof ? proof : undefined,
		};
	});
}

/// Replaces these wraps of one grantee, who keeps the right to each vault, and a team also
/// the proof: it is not about the key of the team. A grant whose wrap did not open goes if
/// somebody else can manage the vault and give a new one. Else it stays without a wrap: the
/// vault is closed, but whoever has the grant still sees it and can delete it.
async function rewrapGrants(
	tx: Tx,
	{ organizationId, userId }: MemberWithKeys,
	grantee: Grantee,
	current: Awaited<ReturnType<typeof grantsOf>>,
	sent: OfVault[]
): Promise<void> {
	requireSet<Omit<OfVault, keyof Sent>>(sent, current, vaultKeyOf);
	const old = new Map(current.map((g) => [g.vaultId, g]));
	const vaultId = { in: [...old.keys()] };
	await tx.vaultGrant.deleteMany({ where: { ...grantee, vaultId } });
	await tx.vaultGrant.createMany({
		data: sent.map((one) => ({
			proof: old.get(one.vaultId)!.proof,
			...one,
			wrap: one.wrap ?? '',
			...grantee,
			right: old.get(one.vaultId)!.right,
		})),
	});
	const unopened = sent
		.filter(({ wrap }) => wrap === null)
		.map((one) => one.vaultId);
	if (!unopened.length) return;
	const closed = await unmanagedOf(tx, unopened);
	const gone = { in: unopened.filter((id) => !closed.includes(id)) };
	await tx.vaultGrant.deleteMany({ where: { ...grantee, vaultId: gone } });
	const data = unopened.map((vaultId) => ({ vaultId, ...grantee }));
	await record(tx, organizationId, userId, 'grant.unopened', data);
}

/// Replaces the wraps of the current team keys for one grantee; `current` are those that
/// they have. One that did not open goes, and the key is stale then: perhaps nobody else
/// has it.
async function rewrapTeams(
	tx: Tx,
	{ organizationId, userId }: MemberWithKeys,
	grantee: Grantee,
	current: Pick<OfTeam, 'teamId' | 'keyId'>[],
	sent: OfTeam[]
): Promise<void> {
	requireSet<Omit<OfTeam, keyof Sent>>(sent, current, teamKeyOf);
	await tx.teamKeyGrant.deleteMany({ where: grantee });
	await tx.teamKeyGrant.createMany({
		data: sent.flatMap(({ wrap, ...one }) =>
			wrap === null ? [] : [{ ...one, ...grantee, wrap }]
		),
	});
	const data = sent
		.filter(({ wrap }) => wrap === null)
		.map(({ teamId }) => ({ teamId, ...grantee }));
	await markTeams(
		tx,
		data.map(({ teamId }) => teamId)
	);
	await record(tx, organizationId, userId, 'teamkey.unopened', data);
}

/// Runs `work` after the proof, while nobody changes something of the organisation, with
/// the membership of the caller. For what a renewal would take now.
const look = <T>(
	{ userId, sessionId }: Caller,
	organizationId: string,
	roles: string[] | undefined,
	work: (tx: Tx, member: MemberWithKeys) => Promise<T>
): Promise<T> =>
	withProof(userId, sessionId, async (tx) => {
		await shareOrgs(tx, [organizationId]);
		return work(tx, await requireMember(tx, userId, organizationId, roles));
	});

/// Those whose membership is about to end. They get no new key, but wait for it in case
/// the membership goes on.
const endingIn = (tx: Tx, organizationId: string) =>
	tx.member.findMany({ where: { organizationId, endsAt: { not: null } } });

/// Before a key gets a successor that they do not get: they lose it like somebody who
/// goes, so that all they could open with it is marked.
async function dropEnding(
	tx: Tx,
	organizationId: string,
	drop: (member: Member) => Promise<unknown>
): Promise<void> {
	const ending = await endingIn(tx, organizationId);
	const work = async () => {
		for (const member of ending) await drop(member);
	};
	const ids = ending.map(({ id }) => id);
	if (ids.length) await changeAccess(tx, ids, work, { refuse: false });
}

// What each renewal takes, or why it takes nothing now. The same functions answer who asks
// for it and check what is sent. The wraps are the old ones, which the caller has to open.

/// `keyId`: of the new key. The wraps are the own ones, the vouches are for all others.
async function membershipSet(tx: Tx, member: MemberWithKeys) {
	const { id, lastKeyId } = member;
	await ownKey(tx, member);
	// They are sealed to the old key.
	if (await tx.keyVouch.count({ where: { recipientId: id } }))
		throw new ApiError(409, 'R-ORD');
	const held = heldKey(member);
	const teams = await teamWraps(tx, 'memberId', [id]);
	return {
		keyId: lastKeyId + 1,
		org: held && {
			keyId: held.keyId,
			publicKey: held.publicKey,
			from: held.own.from,
			wrap: held.own.wrap,
		},
		teams: teams.map(oldWrap),
		vaults: await grantsOf(tx, { granteeType: 'member', granteeId: id }),
		vouches: await othersOf(tx, member),
	};
}

const oldWrap = ({
	teamId,
	keyId,
	publicKey,
	from,
	wrap,
}: Sent & { teamId: string; keyId: number; publicKey: string }) => ({
	teamId,
	keyId,
	publicKey,
	from,
	wrap,
});

/// 403 `A-NATR` unless the caller holds the current key, 409 `R-NS` while it is not stale:
/// the recovery wraps of everybody come along, which nobody gets just like that.
async function orgSet(tx: Tx, member: MemberWithKeys) {
	const { organizationId } = member;
	const held = heldKey(member);
	if (!held) throw new ApiError(403, 'A-NATR');
	const own = await ownKey(tx, member);
	if (!held.stale) throw new ApiError(409, 'R-NS');
	requireRenewed(own);
	const wraps = await orgWraps(tx, organizationId);
	const recoveries = await tx.membershipKey.findMany({
		where: { member: { organizationId }, recoveryWrap: { not: null } },
		select: {
			memberId: true,
			keyId: true,
			publicKey: true,
			recoveryWrap: true,
		},
	});
	return {
		keyId: held.keyId + 1,
		grants: await tx.membershipKey.findMany({
			where: {
				member: {
					organizationId,
					endsAt: null,
					OR: [
						{ role: { in: MANAGERS } },
						// Not one that nobody has given the key yet
						{
							service: true,
							orgKeyGrants: { some: { keyId: held.keyId } },
						},
					],
				},
			},
			select: { memberId: true, keyId: true, publicKey: true },
		}),
		teams: wraps.map((one) =>
			oldWrap({ ...one, publicKey: one.team.key!.publicKey })
		),
		vaults: await grantsOf(tx, {
			granteeType: 'org',
			granteeId: organizationId,
		}),
		vouches: await othersOf(tx, member),
		// Of all members, so that who has lost everything can still be helped
		recoveries: recoveries.map(({ recoveryWrap, ...one }) => ({
			...one,
			wrap: recoveryWrap!,
		})),
	};
}

/// 403 `A-NATR` unless the caller can open the current key.
async function teamSet(tx: Tx, member: MemberWithKeys, teamId: string) {
	await findTeam(tx, member, teamId);
	const { organizationId, organization } = member;
	const held = (await openTeams(tx, member)).get(teamId);
	if (!held) throw new ApiError(403, 'A-NATR');
	const { orgKey } = organization;
	const forOrg = orgKey?.adminsSeeAll ? orgKey : null;
	requireRenewed(await ownKey(tx, member), forOrg);
	const members = await tx.membershipKey.findMany({
		where: {
			member: {
				organizationId,
				endsAt: null,
				user: { teamMembers: { some: { teamId } } },
			},
		},
	});
	const grants = members.map(({ memberId, keyId, publicKey }) => ({
		granteeType: 'member',
		granteeId: memberId,
		keyId,
		publicKey,
	}));
	if (forOrg) {
		const { keyId, publicKey } = forOrg;
		const granteeId = organizationId;
		grants.push({ granteeType: 'org', granteeId, keyId, publicKey });
	}
	return {
		keyId: held.keyId + 1,
		grants,
		vaults: await grantsOf(tx, { granteeType: 'team', granteeId: teamId }),
	};
}

/// Who has a grant for the vault, with their right and current key. To be safe without
/// those whose member, team or key is gone.
async function vaultSet(tx: Tx, member: MemberWithKeys, vaultId: string) {
	const { organizationId, organization } = member;
	const own = await ownKey(tx, member);
	const vault = await tx.vault.findUniqueOrThrow({
		where: { id: vaultId },
		include: { grants: true },
	});
	const ids = vault.grants.map(({ granteeId }) => granteeId);
	const members = await tx.membershipKey.findMany({
		where: {
			memberId: { in: ids },
			member: { organizationId, endsAt: null },
		},
	});
	const teams = await tx.teamKey.findMany({
		where: { teamId: { in: ids }, team: { organizationId } },
	});
	const found = vault.grants.flatMap((grant) => {
		const { granteeType, granteeId, right } = grant;
		const key =
			granteeType === 'member'
				? members.find(({ memberId }) => memberId === granteeId)
				: granteeType === 'team'
					? teams.find(({ teamId }) => teamId === granteeId)
					: // Only that of a closed vault is left while it gets no others.
						organization.orgKey?.adminsSeeAll
						? organization.orgKey
						: undefined;
		const proof = grant.proof ?? undefined;
		return key ? [{ granteeType, granteeId, right, proof, key }] : [];
	});
	// Not by those of other people: one of them may be offline.
	const others = found.filter((one) => one.granteeType !== 'member');
	requireRenewed(own, ...others.map(({ key }) => key));
	return {
		version: vault.keyVersion + 1,
		grants: found.map(({ key: { keyId, publicKey }, ...grantee }) => ({
			...grantee,
			keyId,
			publicKey,
		})),
	};
}

export const forMembershipKey = (caller: Caller, organizationId: string) =>
	look(caller, organizationId, undefined, membershipSet);

export const forOrgKey = (caller: Caller, organizationId: string) =>
	look(caller, organizationId, MANAGERS, orgSet);

export const forTeamKey = async (caller: Caller, teamId: string) =>
	look(caller, await orgOf(caller.userId, teamId), MANAGERS, (tx, member) =>
		teamSet(tx, member, teamId)
	);

export const forVault = async (caller: Caller, vaultId: string) => {
	const { userId } = caller;
	const organizationId = await requireManager(prisma, userId, vaultId);
	return look(caller, organizationId, undefined, async (tx, member) => {
		await requireManager(tx, userId, vaultId);
		return vaultSet(tx, member, vaultId);
	});
};

/// The organisation of a living vault that the person manages; else 404 `NF`, or 403
/// `A-NATR` with a weaker right. It only counts under the lock of the organisation, but
/// tells before that whether to read a large body.
export async function requireManager(
	tx: Tx,
	userId: string,
	vaultId: string
): Promise<string> {
	const vault = await tx.vault.findFirst({
		where: {
			id: vaultId,
			name: { not: null },
			organization: { members: { some: { userId } } },
		},
	});
	const access = await accessible(tx, userId, [vaultId]);
	const own = access.get(vaultId);
	if (!vault?.organizationId || !own) throw new ApiError(404, 'NF');
	requireRight(own, 'manage');
	return vault.organizationId;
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
		org?: Rewrapped & { keyId: number };
		teams: OfTeam[];
		vaults: OfVault[];
		vouches: SentVouch[];
	}
): Promise<void> =>
	changeOrg(caller, organizationId, undefined, async (tx, member) => {
		const { id: memberId, organizationId } = member;
		const { keyId, publicKey, wrap, pins, org, teams, vaults } = key;
		const set = await membershipSet(tx, member);
		const old = await ownKey(tx, member);
		requireNext(keyId, set.keyId);
		if (key.pinsRevision !== old.pinsRevision)
			throw new ApiError(409, 'S-CF');
		requireNew(publicKey, old);
		requireFrom(publicKey, [...(org ? [org] : []), ...teams, ...vaults]);

		const opened = [...(await openTeams(tx, member)).keys()];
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
				releasedBy: null,
				// Those were for the old one.
				recoveryWrap: null,
				recoveryOrgKeyId: null,
				escrowed: false,
			},
		});
		await tx.recoveryRequest.deleteMany({ where: { memberId } });
		await tx.member.update({
			where: { id: memberId },
			data: { lastKeyId: keyId },
		});
		requireSet<{ keyId: number }>(
			org ? [org] : [],
			set.org ? [set.org] : [],
			(one) => [one.keyId]
		);
		await tx.orgKeyGrant.deleteMany({ where: { memberId } });
		if (org?.wrap)
			await tx.orgKeyGrant.create({
				data: { ...org, wrap: org.wrap, organizationId, memberId },
			});
		const grantee = { granteeType: 'member', granteeId: memberId } as const;
		await rewrapTeams(tx, member, grantee, set.teams, teams);
		await rewrapGrants(tx, member, grantee, set.vaults, vaults);
		// For those that did not open
		await askOrgKey(tx, organizationId, memberId);
		await askTeamKeys(tx, organizationId, { memberId });
		if (org?.wrap === null)
			await record(tx, organizationId, caller.userId, 'orgkey.lose', {
				memberId,
				keyId: org.keyId,
			});
		await storeVouches(tx, member, key.vouches, {
			subject: memberId,
			keyId,
			from: old.publicKey,
		});

		if (set.org) await markOrgKey(tx, organizationId);
		await markTeams(tx, opened);
		const vaultIds = new Set([
			...reached.keys(),
			// Also without a grant for the org
			...(await vaultsOfTeams(tx, opened)),
		]);
		await touch(tx, [...vaultIds], 'stale');
		await markSentBy(tx, organizationId, old.publicKey);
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
		recoveries: Recovery[];
	}
): Promise<void> =>
	changeOrg(caller, organizationId, MANAGERS, async (tx, member) => {
		const { organizationId } = member;
		const { keyId, publicKey, grants, teams, vaults, recoveries } = key;
		const set = await orgSet(tx, member);
		requireNext(keyId, set.keyId);
		const { publicKey: old } = member.organization.orgKey!;
		requireNew(publicKey, { publicKey: old });
		const { publicKey: from } = await ownKey(tx, member);
		requireFrom(from, [...grants, ...teams, ...vaults]);
		requireSet<Omit<ForMember, keyof Sent>>(
			grants,
			set.grants,
			memberKeyOf
		);

		await dropEnding(tx, organizationId, (one) =>
			dropOrgKey(tx, one, null)
		);
		const where = { organizationId };
		const data = { keyId, publicKey, stale: false };
		await tx.orgKey.update({ where, data });
		await tx.orgKeyGrant.deleteMany({ where });
		await tx.orgKeyGrant.createMany({
			data: grants.map((one) => ({ ...one, ...where, keyId })),
		});
		const grantee = {
			granteeType: 'org',
			granteeId: organizationId,
		} as const;
		await rewrapTeams(tx, member, grantee, set.teams, teams);
		await rewrapGrants(tx, member, grantee, set.vaults, vaults);
		await touch(
			tx,
			set.vaults.map(({ vaultId }) => vaultId)
		);
		await storeVouches(tx, member, key.vouches, {
			subject: 'org',
			keyId,
			// Not the member who renews it: a server could invent one.
			from: old,
		});
		requireSet<Omit<Recovery, 'wrap'>>(
			recoveries,
			set.recoveries,
			memberKeyOf
		);
		for (const { memberId, wrap } of recoveries) {
			await tx.membershipKey.update({
				where: { memberId },
				data: {
					recoveryWrap: wrap,
					recoveryOrgKeyId: wrap === null ? null : keyId,
				},
			});
			// Nobody could approve it.
			if (wrap === null)
				await tx.recoveryRequest.deleteMany({ where: { memberId } });
		}
		await tx.keyRequest.deleteMany({
			where: { ...where, kind: { in: ORG_KINDS } },
		});
		// It names the old key, and who has no membership key yet gets no vouch.
		await tx.provisioner.deleteMany({
			where: { ...where, expiresAt: { not: null } },
		});
		await askOrgKey(tx, organizationId);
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
		const { organizationId } = member;
		const { keyId, publicKey, grants, vaults } = key;
		const set = await teamSet(tx, member, teamId);
		const old = await tx.teamKey.findUnique({ where: { teamId } });
		requireNext(keyId, set.keyId);
		requireNew(publicKey, old);
		const { publicKey: from } = await ownKey(tx, member);
		requireFrom(from, [...grants, ...vaults]);
		requireSet(grants, set.grants, granteeKeyOf);

		await dropEnding(tx, organizationId, (one) =>
			dropTeamKeys(tx, one, null, teamId)
		);
		const where = { teamId };
		const data = { keyId, publicKey, stale: false };
		await tx.teamKey.update({ where, data });
		await tx.teamKeyGrant.deleteMany({ where });
		await tx.teamKeyGrant.createMany({
			data: grants.map((one) => ({ ...one, teamId, keyId })),
		});
		// Everybody who waited has it now, except for `endingIn`.
		await tx.keyRequest.deleteMany({ where: { organizationId, teamId } });
		await askTeamKeys(tx, organizationId, { teamId });
		const grantee = { granteeType: 'team', granteeId: teamId } as const;
		await rewrapGrants(tx, member, grantee, set.vaults, vaults);
		await touch(
			tx,
			set.vaults.map(({ vaultId }) => vaultId)
		);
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
		lineage: string;
		grants: ForGrantee[];
		items: { id: string; k: string }[];
	}
): Promise<void> =>
	withProof(userId, sessionId, async (tx) => {
		const where = { id: vaultId };
		const organizationId = await requireManager(tx, userId, vaultId);
		await shareOrgs(tx, [organizationId]);
		await requireManager(tx, userId, vaultId);
		const [vault] = await lockVaults(tx, [vaultId]);
		// Deleted while this waited
		if (!vault || vault.name === null) throw new ApiError(404, 'NF');
		const { version, name, lineage, grants, items } = sent;
		if (sent.epoch !== vault.epoch) throw new ApiError(409, 'S-EP');
		if (sent.seq !== vault.seq) throw new ApiError(409, 'S-CF');
		requireNext(version, vault.keyVersion + 1);

		const member = await requireMember(tx, userId, organizationId);
		const { grants: current } = await vaultSet(tx, member, vaultId);
		requireFrom((await ownKey(tx, member)).publicKey, grants);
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
		// Those whose membership is about to end keep theirs, which opens nothing now.
		const ending = await tx.vaultGrant.findMany({
			where: {
				vaultId,
				granteeType: 'member',
				granteeId: {
					in: (await endingIn(tx, organizationId)).map((m) => m.id),
				},
			},
		});
		const kept = ending.map(({ granteeId }) => granteeId);
		const hasOrg = grants.some(({ granteeType }) => granteeType === 'org');
		await tx.vaultGrant.deleteMany({
			where: {
				vaultId,
				NOT: [
					{ granteeType: 'member', granteeId: { in: kept } },
					// That of a closed vault: perhaps nobody else manages it.
					...(hasOrg ? [] : [{ granteeType: 'org', wrap: '' }]),
				],
			},
		});
		await tx.vaultGrant.updateMany({
			where: { vaultId, granteeType: 'org', wrap: '' },
			data: { keyVersion: version },
		});
		await tx.vaultGrant.createMany({
			data: grants.map(({ granteeType, granteeId, ...sent }) => ({
				vaultId,
				granteeType,
				granteeId,
				right: rights.get(granteeOf(granteeType, granteeId))!,
				from: sent.from,
				wrap: sent.wrap,
				proof: sent.proof,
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
				lineage,
				keyVersion: version,
				keyStale: false,
				...(ending.some((g) => g.keyVersion === vault.keyVersion) && {
					exposedAt: new Date(),
				}),
				revision: nextRevision(vault.revision),
				seq: vault.seq + items.length + 1,
			},
		});
		// It stays open for a closed vault, which this opens again.
		if (hasOrg)
			await tx.keyRequest.deleteMany({
				where: {
					organizationId,
					kind: 'vault_org',
					memberId: '',
					vaultId,
				},
			});
		const data = { vaultId, version };
		await record(tx, organizationId, userId, 'vault.renew', data);
	});
