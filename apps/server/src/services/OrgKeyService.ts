import type {
	KeyRequest,
	Member,
	MembershipKey,
	OrgKey,
	Prisma,
} from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { nextRevision } from '../lib/revision.js';
import { lockOrg, MANAGERS } from '../wirecloud/access.js';
import {
	accessible,
	changeAccess,
	heldKey,
	keepManager,
	mayHold,
	holders,
	memberIdsOf,
	requireRight,
	touch,
	vaultsOfTeams,
	type MemberWithKeys,
} from './access.js';
import { record } from './AuditService.js';
import { withProof } from './KeyProofService.js';
import { dropMembershipKey, dropSealed } from './KeyService.js';
import {
	askForOrg,
	askOrgKey,
	askTeamKeys,
	canJoin,
	canReceive,
	dropOrgKey,
	keepTeamHolder,
	markTeams,
	openRequests,
	ORG_KINDS,
	openTeams,
} from './KeyRequestService.js';
import { requireMember } from './OrgService.js';
import { withdrawAll } from './RecoveryService.js';
import { requireNew, requireRenewed } from './recipients.js';
import { end, lockProvisioner } from './ServiceAccountService.js';

type Tx = Prisma.TransactionClient;

/// Who sends a request, with the session that has to have a proof.
export interface Caller {
	userId: string;
	sessionId: string;
}
/// A wrap and the public key of who made it.
export interface Sent {
	from: string;
	wrap: string;
}

/// `keyId`: the key of the grantee it was made for.
export interface SentTo extends Sent {
	granteeId: string;
	keyId: number;
}

/// How many requests one answer has.
const MAX_REQUESTS = 50;

/// Runs `work` after the proof, while the organisation is locked, with the
/// membership of the caller (see `requireMember`). `before`: locks what comes before it.
export const changeOrg = <T>(
	{ userId, sessionId }: Caller,
	organizationId: string,
	roles: string[] | undefined,
	work: (tx: Tx, member: MemberWithKeys) => Promise<T>,
	before?: (tx: Tx, organizationId: string) => Promise<void>
): Promise<T> =>
	withProof(userId, sessionId, async (tx) => {
		await before?.(tx, organizationId);
		await lockOrg(tx, organizationId);
		return work(tx, await requireMember(tx, userId, organizationId, roles));
	});

async function findKey(tx: Tx, { id }: Member): Promise<MembershipKey> {
	const where = { memberId: id };
	const key = await tx.membershipKey.findUnique({ where });
	if (!key) throw new ApiError(409, 'M-NF');
	return key;
}

/// Of the active user key. Only for the caller, whose keys are locked.
async function activeKeyId(tx: Tx, { userId }: Member): Promise<number> {
	const where = { userId };
	return (await tx.userKeys.findUniqueOrThrow({ where })).keyId;
}

/// The membership key of the caller; 409 `M-NF` without one, `M-SL` if it is still sealed
/// to a user key from before a recovery: then the caller can neither open nor use it.
export async function ownKey(tx: Tx, member: Member): Promise<MembershipKey> {
	const key = await findKey(tx, member);
	if (key.userKeyId !== (await activeKeyId(tx, member)))
		throw new ApiError(409, 'M-SL');
	return key;
}

/// The membership key of the caller; 400 `V-IP` unless the wrap names it as its
/// sender.
export async function requireSender(
	tx: Tx,
	member: Member,
	{ from }: Sent
): Promise<MembershipKey> {
	const key = await ownKey(tx, member);
	if (key.publicKey !== from) throw new ApiError(400, 'V-IP');
	return key;
}

