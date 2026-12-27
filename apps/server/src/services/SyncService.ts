import { createHash } from 'node:crypto';
import prisma from '../database.js';
import type { Prisma, Vault } from '../generated/prisma/client.js';
import { newEpoch } from '../lib/format.js';
import {
	accessible,
	activeMembers,
	allows,
	heldKey,
	WITH_KEYS,
	type Access,
	type MemberWithKeys,
} from './access.js';
import {
	MAX_ANSWER,
	toDto,
	withVaults,
	type ItemDto,
} from './ChangeService.js';
import { planVaults } from './GrantService.js';
import { openRequests } from './KeyRequestService.js';
import * as keyService from './KeyService.js';
import { openRecoveries, recoveryOf } from './RecoveryService.js';
import { teamsOf, type TeamDto } from './TeamService.js';

type Tx = Prisma.TransactionClient;

const MAX_ITEMS = 1_000;
/// Entries read at once: with 1 MB each, more than that is not in memory.
const BATCH = 50;

interface Known {
	accountId?: string;
	/// The revision of the keys, 0 without any
	keys: number;
	vaults: Record<string, { seq: number; epoch: string }>;
	/// The revision of the pins, by organisation
	pins?: Record<string, number>;
	/// The revision of the teams, by organisation
	teams?: Record<string, string>;
}

/// An organisation of the person. While the membership rests, or the company is
/// suspended, only up to `resting`.
export interface OrgDto {
	id: string;
	name: string;
	role: string;
	memberId: string;
	resting: boolean;
	key?: {
		keyId: number;
		publicKey: string;
		wrap: string;
		stale: boolean;
		/// The org key that made the wrap, after a recovery; missing: the user key
		from?: string;
		/// Of the user key that it is sealed to, if that is not the active one
		userKeyId?: number;
	} | null;
	/// The `keyId` of the next membership key
	nextKeyId?: number;
	pinsRevision?: number;
	/// Only if the client does not have this revision
	pins?: string;
	orgKey?: {
		keyId: number;
		publicKey: string;
		stale: boolean;
		own: { from: string; wrap: string } | null;
	} | null;
	adminsSeeAll?: boolean;
	/// Whether the policy is on; missing: off
	recovery?: true;
	/// Whether the own membership key has a wrap for the current org key, only with
	/// `recovery`
	recoverable?: boolean;
	/// How many wait for a holder of the org key; missing: none
	recoveryRequests?: number;
	/// Missing: no teams
	teamsRevision?: string;
	/// Only if the client does not have this revision
	teams?: TeamDto[];
	/// How many requests the person can fulfil
	requests?: number;
	/// How many vouches wait for the person; missing: none
	vouches?: number;
	/// What the plan of the company allows, only for managers; missing: no limit
	vaultPlan?: { used: number; limit: number };
}

export interface SyncAnswer {
	reset?: true;
	keys?: Awaited<ReturnType<typeof keyService.find>>;
	vaults: {
		id: string;
		key: string;
		name: string;
		revision: number;
		seq: number;
		epoch: string;
		items: ItemDto[];
		full: boolean;
		/// The `keyId` of the user key from before a recovery that `key` is sealed to
		sealed?: number;
		/// Only of an organisation
		shared?: ReturnType<typeof sharedOf>;
	}[];
	deletedVaults: string[];
	unknownVaults: string[];
	/// Missing: none
	lostVaults?: string[];
	/// Always there: without it, a client keeps what it knows
	orgs: OrgDto[];
	/// Missing: neither a new record nor a request waits
	recovery?: Awaited<ReturnType<typeof recoveryOf>>;
	more: boolean;
}

/// What the server has that the client does not know yet.
export async function sync(userId: string, known: Known): Promise<SyncAnswer> {
	const vaults = new Map(Object.entries(known.vaults));
	// Outside of the turn below: it takes one of its own.
	await renewEpochs(userId, vaults);
	// One answer of an account is read at a time, each can have 5 MB and more.
	// The turn ends before it is sent, so several can still be on their way.
	return keyService.inTurn(userId, () =>
		// One transaction with one view of the database: what others write
		// meanwhile is missing as a whole and comes with the next request.
		prisma.$transaction((tx) => read(tx, userId, known, vaults), {
			isolationLevel: 'RepeatableRead',
			timeout: 60_000,
		})
	);
}

