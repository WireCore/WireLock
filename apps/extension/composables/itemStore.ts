// The entries of this page, and what every change of them needs
import { shallowRef, watch } from 'vue';
import type { Item, ReadableItem, Tag, Trashed, Vault } from '../types/items';
import {
	forget,
	openItems,
	openVaults,
	pause,
	sealContent,
	type OpenVaults,
} from '../utils/open';
import {
	ITEM,
	StorageError,
	isShared,
	readRecords,
	type Records,
} from '../utils/records';
import { report } from '../utils/report';
import { may, rightsOf, type Rights } from '../utils/rights';
import { readPending, syncedVaults } from '../utils/serverArea';
import { purgeExpired } from '../utils/trash';
import {
	areaOf,
	storedMethod,
	withItemsLock,
	withVaultLock,
} from '../utils/vault';
import { useAuth } from './useAuth';

export type State = Awaited<ReturnType<typeof current>>;
export interface Written {
	items: ReadableItem[];
	// Created along with them
	tags: Tag[];
}

const { userKey, accountId, confirmVault } = useAuth();

// Singletons: one store per page. Shallow, as every change replaces the list:
// thousands of entries as reactive objects would make the page stall
export const _items = shallowRef<Item[]>([]);
export const _trash = shallowRef<Trashed[]>([]);
export const _tags = shallowRef<Tag[]>([]);
export const _vaults = shallowRef<Vault[]>([]);
export const _shared = ref(0);
// Ids of private vaults which are still sealed to the key from before a recovery
export const _locked = shallowRef<string[]>([]);
// Those of them which nothing here opens yet
export const _closed = shallowRef<string[]>([]);
// The vaults which somebody can read no more since `at`, for who manages them. `entries`:
// those with the same content since. `isHere`: another one waits here for the server.
export interface Exposed {
	id: string;
	org: string;
	at: number;
	entries: Map<string, { isHere: boolean; editedAt?: number }>;
}
export const _exposed = shallowRef<Exposed[]>([]);
// Whether the lists here are those of the storage: before that an empty one says nothing
export const _isLoaded = ref(false);
// Where this page has seen each entry since it was unlocked, and its private vaults.
// Forms, menus and lists remember only ids, and an id proves nothing: a member who
// works with the server can put something shared under each one.
const places = new Map<string, string>();
const privateIds = new Set<string>();
// A vault which was private: nobody has chosen it as a shared one
export const wasPrivate = (vaultId: string) => privateIds.has(vaultId);
export const isTurned = (rights: Map<string, Rights>, vaultId: string) =>
	rights.has(vaultId) && wasPrivate(vaultId);
let generation = 0;
let newest: Promise<void>;
let clearing: Promise<void> | undefined;

// Nothing readable stays behind when the page locks
watch(
	accountId,
	(account) => {
		forget(account);
		_items.value = [];
		_trash.value = [];
		_tags.value = [];
		_vaults.value = [];
		_shared.value = 0;
		_locked.value = [];
		_closed.value = [];
		_exposed.value = [];
		_isLoaded.value = false;
		places.clear();
		privateIds.clear();
		clearing = undefined;
	},
	{ flush: 'sync' }
);

export const entriesOf = ({ items }: Records, vaultId: string) =>
	[...items].filter(([, item]) => item.v === vaultId).map(([id]) => id);

// Of the vaults of organisations, by id. Call inside the items lock.
async function rightsIn({ vaults }: Records): Promise<Map<string, Rights>> {
	const shared = [...vaults].filter(([, vault]) => isShared(vault));
	if (shared.length === 0) return new Map();
	const synced = await syncedVaults();
	return new Map(
		shared.map(([id, vault]) => [id, rightsOf(vault, synced.has(id))])
	);
}

// Call inside the items lock. By the times of the server: docs/protocol.md
async function exposedIn(
	{ vaults, items }: Records,
	rights: Map<string, Rights>
): Promise<Exposed[]> {
	const found = new Map<string, Exposed>();
	for (const [id, { org = '', exposedAt: at }] of vaults) {
		const mine = rights.get(id);
		if (at === undefined || !mine || mine.gone || wasPrivate(id)) continue;
		if (may(mine, 'manage'))
			found.set(id, { id, org, at, entries: new Map() });
	}
	if (found.size === 0) return [];
	const same = [...items].filter(([, { v, editedAt = 0 }]) => {
		const at = found.get(v)?.at;
		return at !== undefined && editedAt <= at;
	});
	const marks = new Map(
		Object.entries(await readPending(same.map(([id]) => ITEM + id)))
	);
	for (const [id, { v, d, editedAt }] of same) {
		const mark = marks.get(ITEM + id);
		// Nobody had a new one
		if (mark?.base === null) continue;
		const isHere = !!mark && mark.base.d !== d;
		found.get(v)!.entries.set(id, { isHere, editedAt });
	}
	return [...found.values()];
}

