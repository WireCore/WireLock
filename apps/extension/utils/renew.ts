// New keys for what somebody who is gone may still open: docs/protocol.md, "Renewing
// keys". A part of the pass in `orgKeys.ts`, with the keys and pins which that has
// opened, so an unlocked page does it by itself. Each renewal is one request which the
// server stores as a whole or not at all: whatever ends it here leaves the old key.
import {
	ApiError,
	INVALID,
	Unreachable,
	entriesOf,
	isMembers,
	isMembershipKeySet,
	isOrgKeySet,
	isTeamKeySet,
	isVaultSet,
	toSeal,
	writeMerge,
	writeSealed,
	ORG,
	cameFrom,
	checkPin,
	isConfirmed,
	type OldGrant,
	type OrgDto,
	type Replica,
	type StoredRecord,
} from '@wirelock/client';
import {
	CoreError,
	createMembershipKey,
	createOrgKey,
	createSharedVault,
	createTeamKey,
	hashVaultKey,
	openMembershipKey,
	openOrgKey,
	openProof,
	openRecovery,
	openTeamKey,
	openVaultKey,
	openVaultName,
	proveGrant,
	rewrapItemKey,
	sealLineage,
	sealPins,
	sealVaultName,
	vouch,
	wrapOrgKey,
	wrapRecovery,
	wrapTeamKey,
	wrapVaultKey,
	type KeyPair,
} from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import type { OrgWarning } from './orgKeys';
import { ITEM, StorageError, VAULT, type AnyVault } from './records';
import { report } from './report';
import { createReplicaStore } from './serverArea';
import {
	isRefusal,
	look,
	openShared,
	openWrap,
	saveAnchors,
	readWithdrawn,
	type Ask,
	type Keys,
	type Known,
	type PublicKey,
	type Sent,
} from './sharedKeys';

// Why a key is still stale. `confirm`, `changed`: the user has to look at the keys in
// `asks`. `unusable`: nothing can be sealed to those in `asks`, and nobody can be left out. `items`: the entries in `ids` do not open. `closed`: a wrap for this person
// does not. `stranger`: it is from somebody whom this device does not know, and the user
// has to say whether to take it, see `asks`. `right`: this person may not renew it, or lacks
// a key for it. `unproven`: only the server says that a vault is shared with a team; in
// `ids` the teams, for the key of a team the vaults. `withdrawn`: the server names those in
// `ids` again, from whom this device has taken the vault away; for the key of a team the
// vaults which were taken from it. `order`: another key first.
// `limit`: too many requests for now. `failed`: the request did not go through, though the
// server was there. `refused`: the server does not take it, or what it says does not fit
// each time.
export type WaitReason =
	| ('confirm' | 'changed' | 'unusable' | 'items' | 'closed' | 'stranger')
	| (
			| 'right'
			| 'unproven'
			| 'withdrawn'
			| 'order'
			| 'limit'
			| 'failed'
			| 'refused'
	  );

export interface StaleKey {
	org: string;
	kind: 'own' | 'org' | 'team' | 'vault';
	// Of the team or the vault, else as `org`
	id: string;
	// When this device has seen it first: the server does not tell
	since: number;
	// Missing: it is being renewed
	reason?: WaitReason;
	ids?: string[];
	asks?: OrgWarning[];
	// What it was tried with. Nothing is sent again before that is another one.
	seen?: string;
	// How often it has `failed` in a row, and when it is tried again
	fails?: number;
	until?: number;
}

export type OnProgress = (vault: string, done: number, all: number) => void;

// What the pass has in common for all organisations
export interface RenewalPass {
	opened: Opened;
	ask: Ask;
	isOpen: () => boolean;
	replica: Replica;
	vaults: Map<string, AnyVault>;
	left: number;
	hasChanged: boolean;
	// Too many requests, or no answer: nothing more until the next sync
	isOver: boolean;
	onProgress: OnProgress;
	// Renewals which another sync has to follow, since one has come by itself
	tries: Map<string, number>;
}

interface Place {
	pass: RenewalPass;
	org: OrgDto;
	known: Known;
	keys: Keys;
}

const MAX_TRIES = 3;
const PORTION = 200;
const MAX_IDS = 100;
const DAY = 24 * 60 * 60_000;
// After the first failure; twice as long after each one more, but a day at most
const PAUSE = 10 * 60_000;
// The server takes 2 minutes for the body alone
const VAULT_TIMEOUT = 5 * 60_000;
// Something has changed since the last sync, or somebody else was faster
const BEHIND = [
	...['S-CF', 'S-EP', 'R-SET', 'R-VER', 'R-NS', 'NF'],
	...['M-VER', 'O-VER', 'T-VER', 'V-VER', 'A-NATR'],
];

// Ends one renewal, before anything was sent
class Stop extends Error {
	constructor(
		// `behind`: a sync, and again. `new`: somebody is seen for the first time, and
		// the pin has to be stored first.
		readonly reason: WaitReason | 'behind' | 'new',
		readonly more: Pick<StaleKey, 'ids' | 'asks'> = {}
	) {
		super(reason);
	}
}