/// A client that has seen more than the server ever counted: the server has an
/// older backup. A new epoch lets every device compare the whole vault. The
/// first device does that; for the others the epoch is not the stored one. Only
/// with the right to write: `read` gives the vault to others in full as it is.
async function renewEpochs(
	userId: string,
	known: Map<string, { seq: number; epoch: string }>
): Promise<void> {
	const access = await accessible(prisma, userId, [...known.keys()]);
	const stored = await prisma.vault.findMany({
		where: { id: { in: [...access.keys()] } },
		select: { id: true, seq: true, epoch: true },
	});
	const ahead = stored.filter(({ id, seq, epoch }) => {
		const vault = known.get(id);
		return (
			vault?.epoch === epoch &&
			vault.seq > seq &&
			allows(access.get(id)!.right, 'write')
		);
	});
	if (!ahead.length) return;
	const concerned = { vaults: ahead.map(({ id }) => id) };
	await withVaults(userId, concerned, async (tx, vaults) => {
		for (const { id, epoch } of ahead) {
			// Not `seq` again: another device may have raised it by now, and
			// it never falls within an epoch.
			const vault = vaults.get(id);
			if (vault?.epoch !== epoch || !allows(vault.right, 'write'))
				continue;
			await tx.vault.updateMany({
				where: { id },
				data: { epoch: newEpoch() },
			});
		}
	});
}

async function read(
	tx: Tx,
	userId: string,
	{ accountId, keys: revision, pins, teams }: Known,
	known: Map<string, { seq: number; epoch: string }>
): Promise<SyncAnswer> {
	const keys = await keyService.find(tx, userId);
	const reset =
		accountId !== undefined &&
		(await tx.resetAccount.count({ where: { userId, accountId } })) > 0;
	const active = await activeMembers(tx, userId);
	const access = await accessible(tx, userId, undefined, active);
	const stored = await tx.vault.findMany({
		where: { id: { in: [...access.keys()] } },
		orderBy: { id: 'asc' },
	});
	const missing = [...known.keys()].filter((id) => !access.has(id));
	const lost = await tx.vault.findMany({
		where: { id: { in: missing }, organizationId: { not: null } },
		select: { id: true },
	});
	const lostIds = new Set(lost.map(({ id }) => id));
	const orgs = await orgsOf(tx, userId, active, access, { pins, teams });
	const activeKeyId = keys?.record.keyId;
	const recovery = await recoveryOf(tx, userId, activeKeyId);
	const answer: SyncAnswer = {
		...(reset && { reset }),
		...((keys?.revision !== revision || keys.accountId !== accountId) && {
			keys,
		}),
		vaults: [],
		deletedVaults: [],
		unknownVaults: missing.filter((id) => !lostIds.has(id)),
		...(lostIds.size && { lostVaults: [...lostIds] }),
		orgs,
		...(recovery && { recovery }),
		more: false,
	};
	let count = 0;
	let size = 0;
	for (const vault of stored) {
		const { id, name, revision, seq, epoch } = vault;
		const { grant } = access.get(id)!;
		const key = grant ? grant.wrap : vault.key;
		const client = known.get(id);
		if (key === null || name === null) {
			if (client) answer.deletedVaults.push(id);
			continue;
		}
		// `seq`: see `renewEpochs`
		const full = client?.epoch !== epoch || client.seq > seq;
		let reached = full ? 0 : client.seq;
		if (reached >= seq) continue;
		if (count >= MAX_ITEMS || size >= MAX_ANSWER) {
			answer.more = true;
			continue;
		}
		const items: ItemDto[] = [];
		while (reached < seq && count < MAX_ITEMS && size < MAX_ANSWER) {
			const take = Math.min(BATCH, MAX_ITEMS - count);
			const batch = await tx.item.findMany({
				where: { vaultId: id, seq: { gt: reached } },
				orderBy: { seq: 'asc' },
				take,
			});
			for (const item of batch) {
				items.push(toDto(item, vault));
				count++;
				size += item.d?.length ?? 0;
				reached = item.seq;
				if (size >= MAX_ANSWER) break;
			}
			if (batch.length < take && size < MAX_ANSWER) reached = seq;
		}
		if (reached < seq) answer.more = true;
		answer.vaults.push({
			id,
			key,
			name,
			revision,
			seq: reached,
			epoch,
			items,
			full,
			...(!grant &&
				vault.userKeyId !== activeKeyId && { sealed: vault.userKeyId }),
			...(grant && { shared: sharedOf(vault, access.get(id)!) }),
		});
	}
	return answer;
}

