// The entries to look at after somebody has lost the access to a vault of an
// organisation: those with the same content since. Only for who manages the vault.
import { computed, shallowRef, watch } from 'vue';
import { ApiError } from '@wirelock/client';
import { isDate, openTicked, sealTicked, type Ticked } from '@wirelock/core';
import type { Bookmark, Note } from '../types/items';
import { byOrder } from '../utils/items';
import { readVaults } from '../utils/orgKeys';
import { StorageError, VAULT, type AnyVault } from '../utils/records';
import { report } from '../utils/report';
import { serverArea } from '../utils/serverArea';
import { isLost, writeBeside } from '../utils/sharedKeys';
import { _exposed, _items, _trash, _vaults } from './itemStore';
import { useAuth, type Opened } from './useAuth';
import { useOrg } from './useOrg';

// `here`: changed on this device, and the server does not have it yet
export type ExposedState = 'open' | 'here' | 'done';
export interface ExposedEntry {
	item: Bookmark | Note;
	isTrashed: boolean;
	state: ExposedState;
	editedAt?: number;
}

const TICKED = 'srv:ticked';
const { userKey, accountId } = useAuth();
const _ticked = shallowRef(new Map<string, Ticked[string]>());
let isListening = false;

watch(accountId, () => (_ticked.value = new Map()), { flush: 'sync' });

function unlocked(): Opened {
	if (!userKey.value || !accountId.value) throw new StorageError('locked');
	return { userKey: userKey.value, accountId: accountId.value };
}

// What does not open counts as nothing: then more is shown, not less
async function stored({ accountId, userKey }: Opened) {
	const all = await browser.storage.local.get(TICKED);
	const sealed: unknown = Reflect.get(all, TICKED);
	const ticked =
		typeof sealed === 'string' &&
		(await openTicked(accountId, sealed, userKey).catch(() => null));
	return new Map(Object.entries(ticked || {}));
}

async function read() {
	const opened = unlocked();
	const ticked = await stored(opened);
	if (accountId.value === opened.accountId) _ticked.value = ticked;
}

// Drops what belongs to another exit than the last one, or to a vault which is gone
const write = (change: (ticked: Map<string, Ticked[string]>) => void) => {
	const opened = unlocked();
	return writeBeside(opened, async () => {
		const ticked = await stored(opened);
		const before = JSON.stringify([...ticked]);
		change(ticked);
		const vaults = await serverArea.get(
			[...ticked.keys()].map((id) => VAULT + id)
		);
		for (const [id, { at }] of ticked) {
			const vault = Reflect.get(vaults, VAULT + id) as
				AnyVault | undefined;
			if (vault?.exposedAt !== at) ticked.delete(id);
		}
		if (JSON.stringify([...ticked]) === before) return {};
		const { accountId, userKey } = opened;
		return {
			[TICKED]: await sealTicked(
				...([accountId, Object.fromEntries(ticked), userKey] as const)
			),
		};
	});
};

async function start() {
	if (!isListening)
		browser.storage.onChanged.addListener((changes, area) => {
			if (area === 'local' && TICKED in changes && userKey.value)
				void read().catch(report);
		});
	isListening = true;
	await write(() => {});
	await read();
}

async function tick(vault: string, id: string, isDone: boolean) {
	const at = _exposed.value.find((one) => one.id === vault)?.at;
	if (at === undefined) {
		unlocked();
		return;
	}
	await write((ticked) => {
		const before = ticked.get(vault);
		const ids = new Set(before?.at === at ? before.ids : []);
		if (isDone) ids.add(id);
		else ids.delete(id);
		ticked.set(vault, { at, ids: [...ids] });
	});
	await read();
}

const vaults = computed(() => {
	if (_exposed.value.length === 0) return [];
	const all = new Map(
		[
			..._items.value.map((item) => ({ item, isTrashed: false })),
			..._trash.value.map((item) => ({ item, isTrashed: true })),
		].map((one) => [one.item.id, one])
	);
	return _exposed.value.map(({ id, org, at, entries }) => {
		const mine = _ticked.value.get(id);
		const done = new Set(mine?.at === at ? mine.ids : []);
		const list: ExposedEntry[] = [];
		let closed = 0;
		// The server can have done it without an answer
		let isUnclear = false;
		for (const [entry, { isHere, editedAt }] of entries) {
			const { item, isTrashed = false } = all.get(entry) ?? {};
			if (!item || item.type === 'unreadable') closed++;
			else if (item.type !== 'folder')
				list.push({
					...{ item, isTrashed },
					editedAt: isDate(editedAt) ? editedAt : undefined,
					state: isHere ? 'here' : done.has(entry) ? 'done' : 'open',
				});
		}
		return {
			...{ id, org, closed },
			name: _vaults.value.find((vault) => vault.id === id)?.name ?? '',
			// The server can send one which no calendar has
			at: isDate(at) ? at : undefined,
			entries: list.sort((a, b) => byOrder(a.item, b.item)),
			open: closed + list.filter(({ state }) => state === 'open').length,
			// For everybody, but only the exit which shows here
			clear: async () => {
				try {
					await useOrg().clearExposure(id, at);
				} catch (error) {
					const isGone =
						isUnclear &&
						error instanceof ApiError &&
						error.code === 'S-CF' &&
						(await readVaults()).get(id)?.exposedAt === undefined;
					if (isGone) return;
					isUnclear ||= isLost(error);
					throw error;
				}
			},
		};
	});
});
export type ExposedVault = (typeof vaults.value)[number];

export const useExposed = () => ({ start, tick, vaults });