const inUrl = encodeURIComponent;

// After its `GET`, so the server is there: without an answer it is about this request
const send = (
	{ ask }: RenewalPass,
	path: string,
	body: object,
	timeout?: number
): Promise<unknown> =>
	ask('POST', path, body, undefined, timeout).catch((error: unknown) => {
		throw error instanceof Unreachable ? new Stop('failed') : error;
	});

// In the order in which they are renewed. `last`: what the pass before has found.
// `keyed`: teams which had a key. Without one now they wait like those with a lost one.
export const staleIn = (
	org: OrgDto,
	vaults: Map<string, AnyVault>,
	keyed: Set<string>,
	last: StaleKey[] = []
): StaleKey[] => {
	const all: [StaleKey['kind'], string][] = [
		...(org.key?.stale ? [['own', org.id] as const] : []),
		...(org.orgKey?.stale ? [['org', org.id] as const] : []),
		...(org.teams ?? [])
			.filter(({ id, key }) => (key ? key.stale : keyed.has(id)))
			.map(({ id }) => ['team', id] as const),
		...[...vaults]
			// A closed one has no key here which could get a successor
			.filter(([, vault]) => vault.org === org.id && vault.stale)
			.filter(([, vault]) => vault.key !== '')
			.map(([id]) => ['vault', id] as const),
	].map(([kind, id]) => [kind, id]);
	return all.map(([kind, id]) => ({
		...(last.find(
			(old) => old.org === org.id && old.kind === kind && old.id === id
		) ?? { org: org.id, kind, id, since: Date.now() }),
	}));
};

// What to say about a vault whose key is stale: what somebody has to do at once, the rest
// only after a day, as it mostly passes by itself. `undefined`: nothing.
export function hintOf(
	stale: StaleKey[],
	vault: string,
	now = Date.now()
): (StaleKey & { reason: WaitReason }) | undefined {
	const own = stale.find(({ kind, id }) => kind === 'vault' && id === vault);
	// The key of a team waits because of this vault: its grant settles that
	const team = stale.find(
		(one) =>
			one.kind === 'team' &&
			(one.reason === 'unproven' || one.reason === 'withdrawn') &&
			one.ids?.includes(vault)
	);
	// With `right` somebody else renews the vault, but this person waits for the team
	if (team && (!own || own.reason === 'order' || own.reason === 'right'))
		return { ...team, reason: team.reason! };
	if (!own) return undefined;
	const isUrgent = ({ reason, fails = 0 }: StaleKey) =>
		reason === 'failed'
			? fails >= 3
			: !!reason && !['right', 'order', 'limit'].includes(reason);
	// What it waits for says more than that it waits. The keys of teams can be others
	// than those which have the vault.
	const first =
		own.reason === 'order' &&
		stale.find(
			(one) =>
				one.org === own.org &&
				(one.kind === 'own' || one.kind === 'org') &&
				isUrgent(one)
		);
	const { reason = 'order', ...found } = first || own;
	return isUrgent({ ...found, reason }) || now - own.since >= DAY
		? { ...found, reason }
		: undefined;
}

interface Recipient {
	subject: string;
	keyId: number;
	publicKey: string;
	needsClick?: boolean;
}

// Nobody can be left out, the server demands them all. So one whose key is not the
// pinned one, or not confirmed where that is needed, stops the renewal.
function check({ org, known }: Place, recipients: Recipient[]): void {
	const asks: OrgWarning[] = [];
	let isNew = false;
	for (const { subject, keyId, publicKey, needsClick } of recipients) {
		const key = { keyId, publicKey };
		if (subject === org.memberId) {
			const { own } = known;
			if (own.keyId !== keyId || own.publicKey !== publicKey)
				throw new Stop('behind');
			continue;
		}
		const about = {
			org: org.id,
			...(subject !== ORG && { member: subject }),
		};
		const found = checkPin(known.pins, subject, key);
		if (found === 'changed' || found === 'unusable')
			asks.push({ ...about, reason: found, key });
		else if (found === 'new') {
			look(known, subject, key);
			isNew = true;
		} else if (needsClick && !isConfirmed(known.pins, subject))
			asks.push({ ...about, reason: 'confirm', key });
	}
	if (asks.length > 0) {
		const reason = (['unusable', 'changed'] as const).find((one) =>
			asks.some(({ reason }) => reason === one)
		);
		throw new Stop(reason ?? 'confirm', { asks });
	}
	if (isNew) throw new Stop('new');
}

// The provisioner has the key of the organisation, and gets no other. The server wants all
// of them, so nobody can be left out.
async function checkServices(
	{ pass, org }: Place,
	grants: { granteeType: string; granteeId: string }[]
): Promise<void> {
	const ids = grants
		.filter(({ granteeType }) => granteeType === 'member')
		.map(({ granteeId }) => granteeId);
	if (ids.every((id) => id === org.memberId)) return;
	const path = `orgs/${inUrl(org.id)}/members`;
	const members = await pass.ask('GET', path, undefined, isMembers);
	if (members.some(({ id, service }) => service && ids.includes(id)))
		throw new Stop('refused');
}

