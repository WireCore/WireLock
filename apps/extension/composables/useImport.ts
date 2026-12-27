import { computed, ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ImportNode } from '../utils/bookmarksHtml';
import { readable } from '../utils/items';
import { StorageError } from '../utils/records';
import { planImport, type ImportPlan } from '../utils/transfer';
import { useItems } from './useItems';

// What importing `nodes` into the chosen vault adds, and the import itself
export function useImport(nodes: () => ImportNode[]) {
	const { t } = useI18n();
	const { items, tags, ownVaults, load, addAll } = useItems();

	// A vault which is gone is the first one
	const chosen = ref('');
	const vaultId = computed({
		get: () =>
			(
				ownVaults.value.find((v) => v.id === chosen.value) ??
				ownVaults.value[0]
			)?.id ?? '',
		set: (id: string) => (chosen.value = id),
	});
	// Kept while it is written: what it adds would else be planned again
	const fixed = shallowRef<ImportPlan>();
	const plan = computed(
		() =>
			fixed.value ??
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
	// Ends this import: its view or dialog is left after it.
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
			fixed.value = plan.value;
			const { items: entries, newTags, added } = fixed.value;
			if (entries.length > 0) await addAll(entries, newTags);
			return added;
		} catch (error) {
			fixed.value = undefined;
			failed.value = error;
		} finally {
			busy.value = false;
		}
	}

	return { vaultId, plan, busy, failed, submit };
}
