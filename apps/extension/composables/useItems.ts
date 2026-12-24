import { ref, watch } from 'vue';
import {
	openItem,
	openVault,
	sealItem,
	type ItemContent,
	type ItemRecord,
} from '@wirelock/core';
import type { Item, ReadableItem, Vault } from '../types/items';
import { canMove, descendantIds, readable } from '../utils/items';
import {
	ITEM,
	VAULT,
	StorageError,
	readRecords,
	writeRecords,
	type Records,
} from '../utils/records';
import { areaName, areaOf, storedMethod, withItemsLock } from '../utils/vault';
import { useAuth, type Opened } from './useAuth';
import { report, useApp } from './useApp';

type OpenVaults = Map<string, { name: string; key: CryptoKey }>;

const { userKey, accountId, confirmVault } = useAuth();

// Singletons: one store per page
const _items = ref<Item[]>([]);
const _vaults = ref<Vault[]>([]);
let listening = false;
let generation = 0;
let newest: Promise<void>;

// Nothing readable stays behind when the page locks
watch(
	accountId,
	() => {
		_items.value = [];
		_vaults.value = [];
	},
	{ flush: 'sync' }
);

// The vaults of the account, without those which do not open
async function openVaults(
	{ vaults }: Records,
	opened: Opened
): Promise<OpenVaults> {
	const open: OpenVaults = new Map();
	for (const [id, record] of vaults) {
		if (record.account !== opened.accountId) continue;
		await openVault(id, record, opened.userKey).then(
			(vault) => open.set(id, vault),
			() => {}
		);
	}
	return open;
}

async function openContent(
	id: string,
	record: ItemRecord,
	vaults: OpenVaults
): Promise<ItemContent | null> {
	const vault = vaults.get(record.v);
	return vault ? openItem(id, record, vault.key).catch(() => null) : null;
}

// Leaves out the entries of other accounts, in the trash and tags
async function openItems(
	records: Records,
	vaults: OpenVaults,
	opened: Opened
): Promise<Item[]> {
	const items = await Promise.all(
		[...records.items].map(async ([id, record]): Promise<Item | null> => {
			const account = records.vaults.get(record.v)?.account;
			if (account !== undefined && account !== opened.accountId)
				return null;
			if (typeof record.t === 'number') return null;
			const content = await openContent(id, record, vaults);
			if (content?.type === 'tag') return null;
			const stored = { id, vaultId: record.v };
			return content
				? { ...content, ...stored }
				: { ...stored, type: 'unreadable', parentId: null };
		})
	);
	return items.filter((item) => item !== null);
}

async function read(call: number) {
	if (!accountId.value || !userKey.value) throw new StorageError('locked');
	const opened = { accountId: accountId.value, userKey: userKey.value };
	const records = await withItemsLock(async () =>
		readRecords(areaOf(await storedMethod()))
	);
	const vaults = await openVaults(records, opened);
	const items = await openItems(records, vaults, opened);
	// A newer call has read newer data, and a locked page shows nothing
	if (call !== generation || accountId.value !== opened.accountId) return;
	_items.value = items;
	_vaults.value = [...vaults]
		.map(([id, { name }]) => ({ id, name }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

// A superseded call ends as the newest one does: only then are the items there
function load(): Promise<void> {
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
async function current() {
	const method = await storedMethod();
	const opened = await confirmVault(areaOf(method));
	if (!opened) throw new StorageError('locked');
	const records = await readRecords(areaOf(method));
	const vaults = await openVaults(records, opened);
	return { method, opened, records, vaults };
}

async function save(item: ReadableItem): Promise<ReadableItem> {
	const { id, vaultId, ...fields } = item;
	const [saved, account] = await withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		const vault = vaults.get(vaultId);
		if (!vault) throw new Error('No such vault');

		const stored = records.items.get(id);
		const before = stored && (await openContent(id, stored, vaults));
		// No such folder in this vault. One which the entry has already may still
		// arrive through sync.
		if (
			fields.parentId !== null &&
			records.items.get(fields.parentId)?.v !== vaultId &&
			!(stored?.v === vaultId && before?.parentId === fields.parentId)
		)
			fields.parentId = null;
		// Under the lock: another page may have moved the target into it
		if (
			fields.type === 'folder' &&
			fields.parentId !== null &&
			before?.parentId !== fields.parentId
		) {
			const all = readable(await openItems(records, vaults, opened));
			if (!canMove(all, id, fields.parentId))
				throw new StorageError('cycle');
		}
		// Keeps what the caller does not know; `undefined` removes a field
		const content = Object.fromEntries(
			Object.entries({ ...before, ...fields }).filter(
				([, value]) => value !== undefined
			)
		) as unknown as typeof fields;
		await writeRecords(method, {
			[ITEM + id]: await sealItem(vaultId, vault.key, id, content),
		});
		return [{ ...content, id, vaultId }, opened.accountId] as const;
	});
	if (accountId.value === account)
		_items.value = [..._items.value.filter((i) => i.id !== id), saved];
	return saved;
}

// The list follows with the next load, not at once: a dialog has to close
// before the view it returns the focus to changes
async function remove(id: string): Promise<void> {
	await withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		// From the storage: another page may have added a child
		const vaultId = records.items.get(id)?.v;
		const owner = records.vaults.get(vaultId ?? '')?.account;
		if (owner !== undefined && owner !== opened.accountId)
			throw new Error('No such vault');
		const all = readable(await openItems(records, vaults, opened)).filter(
			(i) => i.vaultId === vaultId
		);
		// What does not open goes alone: what names it as its folder stays
		const alone = records.items.has(id) && !all.some((i) => i.id === id);
		await writeRecords(
			method,
			{},
			(alone ? [id] : descendantIds(all, id)).map((i) => ITEM + i)
		);
	});
}

// Writes of other pages
function listen() {
	const { savingMethod } = useApp();
	browser.storage.onChanged.addListener((changes, changed) => {
		if (changed !== areaName(savingMethod.value) || !userKey.value) return;
		if (
			Object.keys(changes).some(
				(key) => key.startsWith(ITEM) || key.startsWith(VAULT)
			)
		)
			// The list keeps its last state
			void load().catch(report);
	});
}

export function useItems() {
	if (!listening) {
		listen();
		listening = true;
	}
	return { items: _items, vaults: _vaults, load, save, remove };
}
