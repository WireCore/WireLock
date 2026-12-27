import { ref, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { canMove } from '../utils/items';
import { StorageError } from '../utils/records';
import { notify } from '../utils/toast';
import type { ReadableItem } from '../types/items';
import { useItems } from './useItems';

// Drag and drop; by keyboard the folder field of the forms does the same
// A target is a folder, or the top level: of `vaultId`, else of the vault in
// which the entry lies
export function useDragMove(items: Ref<ReadableItem[]>) {
	const { t } = useI18n();
	const { moveItem } = useItems();
	const dragging = ref<string | null>(null);
	const dropTarget = ref<string | null>(null);

	function dragStart(event: DragEvent, id: string) {
		dragging.value = id;
		if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
	}
	function dragEnd() {
		dragging.value = dropTarget.value = null;
	}
	function dragOver(
		event: DragEvent,
		target: string | null,
		vaultId?: string
	) {
		if (!dragging.value || !canMove(items.value, dragging.value, target))
			return;
		event.preventDefault();
		dropTarget.value = target ?? vaultId ?? '';
	}
	async function drop(
		event: DragEvent,
		target: string | null,
		vaultId?: string
	) {
		event.preventDefault();
		const item = items.value.find((i) => i.id === dragging.value);
		dragEnd();
		if (!item || !canMove(items.value, item.id, target)) return;
		const folder = items.value.find((i) => i.id === target);
		try {
			await moveItem(item.id, {
				vaultId: folder?.vaultId ?? vaultId ?? item.vaultId,
				parentId: target,
			});
		} catch (error) {
			const code = error instanceof StorageError ? error.code : '';
			const titles = new Map([
				['cycle', 'folder.cycle'],
				['full', 'storage.full'],
				['itemTooLarge', 'settings.itemLimit'],
				['shared', 'storage.shared'],
			]);
			notify({
				title: t(titles.get(code) ?? 'entry.moveFailed'),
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
	const target = (folderId: string | null, vaultId?: string) => ({
		onDragover: (event: DragEvent) => dragOver(event, folderId, vaultId),
		onDragleave: () => (dropTarget.value = null),
		onDrop: (event: DragEvent) => drop(event, folderId, vaultId),
	});
	const isOver = (folderId: string | null, vaultId?: string) =>
		dropTarget.value === (folderId ?? vaultId ?? '');

	return { dragging, source, target, isOver };
}