const asMembers = (
	list: { memberId: string; keyId: number; publicKey: string }[],
	needsClick = false
): Recipient[] =>
	list.map(({ memberId, ...key }) => ({
		...{ ...key, subject: memberId, needsClick },
	}));

// The org key only counts as long as its pin does
const orgRecipient = (org: OrgDto): Recipient[] =>
	org.orgKey ? [{ ...org.orgKey, subject: ORG, needsClick: true }] : [];

// A key pair which this device has opened from somebody it trusts, and only if the
// server means the same one
function pairOf(
	pair: KeyPair | null | undefined,
	{ publicKey }: { publicKey: string },
	id: string
): KeyPair {
	if (!pair) throw new Stop('closed', { ids: [id] });
	if (pair.publicKey !== publicKey) throw new Stop('behind');
	return pair;
}

// Whether a wrap opens with the key it is for, whoever has sealed it
const opens = (opening: Promise<unknown>): Promise<boolean> =>
	opening.then(
		() => true,
		(error: unknown) => {
			if (error instanceof CoreError) return false;
			throw error;
		}
	);

// A wrap which does not open is of no use to anybody, and whoever has planted it could
// stop all others with it. So the server hears `null` for it, and drops it. Not before the
// key of the organisation is confirmed: it could be one which only the server has.
function giveUp(place: Place, type: 'member' | 'team' | 'org'): null {
	if (type === 'org') check(place, orgRecipient(place.org));
	return null;
}

const ownOrgWrap = (
	{ org, known: { key: me } }: Place,
	{ keyId, publicKey, from, wrap }: Sent & PublicKey
) =>
	opens(
		openOrgKey(
			...([org.id, keyId, org.memberId, wrap] as const),
			...([me, from, publicKey] as const)
		)
	);

// Whether the own wrap of the org key is such a one. Nobody else gives this person another
// one while it is there, and if nobody else has the key, nobody can replace it. A new own
// key ends that.
export async function lacksOrgKey(
	org: OrgDto,
	known: Known,
	keys: Keys
): Promise<boolean> {
	const { orgKey } = org;
	if (!orgKey?.own || keys.org) return false;
	if (checkPin(known.pins, ORG, orgKey) !== 'same') return false;
	return !(await ownOrgWrap({ org, known } as Place, {
		...orgKey,
		...orgKey.own,
	}));
}

const teamPair = ({ keys }: Place, id: string) =>
	keys.teams.get(id) ?? keys.forOrg.get(id);

interface OldVault extends Sent {
	vaultId: string;
	keyVersion: number;
	lineage?: string;
	proof?: string;
}

// What to ask the user about a vault key which is not used until then
export function askForKey(
	{ anchors, strangers }: Known,
	id: string
): Pick<OrgWarning, 'reason' | 'vault' | 'sent'> | undefined {
	const shown = anchors.refused.get(id);
	const stranger = strangers.vaults.get(id);
	if (shown) {
		const { isOlder, version, hash } = shown;
		const reason = isOlder ? 'vaultOlder' : 'vaultKey';
		return { reason, vault: { id, version, hash } };
	}
	if (!stranger) return undefined;
	const { version, hash, sent } = stranger;
	return { reason: 'stranger', vault: { id, version, hash }, sent };
}

export function askForTeam(
	{ strangers }: Known,
	{ teams }: OrgDto,
	id: string
): Pick<OrgWarning, 'reason' | 'team' | 'sent'> | undefined {
	const sent = strangers.teams.get(id);
	const key = teams?.find((team) => team.id === id)?.key;
	if (!sent || !key) return undefined;
	const { keyId, publicKey } = key;
	return { reason: 'stranger', team: { id, keyId, publicKey }, sent };
}

// The key `id` does not open here, and perhaps the user can settle why
const notOpen = (
	{ org }: Place,
	id: string,
	ask: Omit<OrgWarning, 'org'> | undefined
) =>
	new Stop(ask?.reason === 'stranger' ? 'stranger' : 'closed', {
		ids: [id],
		...(ask && { asks: [{ org: org.id, ...ask }] }),
	});

// `null`: the wrap does not open. Everything else which is wrong with it ends the renewal.
async function openOld(
	place: Place,
	{ vaultId, keyVersion: version, ...sent }: OldVault,
	old: KeyPair
) {
	const { pass, org, known, keys } = place;
	const vault = pass.vaults.get(vaultId);
	if (vault && vault.version !== version) throw new Stop('behind');
	// The other way also for one which this person does not see
	const found =
		(vault && (await openShared(vaultId, vault, known, keys))) ||
		(await openWrap(vaultId, { ...sent, version }, old, known));
	if (!found) {
		const ask = askForKey(known, vaultId);
		const { from, wrap: key } = sent;
		const opening = openVaultKey(vaultId, { from, key, version }, old);
		if (!ask && !(await opens(opening))) return null;
		throw notOpen(place, vaultId, ask);
	}
	if (!(await saveAnchors(pass.opened, org.id, known)))
		throw new Stop('behind');
	return found;
}

