import { ref, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { canMove } from '../utils/items';
import { StorageError } from '../utils/records';
import { notify } from '../utils/toast';
import type { ReadableItem } from '../types/items';

// Drag and drop; by keyboard the folder field of the forms does the same
export function useDragMove(
	items: Ref<ReadableItem[]>,
	save: (item: ReadableItem) => Promise<unknown>
) {
	const { t } = useI18n();
	const dragging = ref<string | null>(null);
	const dropTarget = ref<string | null>(null);

	function dragStart(event: DragEvent, id: string) {
		dragging.value = id;
		if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
	}
	function dragEnd() {
		dragging.value = dropTarget.value = null;
	}
	function dragOver(event: DragEvent, target: string | null) {
		if (!dragging.value || !canMove(items.value, dragging.value, target))
			return;
		event.preventDefault();
		dropTarget.value = target ?? '';
	}
	async function drop(event: DragEvent, target: string | null) {
		event.preventDefault();
		const item = items.value.find((i) => i.id === dragging.value);
		dragEnd();
		if (!item || item.parentId === target) return;
		if (!canMove(items.value, item.id, target)) return;
		try {
			await save({ ...item, parentId: target });
		} catch (error) {
			const code = error instanceof StorageError ? error.code : '';
			const titles = new Map([
				['cycle', 'folder.cycle'],
				['full', 'storage.full'],
				['itemTooLarge', 'settings.itemLimit'],
			]);
			notify({
				title: t(titles.get(code) ?? 'entry.saveFailed'),
				description:
					code === 'full' ? t('storage.fullText') : undefined,
				type: 'error',
			});
		}
	}

	// To bind to what can be dragged, and to what takes a drop
	const source = (id: string) => ({
		draggable: true,
		onDragstart: (event: DragEvent) => dragStart(event, id),
		onDragend: dragEnd,
	});
	const target = (folderId: string | null) => ({
		onDragover: (event: DragEvent) => dragOver(event, folderId),
		onDragleave: () => (dropTarget.value = null),
		onDrop: (event: DragEvent) => drop(event, folderId),
	});
	const isOver = (folderId: string | null) =>
		dropTarget.value === (folderId ?? '');

	return { dragging, source, target, isOver };
}
