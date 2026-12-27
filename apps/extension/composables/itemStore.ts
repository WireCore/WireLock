// The entries of this page, and what every change of them needs
import { shallowRef, watch } from 'vue';
import { sealItem } from '@wirelock/core';
import type { Item, ReadableItem, Tag, Trashed, Vault } from '../types/items';
import { openItems, openVaults } from '../utils/open';
import {
	StorageError,
	isShared,
	readRecords,
	type Records,
} from '../utils/records';
import { report } from '../utils/report';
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
		clearing = undefined;
	},
	{ flush: 'sync' }
);

export const entriesOf = ({ items }: Records, vaultId: string) =>
	[...items].filter(([, item]) => item.v === vaultId).map(([id]) => id);

async function read(call: number) {
	if (!accountId.value || !userKey.value) throw new StorageError('locked');
	const opened = { accountId: accountId.value, userKey: userKey.value };
	// Once per unlock
	await (clearing ??= purgeExpired().catch(report));
	const records = await withItemsLock(async () =>
		readRecords(areaOf(await storedMethod()))
	);
	const vaults = await openVaults(records, opened);
	const { items, trash, tags } = await openItems(records, vaults, opened);
	// A newer call has read newer data, and a locked page shows nothing
	if (call !== generation || accountId.value !== opened.accountId) return;
	const inShared = (id: string) => isShared(records.vaults.get(id));
	_items.value = items;
	// Nothing of an organisation can be restored or deleted here
	_trash.value = trash.filter((i) => !inShared(i.vaultId));
	_tags.value = tags;
	_vaults.value = [...vaults]
		.map(([id, { name }]): Vault => ({
			id,
			name,
			...(inShared(id) && { shared: true }),
			size:
				entriesOf(records, id).length -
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
	return { method, opened, records, vaults };
}

// `before`: fields of a later version, which stay
export const sealTag = (
	key: CryptoKey,
	{ id, vaultId, name, color, createdAt }: Tag,
	before?: object
) =>
	sealItem(vaultId, key, id, {
		...before,
		type: 'tag',
		parentId: null,
		name,
		color,
		createdAt,
	});

// Shows what was written, unless the page has been locked meanwhile
export function show(account: string, { items, tags }: Written) {
	if (accountId.value !== account) return;
	const ids = new Set([...items, ...tags].map((i) => i.id));
	_items.value = [..._items.value.filter((i) => !ids.has(i.id)), ...items];
	_trash.value = _trash.value.filter((i) => !ids.has(i.id));
	_tags.value = [..._tags.value.filter((i) => !ids.has(i.id)), ...tags];
}

export const changeVaults = <T>(change: (state: State) => Promise<T>) =>
	withVaultLock(() => withItemsLock(async () => change(await current())));