interface VaultKey {
	id: string;
	version: number;
	key: CryptoKey;
}

// What the proof of a grant names; `undefined`: nobody with the vault key has given it
const named = async (
	{ id, version, key }: VaultKey,
	type: 'member' | 'team',
	grantee: string,
	proof = ''
) =>
	openProof(id, version, key, { type, id: grantee }, proof).catch(
		() => undefined
	);

// The same vault keys for the new key `to` of a recipient who has them with `old`. With
// new proofs if that is the member `id`: they name the key.
const sealVaults = (
	place: Place,
	list: OldVault[],
	type: 'member' | 'team' | 'org',
	old: KeyPair,
	sender: KeyPair,
	to: string,
	id?: string
) =>
	Promise.all(
		list.map(async (one) => {
			const { vaultId, keyVersion } = one;
			const found = await openOld(place, one, old);
			const basis = { vaultId, keyVersion, from: sender.publicKey };
			if (!found) return { ...basis, wrap: giveUp(place, type) };
			const { key, raw } = found;
			const member = id && { type: 'member' as const, id, publicKey: to };
			return {
				...basis,
				wrap: await wrapVaultKey(
					...([vaultId, keyVersion, raw, sender, to] as const)
				),
				...(member && {
					proof: await proveGrant(vaultId, keyVersion, key, member),
				}),
			};
		})
	);

const sealTeams = (
	place: Place,
	list: (Sent & { teamId: string; keyId: number; publicKey: string })[],
	grantee: { type: 'member' | 'org'; id: string },
	old: KeyPair,
	sender: KeyPair,
	to: string
) =>
	Promise.all(
		list.map(async ({ teamId, keyId, publicKey, from, wrap }) => {
			const pair = teamPair(place, teamId);
			const basis = { teamId, keyId, from: sender.publicKey };
			if (!pair) {
				const now = place.org.teams?.find(({ id }) => id === teamId);
				if (now?.key?.publicKey !== publicKey) throw new Stop('behind');
				const opening = openTeamKey(
					...([teamId, keyId, grantee, wrap, old] as const),
					...([from, publicKey] as const)
				);
				if (!(await opens(opening)))
					return { ...basis, wrap: giveUp(place, grantee.type) };
				const ask = askForTeam(place.known, place.org, teamId);
				if (ask) throw notOpen(place, teamId, ask);
			}
			const team = pairOf(pair, { publicKey }, teamId);
			return {
				...basis,
				wrap: await wrapTeamKey(
					...([teamId, keyId, grantee, team, sender, to] as const)
				),
			};
		})
	);

// Sealed by the key which `subject` had until now
const vouchFor = (
	{ org }: Place,
	subject: string,
	{ keyId, publicKey }: { keyId: number; publicKey: string },
	old: KeyPair,
	list: { memberId: string; keyId: number; publicKey: string }[]
) =>
	Promise.all(
		list.map(async (to) => ({
			...{ memberId: to.memberId, keyId: to.keyId },
			wrap: await vouch(
				...([org.id, subject, keyId, publicKey, old, to] as const)
			),
		}))
	);

async function renewOwn(place: Place): Promise<void> {
	const { pass, org, known, keys } = place;
	const { key: old, pins, userId } = known;
	// With an empty list another device of the person would stop at the new key. As long
	// as nobody else has a key, there is nobody to be safe from.
	if (Object.keys(pins).length === 0) throw new Stop('order');
	const path = `orgs/${inUrl(org.id)}/membership-key/renew`;
	const set = await pass.ask('GET', path, undefined, isMembershipKeySet);
	// Exactly the next one: with a later one the wraps are for a key which is not here, and
	// none of them opens
	const next = org.nextKeyId ?? known.own.keyId + 1;
	if (set.keyId !== next || !set.org !== !org.orgKey?.own)
		throw new Stop('behind');
	check(place, asMembers(set.vouches));
	const { record, key } = await createMembershipKey(
		...([userId, org.id, pass.opened.userKey, set.keyId] as const)
	);
	const { publicKey } = record;
	const forOrg = async (sent: Sent & PublicKey) => {
		const { keyId, publicKey: orgPublicKey } = sent;
		if (org.orgKey?.publicKey !== orgPublicKey) throw new Stop('behind');
		if (!keys.org && !(await ownOrgWrap(place, sent)))
			return { keyId, from: publicKey, wrap: giveUp(place, 'org') };
		const pair = pairOf(keys.org, { publicKey: orgPublicKey }, org.id);
		const wrap = await wrapOrgKey(
			...([org.id, keyId, org.memberId, pair, key, publicKey] as const)
		);
		return { keyId, from: publicKey, wrap };
	};
	const me = { type: 'member', id: org.memberId } as const;
	await send(pass, path, {
		...record,
		pinsRevision: org.pinsRevision ?? 0,
		pins: await sealPins(userId, org.id, pins, key),
		...(set.org && { org: await forOrg(set.org) }),
		teams: await sealTeams(place, set.teams, me, old, key, publicKey),
		vaults: await sealVaults(
			...([place, set.vaults, 'member', old, key] as const),
			...([publicKey, me.id] as const)
		),
		vouches: await vouchFor(place, org.memberId, record, old, set.vouches),
	});
}

