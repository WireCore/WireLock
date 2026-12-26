import type {
	KeyRequest,
	Member,
	MembershipKey,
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
	holders,
	requireRight,
	touch,
	vaultsOfTeams,
	type MemberWithKeys,
} from './access.js';
import { record } from './AuditService.js';
import { withProof } from './KeyProofService.js';
import {
	askForOrg,
	askOrgKey,
	askTeamKeys,
	canJoin,
	canReceive,
	keepTeamHolder,
	markTeams,
	openRequests,
	ORG_KINDS,
	openTeams,
} from './KeyRequestService.js';
import { requireMember } from './OrgService.js';
import {
	requireNew,
	requireRenewed,
	requireSet,
	storeVouches,
	type SentVouch,
} from './recipients.js';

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
/// membership of the caller (see `requireMember`).
export const changeOrg = <T>(
	{ userId, sessionId }: Caller,
	organizationId: string,
	roles: string[] | undefined,
	work: (tx: Tx, member: MemberWithKeys) => Promise<T>
): Promise<T> =>
	withProof(userId, sessionId, async (tx) => {
		await lockOrg(tx, organizationId);
		return work(tx, await requireMember(tx, userId, organizationId, roles));
	});

/// The membership key of the caller; 409 `M-NF` without one.
export async function ownKey(tx: Tx, { id }: Member): Promise<MembershipKey> {
	const where = { memberId: id };
	const key = await tx.membershipKey.findUnique({ where });
	if (!key) throw new ApiError(409, 'M-NF');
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
/// one, for their membership key, `forOrg` exactly while managers see all vaults and the
/// org key is not stale, for the org key. 409 `O-VER` if that is missing or not wanted:
/// the caller does not know the current org key or policy. Without `forOrg` call
/// `askForOrg` afterwards.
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
	if (forOrg?.keyId !== wanted) throw new ApiError(409, 'O-VER');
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
		await tx.membershipKey.create({ data: { memberId, ...key } });
		await tx.member.update({
			where: { id: memberId },
			data: { lastKeyId: keyId },
		});
		const data = { memberId, keyId };
		await record(tx, organizationId, caller.userId, 'member.key', data);
		await askOrgKey(tx, organizationId, memberId);
		await askTeamKeys(tx, organizationId, { memberId });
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
export const createOrgKey = (
	caller: Caller,
	organizationId: string,
	{
		keyId,
		publicKey,
		from,
		wrap,
		vouches,
	}: Sent & { keyId: number; publicKey: string; vouches: SentVouch[] }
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
		// Nobody has a pin for the first one.
		const subject = { subject: 'org', keyId, from };
		if (old) await storeVouches(tx, member, vouches, subject);
		else requireSet(vouches, [], () => []);
		await dropOldKey(tx, organizationId);
		const key = { keyId, publicKey, stale: false };
		await tx.orgKey.upsert({
			where: { organizationId },
			create: { organizationId, ...key },
			update: key,
		});
		await tx.orgKeyGrant.create({
			data: { organizationId, keyId, memberId, from, wrap },
		});
		const { userId } = caller;
		await record(tx, organizationId, userId, 'orgkey.create', { keyId });
		await askOrgKey(tx, organizationId);
		await askForOrg(tx, organizationId);
	});

/// Takes what is wrapped with or for an org key that nobody holds, and the requests for
/// it. So nobody loses an access by it.
async function dropOldKey(tx: Tx, organizationId: string): Promise<void> {
	const ofOrg = { granteeType: 'org', granteeId: organizationId };
	await tx.orgKeyGrant.deleteMany({ where: { organizationId } });
	await tx.teamKeyGrant.deleteMany({ where: ofOrg });
	// Those of a deleted one still tell who has to hear of it.
	const living = { name: { not: null } };
	await tx.vaultGrant.deleteMany({ where: { ...ofOrg, vault: living } });
	await tx.keyRequest.deleteMany({
		where: { organizationId, kind: { in: ORG_KINDS } },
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
	changeOrg(caller, organizationId, MANAGERS, async (tx, member) => {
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
	await tx.vaultGrant.create({ data: { ...data, keyVersion, from, wrap } });
	await touch(tx, [vaultId]);
	await record(tx, organizationId, caller.userId, 'grant.give', data);
}

/// Whether managers see all vaults: grants for the org are requested or taken. It
/// comes with the org key: 409 `O-NK` before.
export const setPolicy = (
	caller: Caller,
	organizationId: string,
	adminsSeeAll: boolean
): Promise<void> =>
	changeOrg(caller, organizationId, MANAGERS, async (tx, member) => {
		const where = { organizationId: member.organizationId };
		const orgKey = await tx.orgKey.findUnique({ where });
		if (!orgKey) throw new ApiError(409, 'O-NK');
		if (orgKey.adminsSeeAll === adminsSeeAll) return;
		await tx.orgKey.update({ where, data: { adminsSeeAll } });
		if (adminsSeeAll) await askForOrg(tx, where.organizationId);
		else await dropOrgGrants(tx, where.organizationId);
		await record(
			tx,
			member.organizationId,
			caller.userId,
			'policy.change',
			{ adminsSeeAll }
		);
	});

/// Takes the grants of the org, its wraps of team keys and the requests for both. The
/// keys are stale then, but not exposed: those who had them are still managers. 409
/// `T-LK` if nobody else holds the key of a team, `O-LM` if a vault has no other manager.
async function dropOrgGrants(tx: Tx, organizationId: string): Promise<void> {
	await tx.keyRequest.deleteMany({
		where: { organizationId, kind: { in: ['vault_org', 'team_org'] } },
	});
	const where = {
		granteeType: 'org',
		granteeId: organizationId,
		// Those of a deleted one still tell who has to hear of it.
		vault: { name: { not: null } },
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
	// Without a holder nobody could use them anyway.
	if (!(await holders(tx, organizationId)).length) return;
	await keepTeamHolder(tx, organizationId, teamIds);
	await keepManager(tx, ids);
}