/// Checks the wraps of a new key that the caller sends along: `own`, if there has to be
/// one, for their membership key, `forOrg` only while managers see all vaults and the org
/// key is not stale, for the org key. 409 `O-VER` if that is not wanted: the caller does
/// not know the current org key or policy. It can be missing, as a device seals nothing to
/// an org key which its user has not compared. Then call `askForOrg` afterwards.
export async function requireWraps(
	tx: Tx,
	member: MemberWithKeys,
	own: SentTo | undefined,
	forOrg: SentTo | undefined
): Promise<void> {
	const { id: memberId, organizationId, organization } = member;
	const { keyId } = await ownKey(tx, member);
	for (const wrap of [own, forOrg])
		if (wrap) await requireSender(tx, member, wrap);
	if (own && own.granteeId !== memberId) throw new ApiError(400, 'V-IP');
	if (own && own.keyId !== keyId) throw new ApiError(409, 'M-VER');
	const { orgKey } = organization;
	const wanted =
		orgKey?.adminsSeeAll && !orgKey.stale ? orgKey.keyId : undefined;
	if (forOrg && forOrg.keyId !== wanted) throw new ApiError(409, 'O-VER');
	if (forOrg && forOrg.granteeId !== organizationId)
		throw new ApiError(400, 'V-IP');
}

export const createMembershipKey = (
	caller: Caller,
	organizationId: string,
	key: { keyId: number; publicKey: string; wrap: string }
): Promise<void> =>
	changeOrg(caller, organizationId, undefined, async (tx, member) => {
		const { id: memberId, organizationId } = member;
		const { keyId } = key;
		if (await tx.membershipKey.count({ where: { memberId } }))
			throw new ApiError(409, 'M-KE');
		if (keyId !== member.lastKeyId + 1) throw new ApiError(409, 'M-VER');
		const userKeyId = await activeKeyId(tx, member);
		await tx.membershipKey.create({
			data: { memberId, userKeyId, ...key },
		});
		await tx.member.update({
			where: { id: memberId },
			data: { lastKeyId: keyId },
		});
		const data = { memberId, keyId };
		await record(tx, organizationId, caller.userId, 'member.key', data);
		await askOrgKey(tx, organizationId, memberId);
		await askTeamKeys(tx, organizationId, { memberId });
	});

/// Replaces the wrap of the own membership key, which can be one of the org key after a
/// recovery, by one of the user key itself.
export const adoptMembershipKey = (
	caller: Caller,
	organizationId: string,
	{
		keyId,
		publicKey,
		wrap,
	}: { keyId: number; publicKey: string; wrap: string }
): Promise<void> =>
	changeOrg(caller, organizationId, undefined, async (tx, member) => {
		const own = await ownKey(tx, member);
		if (own.keyId !== keyId || own.publicKey !== publicKey)
			throw new ApiError(409, 'M-VER');
		await tx.membershipKey.update({
			where: { memberId: member.id },
			data: { wrap, releasedBy: null },
		});
		// It opened, so a request for another one is over.
		const { userKeyId } = own;
		await withdrawAll(tx, caller.userId, {
			memberId: member.id,
			userKeyId,
		});
	});

/// Gives up a membership key that is sealed to a user key from before a recovery, or whose
/// wrap comes from a recovery and may not open, like a reset of the account in this
/// organisation alone. 409 `M-KE` for one that the person has sealed themselves.
export const giveUpMembershipKey = (
	caller: Caller,
	organizationId: string
): Promise<void> =>
	changeOrg(caller, organizationId, undefined, async (tx, member) => {
		const { userKeyId, publicKey, releasedBy } = await findKey(tx, member);
		if (!releasedBy && userKeyId === (await activeKeyId(tx, member)))
			throw new ApiError(409, 'M-KE');
		await dropMembershipKey(tx, member, publicKey);
		await dropSealed(tx, caller.userId);
	});

/// Keeps the own membership key for the holders of the org key, while the policy
/// `recovery` is on; else 409 `RC-OFF`.
export const putRecovery = (
	caller: Caller,
	organizationId: string,
	{ keyId, orgKeyId, wrap }: { keyId: number; orgKeyId: number; wrap: string }
): Promise<void> =>
	changeOrg(caller, organizationId, undefined, async (tx, member) => {
		const { orgKey } = member.organization;
		if (!orgKey?.recovery) throw new ApiError(409, 'RC-OFF');
		const own = await ownKey(tx, member);
		if (own.keyId !== keyId) throw new ApiError(409, 'M-VER');
		if (orgKey.keyId !== orgKeyId) throw new ApiError(409, 'O-VER');
		requireRenewed(orgKey);
		await tx.membershipKey.update({
			where: { memberId: member.id },
			data: {
				recoveryWrap: wrap,
				recoveryOrgKeyId: orgKeyId,
				escrowed: true,
			},
		});
	});