// Nobody replaces the key here. The pin of this device follows by itself: see
// `openKnown`.
async function renewOrg(place: Place): Promise<void> {
	const { pass, org, known, keys } = place;
	const { key: me } = known;
	// Not `current`: the build would take that for the one of `itemStore.ts`, and import it
	// here, in a circle
	const { keyId: oldKeyId } = org.orgKey!;
	const old = keys.org!;
	const path = `orgs/${inUrl(org.id)}/keys/renew`;
	const set = await pass.ask('GET', path, undefined, isOrgKeySet);
	const { keyId, recoveries } = set;
	if (
		keyId !== oldKeyId + 1 ||
		!set.grants.some(({ memberId }) => memberId === org.memberId)
	)
		throw new Stop('behind');
	check(place, [
		...asMembers(set.grants, true),
		...asMembers(set.vouches),
		...asMembers(recoveries),
	]);
	const pair = await createOrgKey();
	const { publicKey } = pair;
	const asOrg = { type: 'org', id: org.id } as const;
	await send(pass, path, {
		...{ keyId, publicKey },
		grants: await Promise.all(
			set.grants.map(async ({ memberId, keyId: own, publicKey: to }) => ({
				...{ memberId, keyId: own, from: me.publicKey },
				wrap: await wrapOrgKey(
					...([org.id, keyId, memberId, pair, me, to] as const)
				),
			}))
		),
		teams: await sealTeams(place, set.teams, asOrg, old, me, publicKey),
		vaults: await sealVaults(place, set.vaults, 'org', old, me, publicKey),
		vouches: await vouchFor(
			place,
			ORG,
			{ keyId, publicKey },
			old,
			set.vouches
		),
		recoveries: await Promise.all(
			recoveries.map(
				async ({ memberId, keyId: of, publicKey: by, wrap }) => {
					const found = await openRecovery(
						...([
							org.id,
							oldKeyId,
							memberId,
							of,
							wrap,
							old,
							by,
						] as const)
					).catch(() => null);
					return {
						...{ memberId, keyId: of },
						wrap:
							found &&
							(await wrapRecovery(
								...([org.id, keyId, memberId, of] as const),
								...([found, publicKey] as const)
							)),
					};
				}
			)
		),
	});
}

async function renewTeam(place: Place, id: string): Promise<void> {
	const { pass, org, known } = place;
	const { key: me } = known;
	const team = org.teams!.find((one) => one.id === id)!;
	const old = teamPair(place, id)!;
	const path = `teams/${inUrl(id)}/keys/renew`;
	const set = await pass.ask('GET', path, undefined, isTeamKeySet);
	const { keyId } = set;
	if (keyId !== team.key!.keyId + 1) throw new Stop('behind');
	// As in `renewVault`. The server wants all of them, so none can be left out.
	const checkWithdrawn = async () => {
		const from = await readWithdrawn(pass.opened, org.id, known);
		const ids = set.vaults
			.map(({ vaultId }) => vaultId)
			.filter((vault) => from(vault).includes(`team:${id}`));
		if (ids.length > 0) throw new Stop('withdrawn', { ids });
	};
	await checkWithdrawn();
	check(place, set.grants.map(recipientOf(org)));
	await checkServices(place, set.grants);
	// Whoever has the new key of the team opens all of these
	const unproven: string[] = [];
	for (const one of set.vaults) {
		const { vaultId, keyVersion: version, proof } = one;
		const found = await openOld(place, one, old);
		// It gives nobody anything
		if (!found) continue;
		const vault = { id: vaultId, version, key: found.key };
		if ((await named(vault, 'team', id, proof)) === undefined)
			unproven.push(vaultId);
	}
	if (unproven.length > 0) throw new Stop('unproven', { ids: unproven });
	const pair = await createTeamKey();
	const { publicKey } = pair;
	const body = {
		...{ keyId, publicKey },
		grants: await Promise.all(
			set.grants.map(async (to) => {
				const { granteeType, granteeId } = to;
				const grantee = {
					type: granteeType as 'member',
					id: granteeId,
				};
				return {
					...{ granteeType, granteeId, keyId: to.keyId },
					from: me.publicKey,
					wrap: await wrapTeamKey(
						...([id, keyId, grantee, pair, me] as const),
						to.publicKey
					),
				};
			})
		),
		vaults: await sealVaults(place, set.vaults, 'team', old, me, publicKey),
	};
	await checkWithdrawn();
	await send(pass, path, body);
}

const recipientOf =
	({ id }: OrgDto) =>
	(one: {
		granteeType: string;
		granteeId: string;
		keyId: number;
		publicKey: string;
	}): Recipient => {
		const { granteeType, granteeId, keyId, publicKey } = one;
		if (granteeType === 'member')
			return { subject: granteeId, keyId, publicKey };
		if (granteeType !== 'org' || granteeId !== id) throw new Stop('behind');
		return { subject: ORG, keyId, publicKey, needsClick: true };
	};

