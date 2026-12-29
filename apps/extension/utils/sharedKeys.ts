// Opens vaults of organisations: from the user key over the own membership key to
// the key of a team or the organisation, and with these the key of the vault. What
// is opened stays in memory only and is opened anew each time, as with private
// vaults: without the user key nothing is left.
import {
	ApiError,
	INVALID,
	Unreachable,
	ORG,
	cameFrom,
	checkPin,
	isConfirmed,
	isDisputed,
	isPinned,
	laterPins,
	mergePins,
	movedPin,
	trustedKey,
	type OrgDto,
	type Sides,
	type Unsent,
} from '@wirelock/client';
import {
	hashVaultKey,
	isUsable,
	openAnchors,
	openMembershipKey,
	openOrgKey,
	openPins,
	openReleased,
	openTeamKey,
	openVaultKey,
	openVaultName,
	sealAnchors,
	sealPins,
	type KeyPair,
	type Pins,
	type UserKey,
} from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import {
	admit,
	isSameAnchor,
	nameAnchor,
	type KnownAnchors,
	type ShownKey,
} from './anchors';
import { StorageError, type AnyVault } from './records';
import { report } from './report';
import type { request } from './server';
import { copyAccountId } from './serverArea';
import { withAnchorsLock, withItemsLock } from './vault';

export const ORGS = 'srv:orgs';
// By organisation. Nothing in it is readable without the user key, but ids.
export const ORG_KEYS = 'srv:orgKeys';
// By organisation, too: `AnchorStore`
export const VAULT_KEYS = 'srv:vaultKeys';

// The own membership key as the server has it: `wrap` opens with the user key. `from`: the
// key of the organisation which has sealed it after a recovery, and which counts here
export type OwnRecord = Pick<
	NonNullable<OrgDto['key']>,
	'keyId' | 'publicKey' | 'wrap' | 'from'
>;

// Stays when the organisation is missing in a list: only `removeCopy` ends it. Else
// a server could make this device forget its pins.
export interface OrgState {
	// Of the login, on the server: the membership key is bound to it
	userId: string;
	// The own key which was in use here last, and the pins sealed to it. Both are
	// missing before the first one.
	own?: OwnRecord;
	pins?: string;
	// The public key which this device has made since. The server may have it, or may
	// have taken that of another device.
	made?: string;
	// The user knows that `own` is gone from the server
	isGone?: true;
	// The key of the organisation from which the user takes `own` after a recovery
	released?: string;
	// Of the list on the server which is in `pins`
	revision?: number;
	unsent: Unsent;
	sides: Sides;
	// Members who are owner or admin, as the list said last
	managers: string[];
	// Wraps which were here already when their sender got another key: they stay
	// open until somebody renews them
	former: string[];
	// Wraps which the user has taken from somebody whom this device does not know. Only
	// these, byte for byte: their sender is not trusted with anything else.
	// shortcut: never cleared, matters only with thousands of such clicks
	taken?: string[];
}

export const newState = (userId: string): OrgState => ({
	userId,
	...{ unsent: {}, sides: {}, managers: [], former: [] },
});

export interface Known extends Omit<
	OrgState,
	'pins' | 'own' | 'made' | 'isGone' | 'released'
> {
	own: OwnRecord;
	key: KeyPair;
	pins: Pins;
	anchors: KnownAnchors;
	// What opens, but comes from somebody unknown here, by id
	strangers: { vaults: Map<string, Stranger>; teams: Map<string, Sent> };
	// Vaults whose key was accepted, but does not open their name
	wrong: Set<string>;
	// Keys of members which are not the pinned ones: each has a warning of its own
	disputed: Set<string>;
}

// `name`: what the sender has called the vault, if it opens
export type Stranger = ShownKey & { sent: Sent; name?: string };

// The vault keys which this device has accepted, sealed to the own key `own`, which may
// have got a successor since. `ids`: of the vaults in it. If it does not open, they still
// count as known, so that no other key passes for the first one.
interface AnchorStore {
	own: OwnRecord;
	ids: string[];
	sealed: string;
}

export interface Sent {
	from: string;
	wrap: string;
}