/// Replaces the pins and returns their new revision.
export const putPins = (
	caller: Caller,
	organizationId: string,
	{ revision, pins }: { revision: number; pins: string }
): Promise<number> =>
	changeOrg(caller, organizationId, undefined, async (tx, member) => {
		const { memberId, pinsRevision } = await ownKey(tx, member);
		if (pinsRevision !== revision) throw new ApiError(409, 'S-CF');
		const next = nextRevision(revision);
		await tx.membershipKey.update({
			where: { memberId },
			data: { pins, pinsRevision: next },
		});
		return next;
	});

/// The first org key, or another one after nobody holds the current one any more, 409
/// `O-KE` before that. The caller then holds it. What was wrapped for the old one goes.
/// Nobody can vouch for it without the old one: each member has to accept it.
export const createOrgKey = (
	caller: Caller,
	organizationId: string,
	{
		keyId,
		publicKey,
		from,
		wrap,
	}: Sent & { keyId: number; publicKey: string }
): Promise<void> =>
	changeOrg(caller, organizationId, MANAGERS, async (tx, member) => {
		const { id: memberId, organizationId } = member;
		const own = await requireSender(tx, member, { from, wrap });
		const { orgKey: old } = member.organization;
		if ((await holders(tx, organizationId)).length)
			throw new ApiError(409, 'O-KE');
		if (keyId !== (old?.keyId ?? 0) + 1) throw new ApiError(409, 'O-VER');
		requireRenewed(own);
		requireNew(publicKey, old);
		const { userId } = caller;
		await dropOldKey(tx, organizationId, userId);
		const key = { keyId, publicKey, stale: false };
		await tx.orgKey.upsert({
			where: { organizationId },
			create: { organizationId, ...key },
			update: key,
		});
		await tx.orgKeyGrant.create({
			data: { organizationId, keyId, memberId, from, wrap },
		});
		await record(tx, organizationId, userId, 'orgkey.create', { keyId });
		await askOrgKey(tx, organizationId);
		await askForOrg(tx, organizationId);
	});

/// Takes what is wrapped with or for an org key that nobody holds, and the requests for
/// it. Only who cannot open the own membership key can still have a wrap. They lose it as
/// in a reset, because the old user key may come back.
async function dropOldKey(
	tx: Tx,
	organizationId: string,
	actorId: string
): Promise<void> {
	const grants = await tx.orgKeyGrant.findMany({ where: { organizationId } });
	const left = [...new Set(grants.map(({ memberId }) => memberId))];
	const work = async () => {
		for (const id of left)
			await dropOrgKey(tx, { id, organizationId }, actorId);
	};
	await changeAccess(tx, left, work, { mark: 'stale', refuse: false });
	const ofOrg = { granteeType: 'org', granteeId: organizationId };
	await tx.teamKeyGrant.deleteMany({ where: ofOrg });
	// Not of a closed vault or a deleted one: they still tell who has to hear of it.
	await tx.vaultGrant.deleteMany({ where: { ...ofOrg, wrap: { not: '' } } });
	await tx.keyRequest.deleteMany({
		where: { organizationId, kind: { in: ORG_KINDS } },
	});
	await dropRecoveries(tx, organizationId);
}

/// All recovery wraps for the org key, with the requests. `escrowed` stays.
async function dropRecoveries(tx: Tx, organizationId: string): Promise<void> {
	await tx.recoveryRequest.deleteMany({ where: { organizationId } });
	await tx.membershipKey.updateMany({
		where: { memberId: { in: await memberIdsOf(tx, organizationId) } },
		data: { recoveryWrap: null, recoveryOrgKeyId: null },
	});
}

/// New public keys that others have sealed for the caller, in the order in which they
/// were made: a chain of them leads from the pinned key to the current one.
export const listVouches = (
	{ userId, sessionId }: Caller,
	organizationId: string
) =>
	withProof(userId, sessionId, async (tx) => {
		const { id } = await requireMember(tx, userId, organizationId);
		return tx.keyVouch.findMany({
			where: { recipientId: id },
			select: {
				id: true,
				subject: true,
				keyId: true,
				from: true,
				wrap: true,
			},
			orderBy: { number: 'asc' },
		});
	});

