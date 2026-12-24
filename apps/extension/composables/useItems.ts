import { ref, getCurrentScope, onScopeDispose } from 'vue';
import type { Item } from '../types/items';
import { encryptWithKey, decryptWithKey } from '../utils/crypto';
import { canMove, descendantIds } from '../utils/items';
import {
	INDEX_KEY,
	areaName,
	areaOf,
	withItemsLock,
	type StorageArea,
} from '../utils/vault';
import { useAuth } from './useAuth';
import { useApp, storedMethod } from './useApp';

const SYNC_ITEM_LIMIT = 412;

async function currentArea() {
	const method = await storedMethod();
	return { method, area: areaOf(method) };
}

// Call inside the items lock
async function readStored(area: StorageArea) {
	const index = await area.get<Record<string, unknown>>(INDEX_KEY);
	const ids = (index[INDEX_KEY] as string[] | undefined) ?? [];
	const data =
		ids.length > 0
			? await area.get<Record<string, unknown>>(
					ids.map((id) => `item:${id}`)
				)
			: {};
	return { ids, data };
}

async function decryptItems(
	{ ids, data }: Awaited<ReturnType<typeof readStored>>,
	key: CryptoKey
): Promise<Item[]> {
	const items: Item[] = [];
	for (const id of ids) {
		const encrypted = data[`item:${id}`] as string | undefined;
		if (!encrypted) continue;
		try {
			items.push(
				JSON.parse(await decryptWithKey(encrypted, key)) as Item
			);
		} catch {
			// Skip the corrupted item
		}
	}
	return items;
}

export function useItems() {
	const items = ref<Item[]>([]);
	const { vaultKey, confirmVault } = useAuth();
	const { savingMethod } = useApp();
	let generation = 0;
	let newest: Promise<void>;

	function requireKey(): CryptoKey {
		if (!vaultKey.value) throw new Error('Not unlocked');
		return vaultKey.value;
	}

	async function read(call: number) {
		const key = requireKey();
		const stored = await withItemsLock(async () =>
			readStored((await currentArea()).area)
		);
		const loaded = await decryptItems(stored, key);
		// A newer call has read newer data
		if (call === generation) items.value = loaded;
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

	// Call inside the items lock. The area to write to, but never with the key
	// of another vault.
	async function writableArea() {
		const current = await currentArea();
		if (!(await confirmVault(current.area)))
			throw new Error('Not unlocked');
		return current;
	}

	async function save(item: Item) {
		const key = requireKey();

		const saved = await withItemsLock(async () => {
			const { method, area } = await writableArea();
			const result = await area.get<Record<string, unknown>>(INDEX_KEY);
			const ids = (result['items:index'] as string[] | undefined) ?? [];
			const isNew = !ids.includes(item.id);
			if (
				isNew &&
				method === 'browsercloud' &&
				ids.length >= SYNC_ITEM_LIMIT
			) {
				throw new Error('SYNC_LIMIT_REACHED');
			}
			// Its folder is gone: without a parent it stays visible
			const stored =
				item.parentId !== null && !ids.includes(item.parentId)
					? { ...item, parentId: null }
					: item;
			// Under the lock: another page may have moved the target into it
			if (stored.type === 'folder' && stored.parentId !== null) {
				const all = await decryptItems(await readStored(area), key);
				const before = all.find((i) => i.id === stored.id);
				if (
					before?.parentId !== stored.parentId &&
					!canMove(all, stored.id, stored.parentId)
				)
					throw new Error('CYCLE');
			}
			// One call: index and item are written together or not at all
			await area.set({
				[`item:${item.id}`]: await encryptWithKey(
					JSON.stringify(stored),
					requireKey()
				),
				...(isNew && { [INDEX_KEY]: [...ids, item.id] }),
			});
			return stored;
		});

		const idx = items.value.findIndex((i) => i.id === saved.id);
		if (idx >= 0) items.value[idx] = saved;
		else items.value.push(saved);
	}

	async function remove(id: string) {
		const key = requireKey();
		const toDelete = await withItemsLock(async () => {
			const { area } = await writableArea();
			// From the storage: another page may have added a child
			const stored = await readStored(area);
			const gone = descendantIds(await decryptItems(stored, key), id);
			await area.set({
				[INDEX_KEY]: stored.ids.filter((i) => !gone.includes(i)),
			});
			await area.remove(gone.map((i) => `item:${i}`));
			return gone;
		});
		items.value = items.value.filter((i) => !toDelete.includes(i.id));
	}

	// Writes of other pages
	function onChanged(changes: Record<string, unknown>, changed: string) {
		if (changed !== areaName(savingMethod.value) || !vaultKey.value) return;
		if (
			Object.keys(changes).some(
				(k) => k === INDEX_KEY || k.startsWith('item:')
			)
		)
			// eslint-disable-next-line no-console -- only trace of a failed reload; the list keeps its last state
			void load().catch((e) => console.error('[WireLock]', e));
	}
	browser.storage.onChanged.addListener(onChanged);
	if (getCurrentScope())
		onScopeDispose(() =>
			browser.storage.onChanged.removeListener(onChanged)
		);

	return { items, load, save, remove };
}
