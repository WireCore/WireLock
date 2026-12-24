import { ref, watch } from 'vue';
import {
	createVault as newVault,
	openItem,
	openVault,
	sealItem,
	withVaultName,
	type ItemContent,
	type ItemRecord,
} from '@wirelock/core';
import type { Item, Place, ReadableItem, Vault } from '../types/items';
import {
	MAX_VAULT_NAME,
	canMove,
	descendantIds,
	readable,
} from '../utils/items';
import {
	ITEM,
	VAULT,
	StorageError,
	readRecords,
	writeRecords,
	type Records,
} from '../utils/records';
import {
	areaName,
	areaOf,
	storedMethod,
	withItemsLock,
	withVaultLock,
} from '../utils/vault';
import { useAuth, type Opened } from './useAuth';
import { report, useApp } from './useApp';

type OpenVaults = Map<string, { name: string; key: CryptoKey }>;
type State = Awaited<ReturnType<typeof current>>;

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

const entriesOf = ({ items }: Records, vaultId: string) =>
	[...items].filter(([, item]) => item.v === vaultId).map(([id]) => id);

async function openContent(
	id: string,
	record: ItemRecord,
	vaults: OpenVaults
): Promise<ItemContent | null> {
	const vault = vaults.get(record.v);
	return vault ? openItem(id, record, vault.key).catch(() => null) : null;
}

// A folder which is in another vault now is none, one which is damaged or not
// there may still come back
const isElsewhere = ({ items }: Records, id: string, vaultId: string) => {
	const vault = items.get(id)?.v;
	return !!vault && vault !== vaultId;
};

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
			if (!content)
				return { ...stored, type: 'unreadable', parentId: null };
			const { parentId } = content;
			const lost = parentId && isElsewhere(records, parentId, record.v);
			return { ...content, ...stored, parentId: lost ? null : parentId };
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
		.map(([id, { name }]) => ({
			id,
			name,
			size: entriesOf(records, id).length,
		}))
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

// Call inside the items lock. A folder which changes its vault takes along what
// opens inside it, all in one write: a refused one changes nothing.
async function write(
	{ method, opened, records, vaults }: State,
	item: ReadableItem
): Promise<ReadableItem[]> {
	const vault = vaults.get(item.vaultId);
	if (!vault) throw new StorageError('noVault');
	const written = [item];
	const from = records.items.get(item.id)?.v;
	if (item.type === 'folder' && from && from !== item.vaultId) {
		const all = readable(await openItems(records, vaults, opened)).filter(
			(i) => i.vaultId === from
		);
		const inside = new Set(descendantIds(all, item.id));
		for (const child of all)
			if (child.id !== item.id && inside.has(child.id))
				written.push({ ...child, vaultId: item.vaultId });
	}
	const sealed = await Promise.all(
		written.map(async ({ id, vaultId, ...content }) => [
			ITEM + id,
			await sealItem(vaultId, vault.key, id, content),
		])
	);
	await writeRecords(
		method,
		Object.fromEntries(sealed) as Record<string, unknown>
	);
	return written;
}

// Shows what was written, unless the page has been locked meanwhile
function show(account: string, written: ReadableItem[]) {
	if (accountId.value !== account) return;
	const ids = new Set(written.map((i) => i.id));
	_items.value = [..._items.value.filter((i) => !ids.has(i.id)), ...written];
}

async function save(item: ReadableItem): Promise<ReadableItem> {
	const { id, vaultId, ...fields } = item;
	const [written, account] = await withItemsLock(async () => {
		const state = await current();
		const { opened, records, vaults } = state;
		const stored = records.items.get(id);
		const before = stored && (await openContent(id, stored, vaults));
		// No such folder in this vault. One which the entry has already may still
		// arrive through sync.
		if (
			fields.parentId !== null &&
			records.items.get(fields.parentId)?.v !== vaultId &&
			(isElsewhere(records, fields.parentId, vaultId) ||
				stored?.v !== vaultId ||
				before?.parentId !== fields.parentId)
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
		return [
			await write(state, { ...content, id, vaultId }),
			opened.accountId,
		] as const;
	});
	show(account, written);
	return written[0];
}

// Within its vault or into another one, folders with everything inside
async function moveItem(id: string, to: Place): Promise<void> {
	const [written, account] = await withItemsLock(async () => {
		const state = await current();
		const { opened, records, vaults } = state;
		const { vaultId, parentId } = to;
		const all = readable(await openItems(records, vaults, opened));
		const item = all.find((i) => i.id === id);
		if (!item) throw new Error('No such entry');
		// Also with a folder which has not arrived yet
		if (item.vaultId === vaultId && item.parentId === parentId)
			return [[] as ReadableItem[], opened.accountId] as const;
		// First: its folders are gone with it
		if (!vaults.has(vaultId)) throw new StorageError('noVault');
		if (!canMove(all, id, parentId)) throw new StorageError('cycle');
		if (
			parentId !== null &&
			!all.some(
				(i) =>
					i.id === parentId &&
					i.type === 'folder' &&
					i.vaultId === vaultId
			)
		)
			throw new Error('No such folder');
		return [
			await write(state, { ...item, vaultId, parentId }),
			opened.accountId,
		] as const;
	});
	show(account, written);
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

// Call inside the items lock. A vault of the open account; no other one opens
function ownVault({ records, vaults }: State, id: string) {
	const vault = vaults.get(id);
	const record = records.vaults.get(id);
	if (!vault || !record) throw new StorageError('noVault');
	return { record, key: vault.key };
}

const changeVaults = <T>(change: (state: State) => Promise<T>) =>
	withVaultLock(() => withItemsLock(async () => change(await current())));

function checkedName(input: string): string {
	const name = input.trim();
	if (!name || name.length > MAX_VAULT_NAME)
		throw new Error('Not a vault name');
	return name;
}

// The list follows with the next load, as after `remove`
function createVault(input: string): Promise<Vault> {
	return changeVaults(async ({ method, opened }) => {
		const name = checkedName(input);
		const { accountId, userKey } = opened;
		const { id, record } = await newVault(accountId, userKey, name);
		await writeRecords(method, { [VAULT + id]: record });
		return { id, name, size: 0 };
	});
}

function renameVault(id: string, input: string): Promise<void> {
	return changeVaults(async (state) => {
		const name = checkedName(input);
		const { record, key } = ownVault(state, id);
		await writeRecords(state.method, {
			[VAULT + id]: await withVaultName(id, record, key, name),
		});
	});
}

// Also one which does not open or is damaged
async function hasVaultRecord(id: string): Promise<boolean> {
	const area = areaOf(await storedMethod());
	const data = await area.get<Record<string, unknown>>(VAULT + id);
	return Reflect.get(data, VAULT + id) !== undefined;
}

// With every entry which names it, readable or not
function deleteVault(id: string): Promise<void> {
	return changeVaults(async (state) => {
		ownVault(state, id);
		if (state.vaults.size === 1) throw new StorageError('inUse');
		await writeRecords(state.method, {}, [
			VAULT + id,
			...entriesOf(state.records, id).map((i) => ITEM + i),
		]);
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
	return {
		items: _items,
		vaults: _vaults,
		load,
		save,
		moveItem,
		remove,
		createVault,
		renameVault,
		deleteVault,
		hasVaultRecord,
	};
}
