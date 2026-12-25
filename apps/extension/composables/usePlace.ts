import { computed, ref, watch } from 'vue';
import type { Place } from '../types/items';
import { canMove, readable } from '../utils/items';
import { StorageError } from '../utils/records';
import { useItems } from './useItems';

// The vault and the folder which a form chooses for an entry
export function usePlace() {
	const { items: stored, vaults, load } = useItems();
	const items = computed(() => readable(stored.value));

	let id = '';
	const start = ref<Place>({ vaultId: '', parentId: null });
	const place = ref(start.value);
	const changed = computed(
		() =>
			place.value.vaultId !== start.value.vaultId ||
			place.value.parentId !== start.value.parentId
	);

	// A place without a vault takes the first one as soon as there is one
	function settleVault() {
		const vaultId = vaults.value[0]?.id;
		if (!vaultId) return;
		if (!start.value.vaultId) start.value = { ...start.value, vaultId };
		if (!place.value.vaultId) place.value = { ...place.value, vaultId };
	}
	// At once: a submit which has loaded them reads the place next
	watch(vaults, settleVault, { flush: 'sync' });

	function begin(entryId: string, { vaultId, parentId }: Place) {
		id = entryId;
		start.value = place.value = { vaultId, parentId };
		settleVault();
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
			changed.value &&
			!items.value.some(
				(i) =>
					i.id === parentId &&
					i.type === 'folder' &&
					i.vaultId === vaultId
			);
		return {
			vaultId: vaultId || vaults.value[0]?.id || '',
			parentId: gone ? null : parentId,
		};
	}

	// Where another try goes, which the alert names
	const vaultName = computed(
		() => vaults.value.find((v) => v.id === chosen().vaultId)?.name
	);
	async function refused(error: unknown) {
		if (!(error instanceof StorageError)) return;
		let { vaultId } = chosen();
		if (error.code === 'noVault') {
			const gone = vaultId;
			// This page may not know yet
			await load().catch(() => {});
			vaultId = vaults.value.find((v) => v.id !== gone)?.id ?? '';
		} else if (error.code !== 'cycle') return;
		place.value = { vaultId, parentId: null };
	}

	return {
		place,
		start,
		changed,
		begin,
		settle,
		chosen,
		refused,
		vaultName,
	};
}