// The answers of the crypto alone leave no gap for clicks and drawing. No timer: in a
// tab in the background each would take a second or more.
const letOthersRun = () =>
	new Promise<void>((done) => {
		const { port1, port2 } = new MessageChannel();
		port1.onmessage = () => {
			port1.close();
			done();
		};
		port2.postMessage(null);
	});

// Only the item keys are sealed anew: the server has the contents. What waits here
// follows in `sealWaiting`.
async function renewVault(place: Place, id: string): Promise<void> {
	const { pass, org, known, keys } = place;
	const { key: me } = known;
	const { ask, isOpen, onProgress, replica } = pass;
	// Of the last finished sync: nothing between two pages of one is ever stored
	const base = replica.vaults.get(id);
	const old = await openShared(id, pass.vaults.get(id)!, known, keys);
	if (!base || !old) throw notOpen(place, id, askForKey(known, id));
	const path = `vaults/${inUrl(id)}/renew`;
	const { version, grants } = await ask('GET', path, undefined, isVaultSet);
	if (version !== old.version + 1) throw new Stop('behind');
	// The user can take the vault away from somebody while this is under way
	const checkWithdrawn = async () => {
		const gone = (await readWithdrawn(pass.opened, org.id, known))(id);
		const ids = grants
			.map(({ granteeType, granteeId }) => `${granteeType}:${granteeId}`)
			.filter((grantee) => gone.includes(grantee));
		if (ids.length > 0) throw new Stop('withdrawn', { ids });
	};
	await checkWithdrawn();
	const recipients: Recipient[] = [];
	const unproven: string[] = [];
	for (const one of grants) {
		const { granteeType: type, granteeId, proof } = one;
		// It has the key of the vault, so a server can not name just anybody
		const name =
			type === 'org'
				? undefined
				: await named({ id, ...old }, type, granteeId, proof);
		if (type === 'team') {
			// A team has no pin. It counts if this device can open its key.
			const pair = teamPair(place, granteeId);
			if (!pair) throw new Stop('right');
			pairOf(pair, one, granteeId);
			if (name === undefined) unproven.push(granteeId);
			continue;
		}
		const recipient = recipientOf(org)(one);
		const isProven =
			name !== undefined && cameFrom(known.pins, granteeId, name);
		recipients.push(
			type === 'member'
				? { ...recipient, needsClick: !isProven }
				: recipient
		);
	}
	if (unproven.length > 0) throw new Stop('unproven', { ids: unproven });
	check(place, recipients);
	await checkServices(place, grants);

	const { key, raw } = await createSharedVault(old.name, id);
	const from = { vault: id, version: old.version, key: old.key };
	const to = { vault: id, version, key };
	const entries = [...entriesOf(replica, id)];
	const items: { id: string; k: string }[] = [];
	const closed: string[] = [];
	onProgress(id, 0, entries.length);
	for (let start = 0; start < entries.length; start += PORTION) {
		if (!isOpen()) throw new StorageError('locked');
		await Promise.all(
			entries.slice(start, start + PORTION).map(async ([item, { k }]) =>
				rewrapItemKey(item, k!, from, to).then(
					(k) => items.push({ id: item, k }),
					() => closed.push(item)
				)
			)
		);
		onProgress(
			id,
			Math.min(start + PORTION, entries.length),
			entries.length
		);
		await letOthersRun();
	}
	if (closed.length > 0)
		throw new Stop('items', { ids: closed.slice(0, MAX_IDS) });
	const { version: before, raw: used } = old;
	const lineage = {
		...known.anchors.now.get(id)!.lineage,
		[before]: await hashVaultKey(id, before, used),
	};
	const body = {
		...{ epoch: base.epoch, seq: base.seq, version, items },
		lineage: await sealLineage(id, version, key, lineage),
		name: await sealVaultName(id, version, key, old.name),
		grants: await Promise.all(
			grants.map(
				async ({ granteeType, granteeId, keyId, publicKey }) => ({
					...{ granteeType, granteeId, keyId, from: me.publicKey },
					wrap: await wrapVaultKey(id, version, raw, me, publicKey),
					...(granteeType !== 'org' && {
						proof: await proveGrant(id, version, key, {
							...{ type: granteeType, id: granteeId, publicKey },
						}),
					}),
				})
			)
		),
	};
	await checkWithdrawn();
	await send(pass, path, body, VAULT_TIMEOUT);
}