// The server does not take this one; anything else ends the pass
export const isRefusal = (error: unknown): error is ApiError =>
	error instanceof ApiError &&
	error.status < 500 &&
	!['A-UA', 'RL', INVALID].includes(error.code);

// The server can have done it all the same
export const isLost = (error: unknown): boolean =>
	error instanceof Unreachable ||
	(error instanceof ApiError &&
		(error.status >= 500 || error.code === INVALID));

// A request with the login whose copy is here
export type Ask = <T = unknown>(
	method: Parameters<typeof request>[0],
	path: string,
	body?: object,
	check?: (answer: unknown) => answer is T,
	// Of milliseconds, for a large body
	timeout?: number
) => Promise<T>;

const local = () => browser.storage.local;

export async function readOrgs(): Promise<{
	orgs: OrgDto[];
	states: Map<string, OrgState>;
}> {
	const stored = await local().get<Record<string, unknown>>([ORGS, ORG_KEYS]);
	/* eslint-disable security/detect-object-injection -- constant keys */
	return {
		orgs: (stored[ORGS] ?? []) as OrgDto[],
		states: new Map(
			Object.entries((stored[ORG_KEYS] ?? {}) as Record<string, OrgState>)
		),
	};
	/* eslint-enable security/detect-object-injection */
}

// Only as long as the copy is here: `removeCopy` must not be undone
export const writeBeside = (
	{ accountId }: Opened,
	data: () => Promise<Record<string, unknown>>
): Promise<void> =>
	withItemsLock(async () => {
		if ((await copyAccountId()) !== accountId)
			throw new StorageError('locked');
		await local().set(await data());
	});

export const saveState = (
	opened: Opened,
	id: string,
	state: OrgState
): Promise<void> =>
	writeBeside(opened, async () => {
		const { states } = await readOrgs();
		states.set(id, state);
		return { [ORG_KEYS]: Object.fromEntries(states) };
	});

export async function saveKnown(
	opened: Opened,
	{ id }: OrgDto,
	{ key, pins, ...known }: Known
): Promise<string> {
	const { userId, own, revision, unsent, sides, managers } = known;
	const { former, taken } = known;
	const sealed = await sealPins(userId, id, pins, key);
	await saveState(opened, id, {
		...{ userId, own, pins: sealed, revision },
		...{ unsent, sides, managers, former },
		...(taken && { taken }),
	});
	return sealed;
}

// All of `org` which somebody has sealed for this person, but the org key
export const wrapsOf = (org: OrgDto, vaults: Map<string, AnyVault>): Sent[] =>
	[
		...(org.teams ?? []).flatMap((team) => [team.own, team.org]),
		...[...vaults.values()]
			// A closed one has none
			.filter((vault) => vault.org === org.id && vault.key !== '')
			.map(({ from = '', key }) => ({ from, wrap: key })),
	].filter((sent) => sent !== null);

// What `subject` has sealed with the key `publicKey`, which they had, stays open as
// far as it is here already
export function keepOpen(
	{ former, managers }: Pick<OrgState, 'former' | 'managers'>,
	subject: string,
	publicKey: string,
	org: OrgDto,
	vaults: Map<string, AnyVault>
): void {
	const own = managers.includes(subject) ? org.orgKey?.own : null;
	for (const { from, wrap } of [
		...wrapsOf(org, vaults),
		...(own ? [own] : []),
	])
		if (from === publicKey && !former.includes(wrap)) former.push(wrap);
}

// Of a member, or of the organisation
export interface PublicKey {
	keyId: number;
	publicKey: string;
}

export function movePin(
	known: Known,
	subject: string,
	{ keyId, publicKey }: PublicKey,
	how: 'moved' | 'accepted',
	org: OrgDto,
	vaults: Map<string, AnyVault>
): void {
	// Not even with a click: nothing could be sealed to it
	if (!isUsable(publicKey)) return;
	const { pins, unsent } = known;
	const old = new Map(Object.entries(pins)).get(subject);
	const sides = new Map(Object.entries(known.sides));
	const next = {
		...{ keyId, publicKey },
		...(how === 'accepted' && { confirmed: true as const }),
	};
	if (old && old.publicKey !== publicKey)
		keepOpen(known, subject, trustedKey(old), org, vaults);
	Reflect.set(
		...([pins, subject] as const),
		old ? movedPin(old, next, sides.get(subject)) : next
	);
	sides.delete(subject);
	known.sides = Object.fromEntries(sides);
	Reflect.set(unsent, subject, how);
}

