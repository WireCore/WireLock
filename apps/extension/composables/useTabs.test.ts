import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { bookmark, closePages, openVault, vaultData } from '../test/pages';
import { onPage, setRight, team, work } from '../test/orgSteps';
import { keepNull } from '../test/storage';
import type { Bookmark, SavingMethod } from '../types/items';
import { childrenOf, folderUrls, readable } from '../utils/items';
import { SYNC_QUOTA, SYNC_RESERVE } from '../utils/records';

const query = vi.fn();
const getWindow = vi.fn();
beforeEach(() => {
	fakeBrowser.reset();
	keepNull();
	vi.spyOn(fakeBrowser.runtime, 'getURL').mockImplementation(
		(path: string) => `chrome-extension://id${path}`
	);
	vi.spyOn(fakeBrowser.tabs, 'query').mockImplementation(query);
	query.mockReset().mockResolvedValue([]);
	vi.spyOn(fakeBrowser.windows, 'get').mockImplementation(getWindow);
	getWindow.mockReset().mockResolvedValue({});
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const tabs = async () => (await import('./useTabs')).useTabs();
async function open(method: SavingMethod = 'local') {
	const page = await openVault(method);
	await page.store.load();
	return { ...page, ...(await tabs()) };
}
const openTab = (id: number, url: string, title = `Tab ${id}`) => ({
	...{ id, url, title },
	isSaved: false,
});
const THREE = [
	openTab(1, 'https://c.example/'),
	openTab(2, 'https://a.example/'),
	openTab(3, 'https://b.example/'),
];

describe('readTabs', () => {
	it('leaves out what cannot be saved, and the second one of an address', async () => {
		const { readTabs } = await open();
		query.mockResolvedValue(
			[
				'https://b.example/',
				'chrome-extension://id/app.html',
				'about:blank',
				'about:config',
				'chrome://newtab/',
				undefined,
				'https://a.example/x',
				'http://www.b.example/?utm_source=x#top',
			].map((url, id) => ({ id, url, title: `Tab ${id}` }))
		);
		expect(await readTabs()).toEqual([
			openTab(0, 'https://b.example/'),
			openTab(6, 'https://a.example/x'),
		]);
	});

	it('asks for this window, or for the one it is given', async () => {
		const { readTabs } = await open();
		await readTabs();
		expect(query).toHaveBeenLastCalledWith({ currentWindow: true });
		await readTabs(7);
		expect(query).toHaveBeenLastCalledWith({ windowId: 7 });
	});

	it('says that the window it is given has been closed', async () => {
		const { readTabs } = await open();
		getWindow.mockRejectedValue(new Error('No window with id: 7.'));
		await expect(readTabs(7)).rejects.toMatchObject({
			name: 'ClosedWindowError',
		});
		expect(getWindow).toHaveBeenCalledWith(7);
	});

	it('knows what is saved already, by the page and not by the letter', async () => {
		const { add, readTabs } = await open();
		await add(bookmark());
		query.mockResolvedValue([
			{ id: 1, url: 'http://www.example.com/#top', title: 'Known' },
			{ id: 2, url: 'https://example.com/other', title: ' ' },
		]);
		expect(await readTabs()).toMatchObject([
			{ id: 1, isSaved: true },
			// Without a title it is named by its address
			{ id: 2, isSaved: false, title: 'example.com/other' },
		]);
	});
});

describe('saveTabs', () => {
	it('writes the folder and its bookmarks at once, in the order of the tabs', async () => {
		const { store, saveTabs } = await open();
		// Already one of `keepNull`, with what it was called with
		const set = vi.spyOn(fakeBrowser.storage.local, 'set').mockClear();
		const [{ id: vaultId }] = store.vaults.value;
		expect(await saveTabs(THREE, ' Research ', vaultId)).toBe(3);
		const writes = set.mock.calls
			.map(([data]) => Object.keys(data))
			.filter((keys) => keys.some((key) => key.startsWith('wl1:')));
		expect(writes).toHaveLength(1);
		expect(writes[0]).toHaveLength(4);

		await store.load();
		// In any order, as Chrome gives them by their random ids
		const items = readable(store.items.value).reverse();
		const [folder, ...more] = childrenOf(items, null);
		expect(more).toEqual([]);
		expect(folder).toMatchObject({ type: 'folder', name: 'Research' });
		expect(folderUrls(items, folder.id)).toEqual(THREE.map((i) => i.url));
		expect(
			childrenOf(items, folder.id).map((i) => (i as Bookmark).title)
		).toEqual(['Tab 1', 'Tab 2', 'Tab 3']);
	});

	it('writes them into the vault it is given', async () => {
		const { store, saveTabs } = await open();
		const { id: vaultId } = await store.createVault('Work');
		await saveTabs(THREE, 'Research', vaultId);
		await store.load();
		expect(store.items.value.map((item) => item.vaultId)).toEqual(
			Array.from({ length: 4 }, () => vaultId)
		);
	});

	it('leaves nothing behind when the browser cloud is full', async () => {
		const { store, saveTabs } = await open('browsercloud');
		const { sync } = fakeBrowser.storage;
		const used = JSON.stringify(await sync.get(null)).length;
		await sync.set({ fill: 'x'.repeat(SYNC_QUOTA - SYNC_RESERVE - used) });
		const before = await vaultData('sync');
		await expect(
			saveTabs(THREE, 'Research', store.vaults.value[0].id)
		).rejects.toMatchObject({ name: 'StorageError', code: 'full' });
		expect(await vaultData('sync')).toEqual(before);
		expect(store.items.value).toEqual([]);
	});

	it('names the tabs which are too large for the browser cloud', async () => {
		const { store, saveTabs } = await open('browsercloud');
		const [{ id: vaultId }] = store.vaults.value;
		const large = openTab(4, `https://d.example/?${'x'.repeat(9_000)}`);
		const before = await vaultData('sync');
		await expect(
			saveTabs([...THREE, large], 'Research', vaultId)
		).rejects.toMatchObject({ code: 'itemTooLarge', tabs: [large] });
		expect(await vaultData('sync')).toEqual(before);
		// The folder itself is no tab
		await expect(
			saveTabs(THREE, 'x'.repeat(9_000), vaultId)
		).rejects.not.toHaveProperty('tabs');
		expect(await saveTabs(THREE, 'Research', vaultId)).toBe(3);
	});

	it('refuses a shared vault which is only for reading', async () => {
		const { org, ben, id } = await team();
		setRight(org, id, 'ben', 'read');
		await work(ben);
		await onPage(ben, async ({ store }) => {
			const { saveTabs } = await tabs();
			const before = store.items.value;
			await expect(saveTabs(THREE, 'Research', id)).rejects.toMatchObject(
				{ code: 'right' }
			);
			await store.load();
			expect(store.items.value).toEqual(before);
		});
	});
});
