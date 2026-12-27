import { computed, ref, watch } from 'vue';
import type { Place } from '../types/items';
import { canMove, readable } from '../utils/items';
import { StorageError } from '../utils/records';
import { useItems } from './useItems';

// Instead of the vault which an entry was in: no id is like this
const NOWHERE = 'nowhere';

// The vault and the folder which a form chooses for an entry
export function usePlace() {
	const {
		items: stored,
		vaults,
		ownVaults,
		load,
		hasVaultRecord,
	} = useItems();
	const items = computed(() => readable(stored.value));

	let id = '';
	// Of the vaults seen here: one may be gone from the list by the time it is refused
	const shared = new Set<string>();
	const start = ref<Place>({ vaultId: '', parentId: null });
	const place = ref(start.value);
	const changed = computed(
		() =>
			place.value.vaultId !== start.value.vaultId ||
			place.value.parentId !== start.value.parentId
	);

	// A place without a vault takes the first private one as soon as there is one
	function settleVault() {
		for (const v of vaults.value) if (v.shared) shared.add(v.id);
		const vaultId = ownVaults.value[0]?.id;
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
		if (!now || changed.value) return;
		// Across the border of an organisation it is another entry with this id
		const { vaultId } = start.value;
		const isOther =
			now.vaultId !== vaultId &&
			(shared.has(now.vaultId) || shared.has(vaultId));
		if (!isOther) begin(id, now);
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
			vaultId: vaultId || ownVaults.value[0]?.id || '',
			parentId: gone ? null : parentId,
		};
	}

	// Where another try goes, which the alert names
	const vaultName = computed(
		() => vaults.value.find((v) => v.id === chosen().vaultId)?.name
	);
	// Returns what to tell the user
	async function refused(error: unknown): Promise<unknown> {
		if (!(error instanceof StorageError)) return error;
		let { vaultId } = chosen();
		if (error.code === 'right') {
			// The choice follows the new rights, but the place stays: the user decides
			await load().catch(() => {});
			return error;
		}
		if (error.code === 'movedShared') {
			await load().catch(() => {});
			// Not into a shared one unasked
			if (!ownVaults.value.some((v) => v.id === vaultId))
				place.value = {
					vaultId: ownVaults.value[0]?.id ?? '',
					parentId: null,
				};
			// Every place is a choice now, and the next try a new entry
			start.value = { vaultId: NOWHERE, parentId: null };
			return error;
		}
		let told = error;
		if (error.code === 'noVault') {
			const gone = vaultId;
			// This page may not know yet
			await load().catch(() => {});
			if (shared.has(gone))
				told = new StorageError(
					(await hasVaultRecord(gone).catch(() => false))
						? 'closed'
						: 'noAccess'
				);
			vaultId = ownVaults.value.find((v) => v.id !== gone)?.id ?? '';
		} else if (error.code !== 'cycle') return error;
		place.value = { vaultId, parentId: null };
		return told;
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