// Whether the key is the pinned one. The first one is remembered.
export function look(
	{ pins, unsent }: Known,
	subject: string,
	{ keyId, publicKey }: PublicKey
): boolean {
	const found = checkPin(pins, subject, { keyId, publicKey });
	if (found === 'new') {
		Reflect.set(pins, subject, { keyId, publicKey });
		Reflect.set(unsent, subject, 'seen');
	}
	return found === 'new' || found === 'same';
}

// Opens a membership key of one's own with the user key it is sealed to. With `from`,
// somebody else has sealed it after a recovery, with the org key: whether that is the known
// one is up to `openKnown`.
export const openOwn = (
	id: string,
	{ keyId, publicKey, wrap, from }: OwnRecord,
	userId: string,
	userKey: UserKey
): Promise<KeyPair | null> =>
	(from === undefined
		? openMembershipKey(userId, id, { keyId, publicKey, wrap }, userKey)
		: openReleased(
				...([
					userId,
					id,
					keyId,
					wrap,
					userKey,
					from,
					publicKey,
				] as const)
			)
	).catch(() => null);

const readStores = async () =>
	(Reflect.get(await local().get(VAULT_KEYS), VAULT_KEYS) ?? {}) as Record<
		string,
		AnchorStore
	>;

async function readAnchors(
	id: string,
	{ userId, own, key }: Pick<Known, 'userId' | 'own' | 'key'>,
	opened: Opened
): Promise<{ all: Record<string, AnchorStore>; now: KnownAnchors['now'] }> {
	const all = await readStores();
	const store = new Map(Object.entries(all)).get(id);
	if (!store) return { all, now: new Map() };
	const by =
		store.own.publicKey === own.publicKey
			? key
			: await openOwn(id, store.own, userId, opened.userKey);
	const anchors = new Map(
		Object.entries(
			(by &&
				(await openAnchors(userId, id, store.sealed, by).catch(
					() => null
				))) ??
				{}
		)
	);
	const now = store.ids.map(
		(vault) => [vault, anchors.get(vault) ?? null] as const
	);
	return { all, now: new Map(now) };
}

// From whom this device has taken which vault away, as it is stored by now: `known` can be
// older
export async function readWithdrawn(
	opened: Opened,
	id: string,
	known: Known
): Promise<(vault: string) => string[]> {
	const { now } = await readAnchors(id, known, opened);
	return (vault) => now.get(vault)?.withdrawn ?? [];
}

// Before anything is done with a key which was accepted. False: another page was
// faster with other ones, which are in `known` now.
export const saveAnchors = async (
	opened: Opened,
	id: string,
	known: Known
): Promise<boolean> => {
	const { anchors, own, key, userId } = known;
	if (anchors.moved.size === 0) {
		// The wrap from before a recovery opens no more: with the one of now, the anchors
		// stay open once the key gets a successor
		const by = new Map(Object.entries(await readStores())).get(id)?.own;
		if (by?.publicKey !== own.publicKey || by.wrap === own.wrap)
			return true;
	}
	return withAnchorsLock(async () => {
		// `removeCopy` must not be undone
		if ((await copyAccountId()) !== opened.accountId)
			throw new StorageError('locked');
		const { all, now } = await readAnchors(id, known, opened);
		// Others can be accepted while this is under way
		const moving = new Map(
			[...anchors.moved.keys()].map((vault) => [
				vault,
				anchors.now.get(vault)!,
			])
		);
		const behind = [...anchors.moved].filter(
			([vault, before]) =>
				!isSameAnchor(now.get(vault), before) &&
				!isSameAnchor(now.get(vault), anchors.now.get(vault))
		);
		if (behind.length === 0) {
			for (const [vault, anchor] of moving) now.set(vault, anchor);
			const list = [...now].flatMap(([vault, anchor]) =>
				anchor ? [[vault, anchor] as const] : []
			);
			const sealed = await sealAnchors(
				...([userId, id, Object.fromEntries(list), key] as const)
			);
			const store = { own, ids: [...now.keys()], sealed };
			await local().set({ [VAULT_KEYS]: { ...all, [id]: store } });
		}
		for (const [vault, anchor] of moving) {
			const isDone =
				behind.length > 0 ||
				isSameAnchor(anchors.now.get(vault), anchor);
			if (isDone) anchors.moved.delete(vault);
			else anchors.moved.set(vault, anchor);
			// Never stored: the next try accepts it anew
			if (behind.length > 0 && !now.has(vault)) anchors.now.delete(vault);
		}
		for (const [vault, anchor] of now)
			if (!anchors.moved.has(vault)) anchors.now.set(vault, anchor);
		return behind.length === 0;
	});
};

