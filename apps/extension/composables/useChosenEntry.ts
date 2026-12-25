import { computed, ref, watch, type Ref } from 'vue';
import type { Item, Unreadable } from '../types/items';
import { useMedia } from '../utils/media';
import type { Entry, usePageView } from './usePageView';

// The entry whose detail the full page shows, and how: beside the list or in a
// dialog
export function useChosenEntry(
	stored: Ref<Item[]>,
	{ list, query, tagKeys, searching }: ReturnType<typeof usePageView>,
	focusRow: (id: string) => Promise<void>
) {
	// The chosen entry; if it is gone, the first one of the list
	const selectedId = ref<string | null>(null);
	const selected = computed(
		() =>
			stored.value.find(
				(i): i is Entry | Unreadable =>
					i.id === selectedId.value && i.type !== 'folder'
			) ?? list.value[0]
	);
	const indexOf = (id: string) => list.value.findIndex((i) => i.id === id);
	// The entry as it was when editing began: the form outlives a deletion
	// by another window
	const editing = ref<Entry>();
	const shown = computed(() => editing.value ?? selected.value);
	// The detail follows: what no longer matches is not shown beside the results
	watch([query, tagKeys], () => {
		if (!editing.value && indexOf(selectedId.value ?? '') < 0)
			selectedId.value = null;
	});

	// Below 1060px the detail is a dialog. While editing, the layout stays:
	// moving the form would lose its input.
	const narrowNow = useMedia('(max-width: 1060px)');
	const narrow = ref(narrowNow.value);
	const detailOpen = ref(false);
	watch([narrowNow, editing], ([, now], [, before]) => {
		if (now) return;
		const wasColumn = !narrow.value;
		narrow.value = narrowNow.value;
		if (!narrow.value) detailOpen.value = false;
		// The column left with the end of editing: on to its row
		else if (wasColumn && before && selectedId.value && !detailOpen.value)
			void focusRow(selectedId.value);
	});
	// Searched for something else while editing: the detail follows as well
	watch(
		() => !!editing.value,
		(on) => {
			const id = selectedId.value;
			if (on || !id || !searching.value || detailOpen.value) return;
			if (indexOf(id) >= 0) return;
			selectedId.value = null;
			void focusRow(selected.value?.id ?? '');
		}
	);
	watch(detailOpen, (open) => {
		if (!open) editing.value = undefined;
	});
	watch(stored, () => {
		// Gone, or an entry which did not open and is a folder
		if (
			!editing.value &&
			!stored.value.some(
				(i) => i.id === selectedId.value && i.type !== 'folder'
			)
		)
			detailOpen.value = false;
	});

	return {
		selectedId,
		selected,
		shown,
		editing,
		narrow,
		narrowNow,
		detailOpen,
		indexOf,
	};
}
