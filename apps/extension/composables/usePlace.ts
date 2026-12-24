import { computed, ref, watch } from 'vue';
import type { Place } from '../types/items';
import { canMove, readable } from '../utils/items';
import { StorageError } from '../utils/records';
import { useItems } from './useItems';

// The vault and the folder which a form chooses for an entry
export function usePlace() {
	const { items: stored, vaults } = useItems();
	const items = computed(() => readable(stored.value));

	let id = '';
	const start = ref<Place>({ vaultId: '', parentId: null });
	const place = ref(start.value);
	const changed = computed(
		() =>
			place.value.vaultId !== start.value.vaultId ||
			place.value.parentId !== start.value.parentId
	);

	function begin(entryId: string, { vaultId, parentId }: Place) {
		id = entryId;
		start.value = place.value = { vaultId, parentId };
	}
	// Not touched here: a move made meanwhile stays
	watch(items, () => {
		const now = items.value.find((i) => i.id === id);
		if (now && !changed.value) begin(id, now);
	});

	// A folder which the field cannot offer is none; one which has not arrived
	// yet stays
	function settle() {
		const { vaultId, parentId } = place.value;
		if (
			items.value.some((i) => i.id === parentId) &&
			!canMove(items.value, id, parentId)
		)
			place.value = { vaultId, parentId: null };
	}

	// Without a vault the first one, as the field shows
	function chosen(): Place {
		const { vaultId, parentId } = place.value;
		const gone =
			changed.value && !items.value.some((i) => i.id === parentId);
		return {
			vaultId: vaultId || vaults.value[0]?.id || '',
			parentId: gone ? null : parentId,
		};
	}

	// What the fields offer by now, for another try
	function refused(error: unknown) {
		const { vaultId } = place.value;
		if (!vaults.value.some((v) => v.id === vaultId))
			place.value = { vaultId: '', parentId: null };
		else if (error instanceof StorageError && error.code === 'cycle')
			place.value = { vaultId, parentId: null };
	}

	return { place, changed, begin, settle, chosen, refused };
}
