import { ref, computed } from 'vue';
import type { Item, SavingMethod } from '../types/items';
import { encryptWithKey, decryptWithKey } from '../utils/crypto';
import { useAuth } from './useAuth';

const INDEX_KEY = 'items:index';
const SYNC_ITEM_LIMIT = 412;

export function useItems(savingMethod: SavingMethod) {
	const items = ref<Item[]>([]);
	const { vaultKey } = useAuth();

	function area() {
		return savingMethod === 'browsercloud'
			? browser.storage.sync
			: browser.storage.local;
	}

	async function load() {
		if (!vaultKey.value) throw new Error('Not unlocked');

		const result = (await area().get(INDEX_KEY)) as Record<string, unknown>;
		const ids: string[] = (result[INDEX_KEY] as string[] | undefined) ?? [];

		if (ids.length === 0) return;

		const data = (await area().get(
			ids.map((id) => `item:${id}`)
		)) as Record<string, unknown>;

		const loaded: Item[] = [];
		for (const id of ids) {
			const encrypted = data[`item:${id}`] as string | undefined;
			if (encrypted) {
				try {
					loaded.push(
						JSON.parse(
							await decryptWithKey(encrypted, vaultKey.value)
						)
					);
				} catch {
					// Beschädigten Eintrag überspringen
				}
			}
		}
		items.value = loaded;
	}

	async function save(item: Item) {
		if (!vaultKey.value) throw new Error('Not unlocked');

		const result = (await area().get(INDEX_KEY)) as Record<string, unknown>;
		const ids: string[] = (result[INDEX_KEY] as string[] | undefined) ?? [];

		if (!ids.includes(item.id)) {
			if (
				savingMethod === 'browsercloud' &&
				ids.length >= SYNC_ITEM_LIMIT
			) {
				throw new Error('SYNC_LIMIT_REACHED');
			}
			await area().set({ [INDEX_KEY]: [...ids, item.id] });
		}

		await area().set({
			[`item:${item.id}`]: await encryptWithKey(
				JSON.stringify(item),
				vaultKey.value
			),
		});

		const idx = items.value.findIndex((i) => i.id === item.id);
		if (idx >= 0) items.value[idx] = item;
		else items.value.push(item);
	}

	async function remove(id: string) {
		const toDelete = collectDescendants(id);

		const result = (await area().get(INDEX_KEY)) as Record<string, unknown>;
		const ids: string[] = (
			(result[INDEX_KEY] as string[] | undefined) ?? []
		).filter((i: string) => !toDelete.includes(i));
		await area().set({ [INDEX_KEY]: ids });
		await area().remove(toDelete.map((i) => `item:${i}`));

		items.value = items.value.filter((i) => !toDelete.includes(i.id));
	}

	function collectDescendants(id: string): string[] {
		const result = [id];
		for (const child of items.value.filter((i) => i.parentId === id)) {
			result.push(...collectDescendants(child.id));
		}
		return result;
	}

	function inFolder(parentId: string | null) {
		return computed(() =>
			items.value
				.filter((i) => i.parentId === parentId)
				.sort((a, b) => {
					if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
					return a.createdAt - b.createdAt;
				})
		);
	}

	return { items, load, save, remove, inFolder };
}