/// A hash and no counter: sign-ins and events of WireCloud change teams too, and what
/// somebody sees of them depends on their own keys.
const revisionOf = (teams: TeamDto[]) =>
	createHash('sha256').update(JSON.stringify(teams)).digest('base64url');

/// How the person comes to a vault of an organisation.
function sharedOf(
	{ organizationId, keyStale, lineage, exposedAt }: Vault,
	{ right, via, grant }: Access
) {
	const { from, keyVersion, granteeId } = grant!;
	const org = organizationId!;
	return {
		org,
		right,
		via,
		/// Whose key opens it
		...(via === 'team' && { team: granteeId }),
		from,
		version: keyVersion,
		...(lineage !== null && { lineage }),
		stale: keyStale,
		...(exposedAt && { exposedAt: exposedAt.getTime() }),
	};
}

/// The organisations of the person, about 1 KB each; pins and teams, which can be
/// large, only when they are others than the client says.
async function orgsOf(
	tx: Tx,
	userId: string,
	active: MemberWithKeys[],
	access: Map<string, Access>,
	{ pins = {}, teams: seen = {} }: Pick<Known, 'pins' | 'teams'>
): Promise<OrgDto[]> {
	const members = await tx.member.findMany({
		where: { userId },
		include: {
			...WITH_KEYS,
			membershipKey: true,
			_count: { select: { vouches: true } },
			user: { select: { keys: { select: { keyId: true } } } },
		},
		orderBy: { organizationId: 'asc' },
	});
	if (!members.length) return [];
	const known = new Map(Object.entries(pins));
	const knownTeams = new Map(Object.entries(seen));
	const orgs: OrgDto[] = [];
	const vaultPlanOf = async (organizationId: string) => {
		const limit = Math.floor(await planVaults(tx, organizationId));
		if (!Number.isSafeInteger(limit)) return undefined;
		const where = { organizationId, name: { not: null } };
		return { used: await tx.vault.count({ where }), limit };
	};
	for (const member of members) {
		const { id: memberId, role, organization, membershipKey } = member;
		const { id, name, orgKey } = organization;
		const resting = !active.some((other) => other.id === memberId);
		const basis = { id, name, role, memberId, resting };
		if (resting) {
			orgs.push(basis);
			continue;
		}
		const own = heldKey(member)?.own;
		const pinsRevision = membershipKey?.pinsRevision ?? 0;
		const sealed = membershipKey?.pins;
		const teams = await teamsOf(tx, member);
		const teamsRevision = revisionOf(teams);
		const { vouches } = member._count;
		const userKeyId = membershipKey?.userKeyId;
		const recoveries = (await openRecoveries(tx, member)).length;
		const vaultPlan = role === 'member' ? undefined : await vaultPlanOf(id);
		orgs.push({
			...basis,
			key: membershipKey && {
				keyId: membershipKey.keyId,
				publicKey: membershipKey.publicKey,
				wrap: membershipKey.wrap,
				stale: membershipKey.stale,
				...(membershipKey.releasedBy && {
					from: membershipKey.releasedBy,
				}),
				...(userKeyId !== member.user.keys?.keyId && { userKeyId }),
			},
			nextKeyId: member.lastKeyId + 1,
			pinsRevision,
			...(sealed && known.get(id) !== pinsRevision && { pins: sealed }),
			orgKey: orgKey && {
				keyId: orgKey.keyId,
				publicKey: orgKey.publicKey,
				stale: orgKey.stale,
				own: own ? { from: own.from, wrap: own.wrap } : null,
			},
			// As it begins with the org key
			adminsSeeAll: orgKey?.adminsSeeAll ?? true,
			...(orgKey?.recovery && {
				recovery: true,
				recoverable: membershipKey?.recoveryOrgKeyId === orgKey.keyId,
			}),
			...(recoveries && { recoveryRequests: recoveries }),
			...(teams.length && { teamsRevision }),
			...(teams.length &&
				knownTeams.get(id) !== teamsRevision && { teams }),
			requests: (await openRequests(tx, member, access)).length,
			...(vouches && { vouches }),
			...(vaultPlan && { vaultPlan }),
		});
	}
	return orgs;
}