// Why nothing opens. `closed`: the own membership key does not. `own`: it is not
// the one which was in use here, nor a later one. `pins`: this device does not know
// the key and the server has no pins, although whoever made it has stored some. `sealed`:
// it is still sealed to the user key from before a recovery. `released`: it opens, but this
// device cannot tell whether an admin of the organisation has sealed it.
export type NotKnown = 'closed' | 'own' | 'pins' | 'sealed' | 'released';

// Nobody vouches for a new org key to whoever has renewed it. But only a device of the
// person can have sealed it with the own membership key, and does so with none but the
// successor of the pinned one, or its own.
async function followOrg(
	known: Known,
	org: OrgDto,
	vaults: Map<string, AnyVault>
): Promise<void> {
	const { pins, key: me } = known;
	const { orgKey } = org;
	const pin = new Map(Object.entries(pins)).get(ORG);
	if (!pin || isDisputed(pin) || orgKey?.own?.from !== me.publicKey) return;
	const { keyId, publicKey, own } = orgKey;
	if (keyId <= pin.keyId || publicKey === pin.publicKey) return;
	const opened = await openOrgKey(
		...([org.id, keyId, org.memberId, own.wrap] as const),
		...([me, me.publicKey, publicKey] as const)
	).catch(() => null);
	if (opened) movePin(known, ORG, orgKey, 'moved', org, vaults);
}

// What this device knows of the organisation, with what others of the person have
// stored on the server. `isAccepted`: the user takes the key as it is.
export async function openKnown(
	org: OrgDto,
	before: OrgState,
	opened: Opened,
	vaults: Map<string, AnyVault>,
	isAccepted = false
): Promise<Known | NotKnown> {
	const { id, key: record } = org;
	const { userId, own, pins: sealed, made, managers } = before;
	if (!record) return 'closed';
	// The old password opens it too, but does not say whose it is: `membershipKey`
	if (record.userKeyId !== undefined)
		return record.from && before.released !== record.from
			? 'released'
			: 'sealed';
	const { keyId, publicKey, wrap } = record;
	const isSame = own?.keyId === keyId && own.publicKey === publicKey;
	const isKnown = isSame || made === publicKey;
	const isMine = isKnown || isAccepted;
	// Which organisation key has sealed it is the first question: `isAccepted` answers
	// only the one after it
	const { from } = record;
	const isNamed = from === undefined || before.released === from;
	if (own && !isMine && keyId <= own.keyId)
		return isNamed ? 'own' : 'released';
	const key = await openOwn(id, record, userId, opened.userKey);
	if (!key) return 'closed';
	const open = (pins: string, by: KeyPair) =>
		openPins(userId, id, pins, by).catch(() => null);

	const theirs = org.pins === undefined ? {} : await open(org.pins, key);
	if (!theirs) return 'closed';
	// Whoever makes or renews a key stores pins with it. Those here may be of a key
	// which this device made only because the server hid the real one.
	if (isNamed && !isMine && Object.keys(theirs).length === 0) return 'pins';
	let isLost = false;
	let mine: Pins | null = {};
	if (own && sealed) {
		const by = isSame
			? key
			: await openOwn(id, own, userId, opened.userKey);
		mine = by && (await open(sealed, by));
		// The user has given up a key which does not open any more, and its pins with it.
		// This device has made the next one.
		const isGivenUp = before.isGone && made === publicKey;
		isLost = !mine && !isAccepted && !isGivenUp;
	}
	// Whoever has the login can ask for a recovery, and the server can invent one. Only the
	// key which was in use here, from the org key which is known here, speaks for itself.
	const isFromOrg =
		isSame &&
		!!from &&
		(own.from === from || cameFrom(mine ?? {}, ORG, from));
	if (!isNamed && !isFromOrg) return 'released';
	if (isLost) return 'own';
	// The same after a click: only what the list leads to goes along
	if (!isKnown && isAccepted) mine = laterPins(mine ?? {}, theirs);

	const now = { keyId, publicKey, wrap, ...(from && { from }) };
	const anchors = await readAnchors(id, { userId, own: now, key }, opened);
	const known: Known = {
		...{ userId, managers, key, own: now },
		anchors: { now: anchors.now, moved: new Map(), refused: new Map() },
		former: isKnown || !isAccepted ? [...before.former] : [],
		taken: isKnown || !isAccepted ? before.taken : undefined,
		strangers: { vaults: new Map(), teams: new Map() },
		...{ wrong: new Set(), disputed: new Set() },
		...mergePins(mine ?? {}, before.unsent, theirs, before.sides),
	};
	for (const [subject, pin] of Object.entries(mine ?? {})) {
		const now = new Map(Object.entries(known.pins)).get(subject)!;
		if (now.publicKey !== pin.publicKey && !isDisputed(now))
			keepOpen(known, subject, trustedKey(pin), org, vaults);
	}
	// The own key was renewed: what the old one has sealed for a team or the org
	// stays open until that is renewed too
	if (own && !isMine)
		keepOpen(known, org.memberId, own.publicKey, org, vaults);
	await followOrg(known, org, vaults);
	return known;
}

