import { computed, ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ImportNode } from '../utils/bookmarksHtml';
import { readable } from '../utils/items';
import { StorageError } from '../utils/records';
import { planImport } from '../utils/transfer';
import { useItems } from './useItems';

// What importing `nodes` into the chosen vault adds, and the import itself
export function useImport(nodes: () => ImportNode[]) {
	const { t } = useI18n();
	const { items, tags, vaults, load, addAll } = useItems();

	// A vault which is gone is the first one
	const chosen = ref('');
	const vaultId = computed({
		get: () =>
			(vaults.value.find((v) => v.id === chosen.value) ?? vaults.value[0])
				?.id ?? '',
		set: (id: string) => (chosen.value = id),
	});
	const plan = computed(() =>
		planImport(
			nodes(),
			{
				vaultId: vaultId.value,
				items: readable(items.value),
				tags: tags.value,
			},
			t('transfer.unnamed')
		)
	);

	const busy = ref(false);
	const failed = shallowRef<unknown>(null);
	// How many bookmarks were added, unless it failed or runs already
	async function submit(): Promise<number | undefined> {
		if (busy.value) return;
		failed.value = null;
		busy.value = true;
		try {
			const shown = vaultId.value;
			// Another window may have saved some of them meanwhile
			await load();
			if (vaultId.value !== shown) throw new StorageError('noVault');
			const { items: entries, newTags, added } = plan.value;
			if (entries.length > 0) await addAll(entries, newTags);
			return added;
		} catch (error) {
			failed.value = error;
		} finally {
			busy.value = false;
		}
	}

	return { vaultId, plan, busy, failed, submit };
}
