// Opens vaults of organisations: from the user key over the own membership key to
// the key of a team or the organisation, and with these the key of the vault. What
// is opened stays in memory only and is opened anew each time, as with private
// vaults: without the user key nothing is left.
import type { OrgDto } from '@wirelock/client';
import {
	openMembershipKey,
	openOrgKey,
	openPins,
	openTeamKey,
	openVaultKey,
	openVaultName,
	sealPins,
	type KeyPair,
	type Pins,
} from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import { ORG, checkPin, isPinned, mergePins, type Unsent } from './pins';
import { StorageError, type AnyVault } from './records';
import { copyAccountId } from './serverArea';
import { withItemsLock } from './vault';

export const ORGS = 'srv:orgs';
// By organisation. Nothing in it is readable without the user key, but ids.
export const ORG_KEYS = 'srv:orgKeys';

export interface OrgState {
	// Of the login, on the server: the membership key is bound to it
	userId: string;
	// The own public key, which `pins` is sealed to
	me: string;
	pins: string;
	// Of the list on the server which is in `pins`
	revision?: number;
	unsent: Unsent;
	// Members who are owner or admin, as the list said last
	managers: string[];
	// Wraps which were here already when their sender got another key: they stay
	// open until somebody renews them
	former: string[];
}

export interface Known extends Omit<OrgState, 'pins'> {
	key: KeyPair;
	pins: Pins;
}

export interface Sent {
	from: string;
	wrap: string;
}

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

export async function saveKnown(
	opened: Opened,
	org: OrgDto,
	{ key, pins, ...state }: Known
): Promise<string> {
	const sealed = await sealPins(state.userId, org.id, pins, key);
	await writeBeside(opened, async () => {
		const { orgs, states } = await readOrgs();
		states.set(org.id, { ...state, pins: sealed });
		// Those which the person has left are gone
		const left = [...states].filter(([id]) =>
			orgs.some((other) => other.id === id)
		);
		return { [ORG_KEYS]: Object.fromEntries(left) };
	});
	return sealed;
}

// The own membership key; throws if it does not open. After a recovery it is sealed
// otherwise.
// shortcut: no such key opens here, until recoveries in organisations are built
export async function openOwn(
	{ id, key }: OrgDto,
	userId: string,
	{ userKey }: Opened
): Promise<KeyPair> {
	if (!key || key.userKeyId !== undefined || key.from !== undefined)
		throw new StorageError('locked');
	return openMembershipKey(userId, id, key, userKey);
}

// What this device knows of the organisation, with what others of the person have
// stored on the server; throws if that does not open
export async function openKnown(
	org: OrgDto,
	userId: string,
	key: KeyPair,
	before?: OrgState
): Promise<Known> {
	const open = async (pins?: string): Promise<Pins> =>
		pins === undefined ? {} : openPins(userId, org.id, pins, key);
	const theirs = await open(org.pins);
	// Of an earlier membership key: only the server has them sealed to this one
	const isSame = before?.me === key.publicKey;
	const mine = isSame ? await open(before.pins) : {};
	return {
		userId,
		key,
		me: key.publicKey,
		managers: before?.managers ?? [],
		former: [...(before?.former ?? [])],
		...mergePins(mine, isSame ? before.unsent : {}, theirs),
	};
}

// Whether this device takes what `sent` holds from its sender. `subjects`: who may
// send it, else every member.
export const trusts = (
	{ me, pins, former }: Known,
	{ from, wrap }: Sent,
	subjects?: string[]
): boolean =>
	from === me || former.includes(wrap) || isPinned(pins, from, subjects);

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
		open: () => Promise<KeyPair>
	): Promise<KeyPair | null> {
		const opened = trusts(known, sent, subjects)
			? await open().catch(() => null)
			: null;
		keys.isRefused ||= !opened;
		return opened;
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
			take(sent, undefined, () =>
				openTeamKey(
					...([id, key.keyId] as const),
					{ type, id: type === 'org' ? org.id : org.memberId },
					...([sent.wrap, recipient, sent.from] as const),
					key.publicKey
				)
			);
		const team = own && (await open('member', own, me));
		if (team) keys.teams.set(id, team);
		const passed = forOrg && keys.org;
		const other = passed && (await open('org', forOrg, passed));
		if (other) keys.forOrg.set(id, other);
	}
	return keys;
}

// `null`: from an unknown sender, or it does not open
export async function openShared(
	id: string,
	{ via, team, from = '', key, version = 0, name }: AnyVault,
	known: Known,
	keys: Keys
) {
	const recipient =
		via === 'member'
			? known.key
			: via === 'org'
				? keys.org
				: keys.teams.get(team ?? '');
	if (!recipient || !trusts(known, { from, wrap: key })) return null;
	try {
		const vault = await openVaultKey(id, { from, key, version }, recipient);
		const opened = await openVaultName(id, version, vault.key, name);
		return { ...vault, name: opened, version };
	} catch {
		return null;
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
		const known = await openOwn(org, before.userId, opened)
			.then((key) => openKnown(org, before.userId, key, before))
			.catch(() => null);
		if (!known) continue;
		const keys = await openKeys(org, known);
		for (const [id, vault] of inside) {
			const shared = await openShared(id, vault, known, keys);
			if (!shared) continue;
			const { name, key, version } = shared;
			open.set(id, { name, key, version });
		}
	}
	return open;
}