// Why this device does not even ask
function hindrance(place: Place, { kind, id }: StaleKey): Stop | undefined {
	const { pass, org, known, keys } = place;
	const isManager = org.role !== 'member';
	const ask = kind === 'team' && askForTeam(known, org, id);
	if (isManager && ask) return notOpen(place, id, ask);
	const mayNot =
		kind === 'org'
			? !isManager || !org.orgKey?.own
			: kind === 'team'
				? !isManager || !teamPair(place, id)
				: kind === 'vault' && pass.vaults.get(id)?.right !== 'manage';
	if (mayNot) return new Stop('right');
	const isClosed = kind === 'org' && !keys.org;
	if (
		!isClosed &&
		((kind !== 'team' && kind !== 'vault') || !org.adminsSeeAll)
	)
		return undefined;
	// The org gets nearly all of them: one question before a request for each. And its own
	// key can be closed only because the user has not compared it yet.
	try {
		check(place, orgRecipient(org));
	} catch (error) {
		if (error instanceof Stop) return error;
		throw error;
	}
	return isClosed ? new Stop('closed', { ids: [id] }) : undefined;
}

// What it depends on whether another try can end otherwise. At the latest the next day:
// a sync does not show all of it.
function stateOf(
	{ pass, org, known }: Place,
	{ kind, id, ids = [] }: StaleKey
): string {
	const { key, orgKey, pinsRevision, teamsRevision, vouches } = org;
	const vaults = kind === 'vault' ? [id] : ids;
	return JSON.stringify([
		...[key?.publicKey, orgKey?.publicKey, orgKey?.stale, vouches],
		...[pinsRevision, teamsRevision, known.taken?.length],
		...vaults.map((one) => {
			const { seq, epoch } = pass.replica.vaults.get(one) ?? {};
			const { hash, withdrawn } = known.anchors.now.get(one) ?? {};
			return [seq, epoch, hash, withdrawn];
		}),
		Math.floor(Date.now() / DAY),
	]);
}

// Renews the first kind of key in `stale` (see `staleIn`) which can be, for one
// organisation; what is renewed leaves the list, and `pass.hasChanged` says that a sync
// has to follow: the next pass goes on from what the server has then. Call it in the
// lock of the pass, with everything stored which that has changed.
export async function renewStale(
	pass: RenewalPass,
	org: OrgDto,
	known: Known,
	keys: Keys,
	stale: StaleKey[],
	warn: (warning: OrgWarning) => void
): Promise<void> {
	const place = { pass, org, known, keys };
	// What was answered since is no question any more
	const isOpenAsk = (ask: OrgWarning) => {
		const { member = ORG, reason, key, vault, sent } = ask;
		if (sent) return !known.taken?.includes(sent.wrap);
		return vault
			? known.anchors.now.get(vault.id)?.hash !== vault.hash
			: reason === 'confirm'
				? !isConfirmed(known.pins, member)
				: checkPin(known.pins, member, key!) !== 'same';
	};
	const rewarn = ({ asks = [] }: StaleKey) =>
		asks.filter(isOpenAsk).forEach(warn);
	// Something was sent already, so what is known here is not what the server has
	if (pass.hasChanged) return stale.forEach(rewarn);
	let kind: StaleKey['kind'] | undefined;
	for (const one of [...stale]) {
		// The kind before was renewed
		if (pass.hasChanged && one.kind !== kind) return;
		const isBlocked =
			(kind === 'own' || kind === 'org') && one.kind !== kind;
		if (!isBlocked) ({ kind } = one);
		// `isFinal`: until something changes
		const wait = (reason: WaitReason, more = {}, isFinal = false) => {
			delete one.ids;
			delete one.asks;
			delete one.seen;
			delete one.until;
			if (reason !== 'failed') delete one.fails;
			Object.assign(one, { reason, ...more });
			if (isFinal) one.seen = stateOf(place, one);
			rewarn(one);
		};
		const stop = isBlocked ? new Stop('order') : hindrance(place, one);
		if (stop) {
			wait(stop.reason as WaitReason, stop.more);
			continue;
		}
		if (one.seen === stateOf(place, one) || (one.until ?? 0) > Date.now()) {
			rewarn(one);
			continue;
		}
		if (pass.left === 0) {
			pass.hasChanged = true;
			return;
		}
		pass.left--;
		const name = `${one.kind}:${one.id}`;
		const tries = (pass.tries.get(name) ?? 0) + 1;
		pass.tries.set(name, tries);
		// Another sync can help, but not forever
		const again = (reason: WaitReason, more = {}) => {
			if (tries >= MAX_TRIES) return wait(reason, more, true);
			pass.hasChanged = true;
		};
		const fail = () => {
			const fails = (one.fails ?? 0) + 1;
			const until = Date.now() + Math.min(PAUSE * 2 ** (fails - 1), DAY);
			wait('failed', { fails, until });
		};
		try {
			if (one.kind === 'own') await renewOwn(place);
			else if (one.kind === 'org') await renewOrg(place);
			else if (one.kind === 'team') await renewTeam(place, one.id);
			else await renewVault(place, one.id);
			pass.hasChanged = true;
			stale.splice(stale.indexOf(one), 1);
		} catch (error) {
			if (error instanceof Stop) {
				const { reason, more } = error;
				if (reason === 'behind') again('refused');
				else if (reason === 'failed') fail();
				else if (reason === 'new') {
					again('refused');
					return;
				}
				// Perhaps a vouch is on its way
				else if (reason === 'changed' && tries === 1)
					pass.hasChanged = true;
				// Nothing here shows that the person has gone, or has another one
				else wait(reason, more, reason !== 'unusable');
			} else if (error instanceof ApiError && error.code === 'RL') {
				wait('limit');
				pass.isOver = true;
				return;
			} else if (error instanceof Unreachable) {
				// To the `GET`. The pass only ends if the server is gone.
				await pass.ask('GET', 'instance');
				fail();
			} else if (
				error instanceof ApiError &&
				(error.status >= 500 || error.code === INVALID)
			)
				fail();
			else if (!isRefusal(error)) {
				if (error instanceof ApiError || error instanceof StorageError)
					throw error;
				// Nothing was stored: the other keys do not wait for this one
				report(error);
				fail();
			}
			// A vouch for the old own key has come since
			else if (error.code === 'R-ORD' && one.kind === 'own')
				again('order');
			else if (BEHIND.includes(error.code)) again('refused');
			else wait(error.code === 'R-ORD' ? 'order' : 'refused', {}, true);
		}
	}
}

