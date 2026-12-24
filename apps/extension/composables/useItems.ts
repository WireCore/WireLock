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
import type { Item, Place, ReadableItem, Trashed, Vault } from '../types/items';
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
import { report } from '../utils/report';
import { isTrashed, purgeExpired, trashGroup } from '../utils/trash';
import {
	areaName,
	areaOf,
	storedMethod,
	withItemsLock,
	withVaultLock,
} from '../utils/vault';
import { useAuth, type Opened } from './useAuth';
import { useApp } from './useApp';

type OpenVaults = Map<string, { name: string; key: CryptoKey }>;
type State = Awaited<ReturnType<typeof current>>;

const { userKey, accountId, confirmVault } = useAuth();

// Singletons: one store per page
const _items = ref<Item[]>([]);
const _trash = ref<Trashed[]>([]);
const _vaults = ref<Vault[]>([]);
let listening = false;
let generation = 0;
let newest: Promise<void>;
let clearing: Promise<void> | undefined;

// Nothing readable stays behind when the page locks
watch(
	accountId,
	() => {
		_items.value = [];
		_trash.value = [];
		_vaults.value = [];
		clearing = undefined;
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

// Nothing new goes into a folder in the trash either
const isGone = (records: Records, id: string, vaultId: string) =>
	isElsewhere(records, id, vaultId) || isTrashed(records.items.get(id)?.t);

// Leaves out the entries of other accounts and tags
async function openItems(
	records: Records,
	vaults: OpenVaults,
	opened: Opened
): Promise<{ items: Item[]; trash: Trashed[] }> {
	const all = await Promise.all(
		[...records.items].map(async ([id, record]): Promise<Item | null> => {
			const account = records.vaults.get(record.v)?.account;
			if (account !== undefined && account !== opened.accountId)
				return null;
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
	const items: Item[] = [];
	const trash: Trashed[] = [];
	for (const item of all) {
		if (!item) continue;
		const t = records.items.get(item.id)?.t;
		if (!isTrashed(t)) items.push(item);
		else if (
			item.type === 'unreadable' &&
			!records.vaults.has(item.vaultId)
		)
			trash.push({ ...item, noVault: true, deletedAt: t });
		else trash.push({ ...item, deletedAt: t });
	}
	return { items, trash };
}

async function read(call: number) {
	if (!accountId.value || !userKey.value) throw new StorageError('locked');
	const opened = { accountId: accountId.value, userKey: userKey.value };
	// Once per unlock
	await (clearing ??= purgeExpired().catch(report));
	const records = await withItemsLock(async () =>
		readRecords(areaOf(await storedMethod()))
	);
	const vaults = await openVaults(records, opened);
	const { items, trash } = await openItems(records, vaults, opened);
	// A newer call has read newer data, and a locked page shows nothing
	if (call !== generation || accountId.value !== opened.accountId) return;
	_items.value = items;
	_trash.value = trash;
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
// opens inside it, and one in the trash brings back what was deleted along with
// it, also both at once, all in one write: a refused one changes nothing.
async function write(
	{ method, opened, records, vaults }: State,
	item: ReadableItem
): Promise<ReadableItem[]> {
	const vault = vaults.get(item.vaultId);
	if (!vault) throw new StorageError('noVault');
	const written = [item];
	const stored = records.items.get(item.id);
	const from = stored?.v;
	const back = isTrashed(stored?.t);
	const moved = !!from && from !== item.vaultId;
	if (item.type === 'folder' && (back || moved)) {
		const { items, trash } = await openItems(records, vaults, opened);
		const deleted = back ? readable(trashGroup(trash, item.id)) : [];
		const live = moved
			? readable(items).filter((i) => i.vaultId === from)
			: [];
		const inside = new Set(descendantIds([...deleted, ...live], item.id));
		inside.delete(item.id);
		for (const child of live)
			if (inside.has(child.id))
				written.push({ ...child, vaultId: item.vaultId });
		for (const { id } of deleted) {
			const record = records.items.get(id);
			// Without the `deletedAt` of the list
			const content = record && (await openContent(id, record, vaults));
			if (inside.has(id) && content && content.type !== 'tag')
				written.push({ ...content, id, vaultId: item.vaultId });
		}
	}
	const sealed = await Promise.all(
		written.map(async ({ id, vaultId, ...content }) => [
			ITEM + id,
			// What comes back within its vault stays as it is
			id !== item.id && vaultId === from
				? { ...records.items.get(id), t: undefined }
				: await sealItem(vaultId, vault.key, id, content),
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
	_trash.value = _trash.value.filter((i) => !ids.has(i.id));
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
			(isGone(records, fields.parentId, vaultId) ||
				(records.items.get(fields.parentId)?.v !== vaultId &&
					(stored?.v !== vaultId ||
						before?.parentId !== fields.parentId)))
		)
			fields.parentId = null;
		// Under the lock: another page may have moved the target into it
		const back = isTrashed(stored?.t);
		if (
			fields.type === 'folder' &&
			fields.parentId !== null &&
			(back || before?.parentId !== fields.parentId)
		) {
			const { items, trash } = await openItems(records, vaults, opened);
			const all = readable([...items, ...trashGroup(trash, id)]);
			if (!canMove(all, id, fields.parentId)) {
				if (!back) throw new StorageError('cycle');
				// As `restore` does
				fields.parentId = null;
			}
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
		const { items } = await openItems(records, vaults, opened);
		const all = readable(items);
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

// With everything inside, and tells whether it moved anything. The records stay
// as they are, but for the time. The list follows with the next load, not at
// once: a dialog has to close before the view it returns the focus to changes
async function moveToTrash(id: string): Promise<boolean> {
	return withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		const stored = records.items.get(id);
		// Another page was faster
		if (!stored || isTrashed(stored.t)) return false;
		const { items } = await openItems(records, vaults, opened);
		const all = readable(items);
		if (!all.some((i) => i.id === id)) throw new Error('No such entry');
		const t = Date.now();
		await writeRecords(
			method,
			Object.fromEntries(
				descendantIds(all, id).map((i) => [
					ITEM + i,
					{ ...records.items.get(i), t },
				])
			)
		);
		return true;
	});
}

// With what was deleted along with it, and tells whether it had to leave its
// folder. The list follows as after `moveToTrash`.
async function restore(id: string): Promise<boolean> {
	return withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		const stored = records.items.get(id);
		// Another page was faster
		if (stored && !isTrashed(stored.t)) return false;
		const { items, trash } = await openItems(records, vaults, opened);
		const group = trashGroup(trash, id);
		if (!stored || group.length === 0) throw new Error('No such entry');
		const restored = new Map<string, unknown>(
			group.map((i) => [
				ITEM + i.id,
				{ ...records.items.get(i.id), t: undefined },
			])
		);
		// What does not open keeps its folder: only the time is dropped
		const vault = vaults.get(stored.v);
		const content = await openContent(id, stored, vaults);
		const parentId =
			content && content.type !== 'tag' ? content.parentId : null;
		const dropped =
			parentId !== null &&
			(!records.items.has(parentId) ||
				isGone(records, parentId, stored.v) ||
				// Another device may have moved it into this one
				!canMove(readable([...items, ...group]), id, parentId));
		if (content && vault && dropped)
			restored.set(
				ITEM + id,
				await sealItem(stored.v, vault.key, id, {
					...content,
					parentId: null,
				})
			);
		await writeRecords(method, Object.fromEntries(restored));
		return dropped;
	});
}

// For good: the given ones with what was deleted along with them, or all of
// the account, also what does not open
async function emptyTrash(ids?: string[]): Promise<void> {
	await withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		let gone: string[];
		if (ids) {
			const { trash } = await openItems(records, vaults, opened);
			gone = ids.flatMap((id) => trashGroup(trash, id).map((i) => i.id));
		} else
			gone = [...records.items]
				.filter(
					([, { v, t }]) =>
						isTrashed(t) &&
						records.vaults.get(v)?.account === opened.accountId
				)
				.map(([id]) => id);
		await writeRecords(
			method,
			{},
			gone.map((id) => ITEM + id)
		);
	});
}

// For good, past the trash: what does not open or does not fit in there. The
// list follows as after `moveToTrash`.
async function remove(id: string): Promise<void> {
	await withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		// From the storage: another page may have added a child
		const vaultId = records.items.get(id)?.v;
		const owner = records.vaults.get(vaultId ?? '')?.account;
		if (owner !== undefined && owner !== opened.accountId)
			throw new Error('No such vault');
		const { items } = await openItems(records, vaults, opened);
		const all = readable(items).filter((i) => i.vaultId === vaultId);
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
		trash: _trash,
		vaults: _vaults,
		load,
		save,
		moveItem,
		moveToTrash,
		restore,
		emptyTrash,
		remove,
		createVault,
		renameVault,
		deleteVault,
		hasVaultRecord,
	};
}
