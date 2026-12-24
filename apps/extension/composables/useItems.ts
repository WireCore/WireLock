import { ref, getCurrentScope, onScopeDispose } from 'vue';
import type { Item } from '../types/items';
import { encryptWithKey, decryptWithKey } from '../utils/crypto';
import { descendantIds } from '../utils/items';
import { useAuth } from './useAuth';
import { useApp, storedMethod, areaName, areaOf } from './useApp';

const INDEX_KEY = 'items:index';
const SYNC_ITEM_LIMIT = 412;

// Every access to the index, across all pages
function withItemsLock<T>(task: () => Promise<T>): Promise<T> {
	return navigator.locks.request('wirelock-items', task);
}

async function currentArea() {
	const method = await storedMethod();
	return { method, area: areaOf(method) };
}

type Area = Awaited<ReturnType<typeof currentArea>>['area'];

// Call inside the items lock
async function readStored(area: Area) {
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
	const { vaultKey } = useAuth();
	const { savingMethod } = useApp();
	let generation = 0;

	function requireKey(): CryptoKey {
		if (!vaultKey.value) throw new Error('Not unlocked');
		return vaultKey.value;
	}

	async function load() {
		const key = requireKey();
		const call = ++generation;
		const stored = await withItemsLock(async () =>
			readStored((await currentArea()).area)
		);
		const loaded = await decryptItems(stored, key);
		// A newer call has read newer data
		if (call === generation) items.value = loaded;
	}

	async function save(item: Item) {
		const key = requireKey();
		const encrypted = await encryptWithKey(JSON.stringify(item), key);

		await withItemsLock(async () => {
			const { method, area } = await currentArea();
			const result = await area.get<Record<string, unknown>>(INDEX_KEY);
			const ids = (result[INDEX_KEY] as string[] | undefined) ?? [];
			const isNew = !ids.includes(item.id);
			if (
				isNew &&
				method === 'browsercloud' &&
				ids.length >= SYNC_ITEM_LIMIT
			) {
				throw new Error('SYNC_LIMIT_REACHED');
			}
			// One call: index and item are written together or not at all
			await area.set({
				[`item:${item.id}`]: encrypted,
				...(isNew && { [INDEX_KEY]: [...ids, item.id] }),
			});
		});

		const idx = items.value.findIndex((i) => i.id === item.id);
		if (idx >= 0) items.value[idx] = item;
		else items.value.push(item);
	}

	async function remove(id: string) {
		const key = requireKey();
		const toDelete = await withItemsLock(async () => {
			const { area } = await currentArea();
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