/// After the caller has read it.
export const removeVouch = (
	{ userId, sessionId }: Caller,
	organizationId: string,
	id: string
): Promise<void> =>
	withProof(userId, sessionId, async (tx) => {
		const own = await requireMember(tx, userId, organizationId);
		const where = { id, recipientId: own.id };
		const { count } = await tx.keyVouch.deleteMany({ where });
		if (!count) throw new ApiError(404, 'NF');
	});

/// Replaces the caller's wrap of the org key by one of their own.
export const adoptOrgKey = (
	caller: Caller,
	organizationId: string,
	{ keyId, from, wrap }: Sent & { keyId: number }
): Promise<void> =>
	changeOrg(caller, organizationId, undefined, async (tx, member) => {
		const { id: memberId, organizationId } = member;
		if (!mayHold(member)) throw new ApiError(403, 'A-NATR');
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

/// What the caller can fulfil, with all that the wrap needs. `after`: the last `id`
/// of the page before.
export const listRequests = (
	{ userId, sessionId }: Caller,
	organizationId: string,
	after?: string
) =>
	withProof(userId, sessionId, async (tx) => {
		const member = await requireMember(tx, userId, organizationId);
		const access = await accessible(tx, userId);
		const requests = await openRequests(tx, member, access, after);
		const page = requests.slice(0, MAX_REQUESTS);
		const keys = await tx.membershipKey.findMany({
			where: { memberId: { in: page.map((r) => r.memberId) } },
		});
		const vaults = await tx.vault.findMany({
			where: { id: { in: page.map((r) => r.vaultId) } },
			select: { id: true, keyVersion: true },
		});
		const teams = await openTeams(tx, member);
		// Without a lock, what a request is about can be gone by now.
		return page.flatMap(
			({ id, kind, memberId, vaultId, teamId, keyId }) => {
				if (kind === 'vault_org') {
					const vault = vaults.find((v) => v.id === vaultId);
					if (!vault) return [];
					const { keyVersion } = vault;
					const { publicKey } = member.organization.orgKey!;
					return { id, kind, vaultId, keyVersion, keyId, publicKey };
				}
				if (kind === 'team_org') {
					const team = teams.get(teamId);
					if (!team) return [];
					const { publicKey } = member.organization.orgKey!;
					const teamKeyId = team.keyId;
					return { id, kind, teamId, keyId, publicKey, teamKeyId };
				}
				const key = keys.find((k) => k.memberId === memberId);
				if (!key) return [];
				const target = {
					memberId,
					keyId: key.keyId,
					publicKey: key.publicKey,
				};
				return kind === 'team_key'
					? { id, kind, teamId, ...target, teamKeyId: keyId }
					: { id, kind, ...target, orgKeyId: keyId };
			}
		);
	});

/// The wrap that a request asks for. `keyId` is that of the recipient's key it was
/// made for; `keyVersion` only for a vault, `teamKeyId` only for the key of a team.
type Answer = Sent & {
	keyId: number;
	keyVersion?: number;
	teamKeyId?: number;
};

export const fulfill = (
	{ userId, sessionId }: Caller,
	id: string,
	sent: Answer
): Promise<void> =>
	withProof(userId, sessionId, async (tx) => {
		const found = await tx.keyRequest.findUnique({ where: { id } });
		if (!found) throw new ApiError(404, 'NF');
		await lockOrg(tx, found.organizationId);
		const caller = await requireMember(tx, userId, found.organizationId);
		if (caller.service && found.kind !== 'team_key')
			throw new ApiError(403, 'PV-SVC');
		if (found.kind === 'vault_org')
			await giveVault(tx, caller, found, sent);
		else if (found.kind === 'org_key')
			await giveOrgKey(tx, caller, found, sent);
		else await giveTeamKey(tx, caller, found, sent);
	});

/// Deletes the request; 404 `NF` if it was fulfilled or withdrawn while this waited
/// for the lock.
async function useRequest(tx: Tx, { id }: KeyRequest): Promise<void> {
	const { count } = await tx.keyRequest.deleteMany({ where: { id } });
	if (!count) throw new ApiError(404, 'NF');
}

async function giveOrgKey(
	tx: Tx,
	caller: MemberWithKeys,
	request: KeyRequest,
	{ keyId, keyVersion, teamKeyId, from, wrap }: Answer
): Promise<void> {
	const { organizationId, memberId } = request;
	const orgKey = heldKey(caller);
	if (!orgKey) throw new ApiError(403, 'A-NATR');
	if (keyVersion !== undefined || teamKeyId !== undefined)
		throw new ApiError(400, 'V-IP');
	await requireSender(tx, caller, { from, wrap });
	const target = await tx.member.findUnique({
		where: { ...canReceive, id: memberId },
		include: { membershipKey: true },
	});
	await useRequest(tx, request);
	if (!target) throw new ApiError(404, 'NF');
	if (request.keyId !== orgKey.keyId) throw new ApiError(409, 'O-VER');
	if (target.membershipKey!.keyId !== keyId) throw new ApiError(409, 'M-VER');
	const data = { memberId, keyId: orgKey.keyId };
	await changeAccess(tx, [memberId], async () => {
		await tx.orgKeyGrant.create({
			data: { organizationId, ...data, from, wrap },
		});
	});
	await record(tx, organizationId, caller.userId, 'orgkey.give', data);
}

/// For a member of the team by anybody who can open its key, for the org by a member with
/// a wrap for themselves.
async function giveTeamKey(
	tx: Tx,
	caller: MemberWithKeys,
	request: KeyRequest,
	{ keyId, teamKeyId, from, wrap }: Answer
): Promise<void> {
	const { organizationId, teamId, memberId } = request;
	const forOrg = request.kind === 'team_org';
	const held = (await openTeams(tx, caller)).get(teamId);
	if (!held || (forOrg && !held.own)) throw new ApiError(403, 'A-NATR');
	if (teamKeyId === undefined) throw new ApiError(400, 'V-IP');
	await requireSender(tx, caller, { from, wrap });
	await useRequest(tx, request);
	if (teamKeyId !== held.keyId) throw new ApiError(409, 'T-VER');
	if (forOrg) {
		const current = caller.organization.orgKey?.keyId;
		if (request.keyId !== current || keyId !== current)
			throw new ApiError(409, 'O-VER');
		requireRenewed(caller.organization.orgKey);
	} else {
		const target = await tx.member.findUnique({
			where: { ...canJoin(teamId), id: memberId },
			include: { membershipKey: true },
		});
		if (!target) throw new ApiError(404, 'NF');
		if (request.keyId !== teamKeyId) throw new ApiError(409, 'T-VER');
		if (target.membershipKey!.keyId !== keyId)
			throw new ApiError(409, 'M-VER');
	}
	const data = {
		teamId,
		granteeType: forOrg ? 'org' : 'member',
		granteeId: forOrg ? organizationId : memberId,
		keyId: teamKeyId,
	};
	await changeAccess(tx, forOrg ? [] : [memberId], async () => {
		await tx.teamKeyGrant.create({ data: { ...data, from, wrap } });
	});
	await record(tx, organizationId, caller.userId, 'teamkey.give', data);
}

async function giveVault(
	tx: Tx,
	caller: MemberWithKeys,
	request: KeyRequest,
	{ keyId, keyVersion, from, wrap }: Answer
): Promise<void> {
	const { organizationId, vaultId } = request;
	const access = await accessible(tx, caller.userId, [vaultId]);
	const own = access.get(vaultId);
	if (!own) throw new ApiError(404, 'NF');
	requireRight(own, 'manage');
	if (keyVersion === undefined) throw new ApiError(400, 'V-IP');
	await requireSender(tx, caller, { from, wrap });
	await useRequest(tx, request);
	const current = caller.organization.orgKey?.keyId;
	if (request.keyId !== current || keyId !== current)
		throw new ApiError(409, 'O-VER');
	requireRenewed(caller.organization.orgKey);
	const vault = await tx.vault.findUniqueOrThrow({ where: { id: vaultId } });
	if (vault.keyVersion !== keyVersion) throw new ApiError(409, 'V-VER');
	const data = {
		vaultId,
		granteeType: 'org',
		granteeId: organizationId,
		right: 'manage',
	};
	const { right, ...grantee } = data;
	const sent = { right, keyVersion, from, wrap };
	await tx.vaultGrant.upsert({
		where: { vaultId_granteeType_granteeId: grantee },
		create: { ...grantee, ...sent },
		// A closed vault
		update: sent,
	});
	await touch(tx, [vaultId]);
	await record(tx, organizationId, caller.userId, 'grant.give', data);
}

/// `adminsSeeAll`: whether managers see all vaults: grants for the org are requested or
/// taken. `recovery`: whether they can give a member the membership key again; needs the
/// first one, 409 `RC-D36`. So does a provisioner, which ends without it. Both come with
/// the org key: 409 `O-NK` before.
export const setPolicy = (
	caller: Caller,
	organizationId: string,
	policy: { adminsSeeAll?: boolean; recovery?: boolean }
): Promise<void> =>
	changeOrg(
		caller,
		organizationId,
		MANAGERS,
		async (tx, member) => {
			const { organizationId, organization } = member;
			const { orgKey } = organization;
			if (!orgKey) throw new ApiError(409, 'O-NK');
			const {
				adminsSeeAll = orgKey.adminsSeeAll,
				recovery = orgKey.recovery,
			} = policy;
			if (recovery && !adminsSeeAll) throw new ApiError(409, 'RC-D36');
			const changed = {
				...(adminsSeeAll !== orgKey.adminsSeeAll && { adminsSeeAll }),
				...(recovery !== orgKey.recovery && { recovery }),
			};
			if (!Object.keys(changed).length) return;
			await tx.orgKey.update({
				where: { organizationId },
				data: changed,
			});
			if (changed.adminsSeeAll) await askForOrg(tx, organizationId);
			if (changed.adminsSeeAll === false) {
				await end(tx, organizationId, caller.userId);
				await dropOrgGrants(tx, orgKey);
			}
			if (changed.recovery === false)
				await dropRecoveries(tx, organizationId);
			const { userId } = caller;
			await record(tx, organizationId, userId, 'policy.change', changed);
		},
		policy.adminsSeeAll === false ? lockProvisioner : undefined
	);

/// Takes the grants of the org, its wraps of team keys and the requests for both. The
/// keys are stale then, but not exposed: those who had them are still managers. 409
/// `T-LK` if nobody else holds the key of a team, `O-LM` if a vault has no other manager.
async function dropOrgGrants(
	tx: Tx,
	{ organizationId, keyId }: OrgKey
): Promise<void> {
	await tx.keyRequest.deleteMany({
		where: { organizationId, kind: { in: ['vault_org', 'team_org'] } },
	});
	const where = {
		granteeType: 'org',
		granteeId: organizationId,
		// Not of a closed vault or a deleted one: they still tell who has to hear of it.
		wrap: { not: '' },
	};
	const grants = await tx.vaultGrant.findMany({ where });
	const ids = grants.map(({ vaultId }) => vaultId);
	await tx.vaultGrant.deleteMany({ where });
	const ofOrg = {
		where: { granteeType: 'org', granteeId: organizationId },
	};
	const wraps = await tx.teamKeyGrant.findMany(ofOrg);
	const teamIds = wraps.map(({ teamId }) => teamId);
	await tx.teamKeyGrant.deleteMany(ofOrg);
	await markTeams(tx, teamIds);
	// Those of the teams could be opened too, by who holds the org key.
	const opened = [...ids, ...(await vaultsOfTeams(tx, teamIds))];
	await touch(tx, opened, 'stale');
	// Without any wrap of the org key nobody could use them anyway. Who has one but cannot
	// open it now (`canOpen`) may come back.
	const current = { organizationId, keyId };
	if (!(await tx.orgKeyGrant.count({ where: current }))) return;
	await keepTeamHolder(tx, organizationId, teamIds);
	await keepManager(tx, ids);
}