// Whether this device takes what `sent` holds from its sender. `subjects`: who may
// send it, else every member.
export const trusts = (
	{ own, pins, former, taken }: Known,
	{ from, wrap }: Sent,
	subjects?: string[]
): boolean =>
	from === own.publicKey ||
	former.includes(wrap) ||
	!!taken?.includes(wrap) ||
	isPinned(pins, from, subjects);

export interface Keys {
	org: KeyPair | null;
	// By id. `teams`: by the own wrap, as for vaults; `forOrg`: over the org key,
	// which gives no vault, but the key can be passed on
	teams: Map<string, KeyPair>;
	forOrg: Map<string, KeyPair>;
	// Something is there which is not from a known sender, or does not open
	isRefused: boolean;
}

// The keys of the organisation and its teams, as far as this person has them
export async function openKeys(org: OrgDto, known: Known): Promise<Keys> {
	const { key: me, pins } = known;
	const keys: Keys = {
		org: null,
		teams: new Map(),
		forOrg: new Map(),
		isRefused: false,
	};
	async function take(
		sent: Sent,
		subjects: string[] | undefined,
		open: () => Promise<KeyPair>,
		team?: string
	): Promise<KeyPair | null> {
		// There is only one private key for the public one which the user has compared, and
		// `open` checks that it is that: whoever passes it on does not matter
		const isCompared = !team && isConfirmed(pins, ORG);
		const isTrusted = isCompared || trusts(known, sent, subjects);
		const opened =
			isTrusted || team ? await open().catch(() => null) : null;
		if (isTrusted && opened) return opened;
		if (opened && !known.disputed.has(sent.from))
			known.strangers.teams.set(team!, sent);
		else keys.isRefused = true;
		return null;
	}
	const { orgKey } = org;
	if (orgKey?.own && checkPin(pins, ORG, orgKey) === 'same') {
		const { keyId, publicKey, own } = orgKey;
		keys.org = await take(own, known.managers, () =>
			openOrgKey(
				...([org.id, keyId, org.memberId, own.wrap] as const),
				...([me, own.from, publicKey] as const)
			)
		);
	}
	for (const { id, key, own, org: forOrg } of org.teams ?? []) {
		if (!key) continue;
		const open = (type: 'member' | 'org', sent: Sent, recipient: KeyPair) =>
			take(
				sent,
				undefined,
				() =>
					openTeamKey(
						...([id, key.keyId] as const),
						{ type, id: type === 'org' ? org.id : org.memberId },
						...([sent.wrap, recipient, sent.from] as const),
						key.publicKey
					),
				id
			);
		const team = own && (await open('member', own, me));
		if (team) keys.teams.set(id, team);
		const passed = forOrg && keys.org;
		const other = passed && (await open('org', forOrg, passed));
		if (other) keys.forOrg.set(id, other);
		if (team || other) known.strangers.teams.delete(id);
	}
	return keys;
}

