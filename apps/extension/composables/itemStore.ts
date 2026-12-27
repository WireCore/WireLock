// The entries of this page, and what every change of them needs
import { shallowRef, watch } from 'vue';
import type { Item, ReadableItem, Tag, Trashed, Vault } from '../types/items';
import {
	openItems,
	openVaults,
	sealContent,
	type OpenVaults,
} from '../utils/open';
import {
	StorageError,
	isShared,
	readRecords,
	type Records,
} from '../utils/records';
import { report } from '../utils/report';
import { rightsOf, type Rights } from '../utils/rights';
import { syncedVaults } from '../utils/serverArea';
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
	() => {
		_items.value = [];
		_trash.value = [];
		_tags.value = [];
		_vaults.value = [];
		_shared.value = 0;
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

async function read(call: number) {
	if (!accountId.value || !userKey.value) throw new StorageError('locked');
	const opened = { accountId: accountId.value, userKey: userKey.value };
	// Once per unlock
	await (clearing ??= purgeExpired().catch(report));
	const { records, rights } = await withItemsLock(async () => {
		const records = await readRecords(areaOf(await storedMethod()));
		return { records, rights: await rightsIn(records) };
	});
	const vaults = await openVaults(records, opened);
	const { items, trash, tags } = await openItems(records, vaults, opened);
	// A newer call has read newer data, and a locked page shows nothing
	if (call !== generation || accountId.value !== opened.accountId) return;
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
	_vaults.value = [...vaults]
		.map(([id, { name }]): Vault => ({
			id,
			name,
			...(rights.has(id) && { shared: true, ...rights.get(id) }),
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