// The vault key of an earlier grant, over the keys of its time. It needs no pin: only
// what this device has sealed itself is opened with it, and nothing is sealed with it.
async function openKept(
	vault: string,
	{ org, memberId = '', member, group, via, team = '', ...grant }: OldGrant,
	{ userId, own: now, key: me }: Known,
	{ userKey }: Opened
) {
	// After a recovery the wrap of that time does not open any more
	const own =
		member!.publicKey === now.publicKey
			? me
			: await openMembershipKey(userId, org, member!, userKey);
	const pair = async () => {
		const { keyId, publicKey, wrap, from } = group!;
		return via === 'org'
			? openOrgKey(
					...([org, keyId, memberId, wrap] as const),
					...([own, from, publicKey] as const)
				)
			: openTeamKey(
					...([
						team,
						keyId,
						{ type: 'member', id: memberId },
					] as const),
					...([wrap, own, from, publicKey] as const)
				);
	};
	const recipient = via === 'member' ? own : await pair();
	const { key } = await openVaultKey(vault, grant, recipient);
	return { vault, version: grant.version, key };
}

// Changes which wait, sealed with a vault key that was renewed since: entries and names
// of vaults. Afterwards the next sync sends them. Without the network.
// shortcut: one write for each, which reads the whole copy: slow with thousands of them
export async function sealWaiting(
	{ opened, isOpen, replica, vaults }: RenewalPass,
	org: OrgDto,
	known: Known,
	keys: Keys
): Promise<boolean> {
	const { records, marks, kept } = replica;
	const store = createReplicaStore();
	const nameOf = (key: string) => key.slice(VAULT.length);
	const renamed = [...marks.keys()].filter(
		(key) =>
			key.startsWith(VAULT) &&
			vaults.get(nameOf(key))?.org === org.id &&
			marks.get(key)!.theirs?.record &&
			!marks.get(key)!.theirs!.server
	);
	const waiting = [...toSeal(replica), ...renamed];
	const old = new Map<string, ReturnType<typeof openKept>>();
	let hasSealed = false;
	for (const key of waiting) {
		if (!isOpen()) throw new StorageError('locked');
		const record = records.get(key);
		const mark = marks.get(key)!;
		if (!record) continue;
		const isName = key.startsWith(VAULT);
		const id = isName ? nameOf(key) : record.v!;
		const vault = vaults.get(id);
		if (vault?.org !== org.id) continue;
		const now = await openShared(id, vault, known, keys);
		const kv = isName ? record.nameVersion : record.kv;
		const grant = kept.get(id)?.grants.find((one) => one.kv === kv);
		if (!now || !grant) continue;
		const name = `${id}:${kv}`;
		if (!old.has(name)) old.set(name, openKept(id, grant, known, opened));
		const to = { vault: id, version: now.version, key: now.key };
		// Renamed elsewhere, too: a question for the user, for which both have to open
		let isAsked = false;
		const seal = async (): Promise<StoredRecord> => {
			const from = await old.get(name)!;
			if (!isName) {
				const item = key.slice(ITEM.length);
				const k = await rewrapItemKey(item, record.k!, from, to);
				return { ...record, k, kv: now.version };
			}
			const open = ({ name }: StoredRecord) =>
				openVaultName(id, from.version, from.key, name!);
			const mine = await open(record);
			isAsked =
				!!mark.theirs &&
				(!mark.base || (await open(mark.base)) !== now.name);
			const next = {
				...((!isAsked && mark.theirs?.record) || record),
				name: await sealVaultName(id, now.version, now.key, mine),
			};
			delete next.nameVersion;
			return next;
		};
		// What does not open waits on as it is
		const next = await seal().catch(() => null);
		if (!next) continue;
		const seen = { record, mark };
		const write = mark.theirs && !isAsked ? writeMerge : writeSealed;
		hasSealed =
			(await write(store, key, seen, next, vault.key)) || hasSealed;
	}
	return hasSealed;
}