// The key of a shared vault, and its name if there is a sealed one. Every use of such a key
// comes through here. `null`: from an unknown sender, it does not open, or it is not the
// one which this device has accepted, nor a successor (`known.anchors.refused`).
export async function openWrap(
	id: string,
	sent: Sent & { version: number; lineage?: string; name?: string },
	recipient: KeyPair,
	known: Known
) {
	const { from, wrap: key, version, lineage, name } = sent;
	const { strangers, wrong, disputed } = known;
	try {
		const vault = await openVaultKey(id, { from, key, version }, recipient);
		if (!trusts(known, sent)) {
			if (disputed.has(from)) return null;
			strangers.vaults.set(id, {
				...{ version, sent: { from, wrap: key } },
				hash: await hashVaultKey(id, version, vault.raw),
				name:
					name &&
					(await openVaultName(id, version, vault.key, name).catch(
						() => undefined
					)),
			});
			return null;
		}
		const found = { ...vault, name: '', version };
		// First: a name which does not open must not hide a key that is refused
		if (!(await admit(known.anchors, id, found, lineage))) return null;
		if (name !== undefined) {
			wrong.add(id);
			found.name = await openVaultName(id, version, vault.key, name);
			wrong.delete(id);
			nameAnchor(known.anchors, id, found.name);
		}
		strangers.vaults.delete(id);
		return found;
	} catch {
		return null;
	}
}

export async function openShared(
	id: string,
	{ via, team, from = '', key: wrap, version = 0, ...vault }: AnyVault,
	known: Known,
	keys: Keys
) {
	const recipient =
		via === 'member'
			? known.key
			: via === 'org'
				? keys.org
				: keys.teams.get(team ?? '');
	const { lineage, name, nameVersion } = vault;
	// A name from here which waits for the new key: `sealWaiting`. Until then the one
	// which was read last.
	const isWaiting = nameVersion !== undefined;
	const sent = {
		...{ from, wrap, version, lineage },
		...(!isWaiting && { name }),
	};
	const found = recipient && (await openWrap(id, sent, recipient, known));
	if (!found) return null;
	return isWaiting
		? { ...found, name: known.anchors.now.get(id)?.name ?? '' }
		: found;
}

type SharedKey = NonNullable<Awaited<ReturnType<typeof openShared>>>;

// Those of an organisation which open. What was accepted with it is stored then.
export async function openAll(
	id: string,
	vaults: [string, AnyVault][],
	known: Known,
	keys: Keys,
	opened: Opened
): Promise<Map<string, SharedKey>> {
	for (;;) {
		const open = new Map<string, SharedKey>();
		for (const [vaultId, vault] of vaults) {
			const shared = await openShared(vaultId, vault, known, keys);
			if (shared) open.set(vaultId, shared);
		}
		if (await saveAnchors(opened, id, known)) return open;
	}
}

// Those of `vaults` which open, by id. Asks nobody: what is not known yet comes with
// the next pass of `orgKeys.ts`.
export async function openSharedKeys(
	vaults: Map<string, AnyVault>,
	opened: Opened
): Promise<Map<string, { name: string; key: CryptoKey; version: number }>> {
	const open = new Map<
		string,
		{ name: string; key: CryptoKey; version: number }
	>();
	if (vaults.size === 0) return open;
	const { orgs, states } = await readOrgs();
	for (const org of orgs) {
		const before = states.get(org.id);
		const inside = [...vaults].filter(([, vault]) => vault.org === org.id);
		if (!before || inside.length === 0) continue;
		const known = await openKnown(org, before, opened, vaults);
		if (typeof known === 'string') continue;
		const keys = await openKeys(org, known);
		// What cannot be stored as accepted is not used
		const found = await openAll(
			...([org.id, inside, known, keys, opened] as const)
		).catch((error: unknown) => {
			report(error);
			return new Map<string, SharedKey>();
		});
		for (const [id, { name, key, version }] of found)
			open.set(id, { name, key, version });
	}
	return open;
}