async function read(call: number) {
	if (!accountId.value || !userKey.value) throw new StorageError('locked');
	const opened = { accountId: accountId.value, userKey: userKey.value };
	// Once per unlock
	await (clearing ??= purgeExpired().catch(report));
	const { records, rights, exposed } = await withItemsLock(async () => {
		const records = await readRecords(areaOf(await storedMethod()));
		const rights = await rightsIn(records);
		const exposed = await exposedIn(records, rights);
		return { records, rights, exposed };
	});
	const vaults = await openVaults(records, opened);
	const isLocked = () => accountId.value !== opened.accountId;
	if (isLocked()) return;
	const lists = await openItems(records, vaults, opened).catch(
		(error: unknown) => {
			if (isLocked()) return null;
			throw error;
		}
	);
	// Drawing the lists is a stall of its own
	await pause();
	// A newer call has read newer data, and a locked page shows nothing
	if (!lists || call !== generation || isLocked()) return;
	const { items, trash, tags } = lists;
	for (const id of vaults.keys()) if (!rights.has(id)) privateIds.add(id);
	// An entry does not change its vault across the border of an organisation: it is
	// another one, and shows only once nothing here remembers the old one
	const unshown = new Set<string>();
	const isKnown = ({ id, vaultId }: Item) => {
		const place = places.get(id) ?? vaultId;
		if (place !== vaultId && rights.has(vaultId)) {
			unshown.add(id);
			return false;
		}
		places.set(id, vaultId);
		return true;
	};
	_items.value = items.filter(isKnown);
	_trash.value = trash.filter(isKnown);
	_tags.value = tags;
	_shared.value = rights.size;
	_locked.value = [...records.vaults].flatMap(([id, vault]) =>
		vault.account === opened.accountId && vault.sealed !== undefined
			? [id]
			: []
	);
	_closed.value = _locked.value.filter((id) => !vaults.has(id));
	const isTag = new Set(tags.map(({ id }) => id));
	_exposed.value = exposed.map((vault) => ({
		...vault,
		entries: new Map([...vault.entries].filter(([id]) => !isTag.has(id))),
	}));
	_vaults.value = [...vaults]
		.map(([id, { name }]): Vault => ({
			id,
			name,
			...(rights.has(id) && { shared: true, ...rights.get(id) }),
			// `StorageError('sealed')`
			...(_locked.value.includes(id) && { sealed: true, right: 'read' }),
			// Until the page is opened again
			...(isTurned(rights, id) && { right: 'read' }),
			size:
				entriesOf(records, id).filter((i) => !unshown.has(i)).length -
				tags.filter((tag) => tag.vaultId === id).length,
		}))
		// The first one is where new entries go: an own one
		.sort(
			(a, b) =>
				Number(!!a.shared) - Number(!!b.shared) ||
				a.name.localeCompare(b.name)
		);
	_isLoaded.value = true;
}

// A superseded call ends as the newest one does: only then are the items there
export function load(): Promise<void> {
	const call = ++generation;
	return (newest = read(call).then(
		() => (call === generation ? undefined : newest),
		(error: unknown) => {
			if (call === generation) throw error;
			return newest;
		}
	));
}

// Call inside the items lock. What is stored now, for a page that is still open
export async function current() {
	const method = await storedMethod();
	const opened = await confirmVault(areaOf(method));
	if (!opened) throw new StorageError('locked');
	const records = await readRecords(areaOf(method));
	const vaults = await openVaults(records, opened);
	const rights = await rightsIn(records);
	return { method, opened, records, vaults, rights };
}

// `before`: fields of a later version, which stay
export const sealTag = (
	{ id, vaultId, name, color, createdAt }: Tag,
	vaults: OpenVaults,
	before?: object
) =>
	sealContent(
		id,
		vaultId,
		{ ...before, type: 'tag', parentId: null, name, color, createdAt },
		vaults
	);

// Shows what was written, unless the page has been locked meanwhile
export function show(account: string, { items, tags }: Written) {
	if (accountId.value !== account) return;
	for (const { id, vaultId } of items) places.set(id, vaultId);
	const ids = new Set([...items, ...tags].map((i) => i.id));
	_items.value = [..._items.value.filter((i) => !ids.has(i.id)), ...items];
	_trash.value = _trash.value.filter((i) => !ids.has(i.id));
	_tags.value = [..._tags.value.filter((i) => !ids.has(i.id)), ...tags];
}

export const changeVaults = <T>(change: (state: State) => Promise<T>) =>
	withVaultLock(() => withItemsLock(async () => change(await current())));
