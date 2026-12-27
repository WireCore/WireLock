import { ref } from 'vue';
import { beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { StorageError } from '../utils/records';
import type { ReadableItem } from '../types/items';

const notify = vi.fn();
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../utils/toast', () => ({ notify }));

const moveItem = vi.fn();
const vaults = ref([{ id: 'a' }, { id: 'b' }]);
vi.mock('./useItems', () => ({
	useItems: () => ({ vaults, moveItem, mayIn: () => true }),
}));

beforeEach(() => fakeBrowser.reset());

it.each([
	['movedShared', 'storage.turned'],
	['closed', undefined],
] as const)('says why a drop was refused: %s', async (code, description) => {
	const { useDragMove } = await import('./useDragMove');
	const item = {
		...{ id: 'x', type: 'note', title: 'x', content: '' },
		...{ vaultId: 'a', parentId: null, createdAt: 1 },
	} as ReadableItem;
	const drag = useDragMove(ref([item]), () => {});
	moveItem.mockRejectedValue(new StorageError(code));
	const event = { preventDefault() {} } as DragEvent;
	drag.source(item).onDragstart(event);
	await drag.target(null, 'b').onDrop(event);
	expect(notify).toHaveBeenLastCalledWith({
		...{ title: 'entry.moveFailed', description, type: 'error' },
	});
});
