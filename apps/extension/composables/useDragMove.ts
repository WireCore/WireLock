import { ref, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { canMove } from '../utils/items';
import { StorageError } from '../utils/records';
import { notify } from '../utils/toast';
import type { Place, ReadableItem } from '../types/items';
import { mayMove } from '../utils/rights';
import { useItems } from './useItems';

// Drag and drop; by keyboard the folder field of the forms does the same
// A target is a folder, or the top level: of `vaultId`, else of the vault in
// which the entry lies. `ask`: for a move into or out of a vault of an organisation,
// which needs an answer first
export function useDragMove(
	items: Ref<ReadableItem[]>,
	ask: (item: ReadableItem, to: Place) => void
) {
	const { t } = useI18n();
	const { vaults, moveItem, mayIn } = useItems();
	const dragging = ref<string | null>(null);
	const dropTarget = ref<string | null>(null);

	function dragStart(event: DragEvent, id: string) {
		dragging.value = id;
		if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
	}
	const vaultOf = (id: string) => vaults.value.find((v) => v.id === id);
	const isAllowed = (item: ReadableItem, to: Place) =>
		canMove(items.value, item.id, to.parentId) &&
		(item.vaultId === to.vaultId
			? mayIn(to.vaultId)
			: mayMove(vaultOf(item.vaultId), vaultOf(to.vaultId)));
	// What is dragged, and where to, if it may go there
	function moveTo(target: string | null, vaultId?: string) {
		const item = items.value.find((i) => i.id === dragging.value);
		if (!item) return undefined;
		const folder = items.value.find((i) => i.id === target);
		const to = {
			vaultId: folder?.vaultId ?? vaultId ?? item.vaultId,
			parentId: target,
		};
		return isAllowed(item, to) ? { item, to } : undefined;
	}
	function dragEnd() {
		dragging.value = dropTarget.value = null;
	}
	function dragOver(
		event: DragEvent,
		target: string | null,
		vaultId?: string
	) {
		if (!moveTo(target, vaultId)) return;
		event.preventDefault();
		dropTarget.value = target ?? vaultId ?? '';
	}
	async function drop(
		event: DragEvent,
		target: string | null,
		vaultId?: string
	) {
		event.preventDefault();
		const move = moveTo(target, vaultId);
		dragEnd();
		if (!move) return;
		const { item, to } = move;
		const isShared = [item, to].some((i) => vaultOf(i.vaultId)?.shared);
		if (item.vaultId !== to.vaultId && isShared) return ask(item, to);
		try {
			await moveItem(item.id, to);
		} catch (error) {
			const code = error instanceof StorageError ? error.code : '';
			const titles = new Map([
				['cycle', 'folder.cycle'],
				['full', 'storage.full'],
				['itemTooLarge', 'settings.itemLimit'],
				['right', 'storage.right'],
			]);
			notify({
				title: t(titles.get(code) ?? 'entry.moveFailed'),
				description:
					code === 'full'
						? t('storage.fullText')
						: code === 'movedShared'
							? t('storage.turned')
							: undefined,
				type: 'error',
			});
		}
	}

	// To bind to what can be dragged, and to what takes a drop
	const source = ({ id, vaultId }: ReadableItem) => ({
		draggable: mayIn(vaultId),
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
