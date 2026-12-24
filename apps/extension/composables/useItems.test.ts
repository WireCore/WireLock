import { describe, it, expect, beforeEach, vi } from 'vitest';
import { effectScope } from 'vue';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { Item } from '../types/items';

const PASSWORD = 'correct horse';

const bookmark = (id: string, parentId: string | null = null): Item => ({
	id,
	type: 'bookmark',
	title: id,
	url: 'https://example.com',
	parentId,
	createdAt: 1,
});

// An unlocked page with its own module singletons
async function openPage() {
	vi.resetModules();
	const { useAuth } = await import('./useAuth');
	const { useItems } = await import('./useItems');
	const auth = useAuth();
	if (!(await auth.restoreSession(browser.storage.local)))
		await auth.setup(PASSWORD, browser.storage.local);
	return { auth, useItems };
}

async function storedIds() {
	const result = await browser.storage.local.get('items:index');
	return result['items:index'];
}

describe('useItems', () => {
	beforeEach(() => {
		fakeBrowser.reset();
	});

	it('loses no id when two pages save at the same time', async () => {
		const first = (await openPage()).useItems();
		const second = (await openPage()).useItems();
		await Promise.all([
			first.save(bookmark('a')),
			second.save(bookmark('b')),
			first.save(bookmark('c')),
		]);
		expect(((await storedIds()) as string[]).sort()).toEqual([
			'a',
			'b',
			'c',
		]);
		await vi.waitFor(() => {
			expect(first.items.value).toHaveLength(3);
			expect(second.items.value).toHaveLength(3);
		});
	});

	it('shows what another page writes, down to an empty list', async () => {
		const first = (await openPage()).useItems();
		const second = (await openPage()).useItems();
		await second.save(bookmark('a'));
		await vi.waitFor(() =>
			expect(first.items.value).toEqual([bookmark('a')])
		);
		await second.remove('a');
		await vi.waitFor(() => expect(first.items.value).toEqual([]));
		await first.load();
		expect(first.items.value).toEqual([]);
	});

	it('removes descendants that this page has not loaded yet', async () => {
		const { useItems } = await openPage();
		const store = useItems();
		await store.save({
			id: 'f',
			type: 'folder',
			name: 'f',
			parentId: null,
			createdAt: 1,
		});
		const other = (await openPage()).useItems();
		await other.save(bookmark('child', 'f'));
		store.items.value = store.items.value.filter((i) => i.id === 'f');
		await store.remove('f');
		expect(await storedIds()).toEqual([]);
		expect(await browser.storage.local.get('item:child')).toEqual({
			'item:child': undefined,
		});
	});

	it('rejects when the storage fails and changes nothing', async () => {
		const store = (await openPage()).useItems();
		await store.save(bookmark('a'));
		const before = await browser.storage.local.get(null);
		const set = vi
			.spyOn(browser.storage.local, 'set')
			.mockRejectedValue(new Error('QUOTA'));
		await expect(store.save(bookmark('b'))).rejects.toThrow('QUOTA');
		set.mockRestore();
		expect(store.items.value).toEqual([bookmark('a')]);
		expect(await browser.storage.local.get(null)).toEqual(before);
	});

	it('resolves a superseded load only once the items are there', async () => {
		const { useItems } = await openPage();
		await useItems().save(bookmark('a'));
		const store = useItems();

		const first = store.load();
		const second = store.load();
		await first;

		expect(store.items.value).toEqual([bookmark('a')]);
		await second;
	});

	it('stops listening when the scope ends', async () => {
		const { useItems } = await openPage();
		const scope = effectScope();
		const inScope = scope.run(() => useItems())!;
		const writer = useItems();
		scope.stop();
		await writer.save(bookmark('a'));
		await writer.load();
		expect(inScope.items.value).toEqual([]);
	});

	it('keeps an item visible whose folder was deleted meanwhile', async () => {
		const store = (await openPage()).useItems();
		await store.save(bookmark('a', 'gone'));
		expect(store.items.value).toEqual([bookmark('a')]);
		await store.load();
		expect(store.items.value).toEqual([bookmark('a')]);
	});

	it('refuses a move into a folder which has become its own child', async () => {
		const folder = (id: string, parentId: string | null = null): Item => ({
			id,
			type: 'folder',
			name: id,
			parentId,
			createdAt: 1,
		});
		const { useItems } = await openPage();
		const store = useItems();
		await store.save(folder('a'));
		await store.save(folder('b'));
		// Another page moves b into a; this one does not know yet
		const other = (await openPage()).useItems();
		await other.save(folder('b', 'a'));
		const before = await browser.storage.local.get(null);

		await expect(store.save(folder('a', 'b'))).rejects.toThrow('CYCLE');

		expect(await browser.storage.local.get(null)).toEqual(before);
	});
});
