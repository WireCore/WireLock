import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	importUserKey,
	openVault as openVaultRecord,
	sealItem,
	type AccountRecord,
	type ItemContent,
	type VaultRecord,
} from '@wirelock/core';
import {
	PASSWORD,
	bookmark,
	folder,
	keyOf,
	onOtherDevice,
	openPage,
	openVault,
	settable,
	vaultData,
	type NewItem,
} from '../test/pages';

const local = () => browser.storage.local;
const locked = { code: 'locked' };

// The open vault, with the keys of the session
async function vault() {
	const data = await vaultData('local');
	const session = await browser.storage.session.get<Record<string, string>>();
	const account = data[
		`wl1:account:${session['session:accountId']}`
	] as AccountRecord;
	const userKey = await importUserKey(
		session['session:userKey'],
		account.publicKey
	);
	const key = await keyOf('local', 'wl1:vault:');
	const id = key.slice('wl1:vault:'.length);
	const opened = await openVaultRecord(id, data[key] as VaultRecord, userKey);
	return { id, ...opened };
}

// Writes entries past the forms, e.g. of a later version
async function put(
	items: Record<string, object>,
	extra: { t?: number; v?: string } = {}
) {
	const { id: vaultId, key } = await vault();
	for (const [id, content] of Object.entries(items)) {
		const record = await sealItem(vaultId, key, id, {
			parentId: null,
			createdAt: 1,
			...content,
		} as ItemContent);
		await local().set({ [`wl1:item:${id}`]: { ...record, ...extra } });
	}
}

const storedIds = async () =>
	Object.keys(await vaultData('local'))
		.filter((key) => key.startsWith('wl1:item:'))
		.map((key) => key.slice('wl1:item:'.length))
		.sort();
const itemRecord = async (id: string) =>
	(await vaultData('local'))[`wl1:item:${id}`];

const unreadable = (id: string) => ({ id, type: 'unreadable', parentId: null });

describe('useItems', () => {
	beforeEach(() => fakeBrowser.reset());
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('loses no entry when two pages save at the same time', async () => {
		const first = await openVault();
		const second = await openPage();
		await Promise.all([
			first.add(bookmark('a')),
			second.add(bookmark('b')),
			first.add(bookmark('c')),
		]);
		expect(await storedIds()).toEqual(['a', 'b', 'c']);
		await vi.waitFor(() => {
			expect(first.store.items.value).toHaveLength(3);
			expect(second.store.items.value).toHaveLength(3);
		});
	});

	it('shows what another page writes, down to an empty list', async () => {
		const first = await openVault();
		const second = await openPage();
		const saved = await second.add(bookmark('a'));
		await vi.waitFor(() =>
			expect(first.store.items.value).toEqual([saved])
		);
		await second.store.remove('a');
		await vi.waitFor(() => expect(first.store.items.value).toEqual([]));
		await first.store.load();
		expect(first.store.items.value).toEqual([]);
	});

	it('removes a folder with all inside, also what this page has not loaded, in one call', async () => {
		const page = await openVault();
		await page.add(folder('f'));
		await page.add(folder('g', 'f'));
		await page.add(bookmark('other'));
		await put({ child: { ...bookmark(), id: undefined, parentId: 'g' } });
		const remove = vi.spyOn(local(), 'remove');

		await page.store.remove('f');

		expect(await storedIds()).toEqual(['other']);
		expect(remove).toHaveBeenCalledOnce();
	});

	it('rejects when the storage fails and changes nothing', async () => {
		const page = await openVault();
		await page.add(bookmark('a'));
		const shown = page.store.items.value;
		const before = await local().get(null);
		const set = vi
			.spyOn(local(), 'set')
			.mockRejectedValue(new Error('BROKEN'));
		await expect(page.add(bookmark('b'))).rejects.toThrow('BROKEN');
		set.mockRestore();
		expect(page.store.items.value).toEqual(shown);
		expect(await local().get(null)).toEqual(before);
	});

	it('resolves a superseded load only once the items are there', async () => {
		await (await openVault()).add(bookmark('a'));
		const { store } = await openPage();

		const first = store.load();
		const second = store.load();
		await first;

		expect(store.items.value).toMatchObject([bookmark('a')]);
		await second;
	});

	it('has one store per page, which is empty once it locks', async () => {
		const page = await openVault();
		await page.add(bookmark('a'));
		const { useItems } = await import('./useItems');
		expect(useItems().items).toBe(page.store.items);
		expect(page.store.vaults.value).toMatchObject([{ name: 'Private' }]);

		// A load which is still at work brings nothing back
		const loading = page.store.load();
		await page.app.lock();
		await loading;

		expect(page.store.items.value).toEqual([]);
		expect(page.store.vaults.value).toEqual([]);
		await expect(page.store.load()).rejects.toMatchObject(locked);
	});

	it('shows nothing of a save which ends after locking', async () => {
		const page = await openVault();
		const item = await page.add();
		const set = local().set.bind(local());
		vi.spyOn(settable('local'), 'set').mockImplementationOnce(
			async (values) => {
				await set(values as Record<string, unknown>);
				await page.app.lock();
			}
		);

		await page.store.save(item);

		expect(page.store.items.value).toEqual([]);
	});

	it('keeps an item visible whose folder was deleted meanwhile', async () => {
		const page = await openVault();
		await page.add(bookmark('a', 'gone'));
		expect(page.store.items.value).toMatchObject([bookmark('a')]);
		expect(await page.list()).toEqual([bookmark('a')]);
	});

	it('keeps the folder of an entry which is saved before the folder arrives', async () => {
		const page = await openVault();
		await page.add(folder('f'));
		await page.add(bookmark('a', 'f'));
		const record = await itemRecord('f');
		await local().remove('wl1:item:f');
		const changed = { ...bookmark('a', 'f'), title: 'Changed' } as NewItem;

		await page.add(changed);
		await local().set({ 'wl1:item:f': record });

		expect(await page.list()).toEqual([changed, folder('f')]);
	});

	it('takes a changed folder which is not there for none', async () => {
		const page = await openVault();
		await page.add(folder('f'));
		await page.add(bookmark('a', 'f'));

		expect(await page.add(bookmark('a', 'gone'))).toMatchObject({
			parentId: null,
		});
	});

	it('takes a folder of another vault for none', async () => {
		const page = await openVault();
		await page.add(folder('f'));
		const record = (await itemRecord('f')) as object;
		await local().set({ 'wl1:item:f': { ...record, v: 'elsewhere' } });

		expect(await page.add(bookmark('a', 'f'))).toMatchObject({
			parentId: null,
		});
	});

	it('refuses a move into a folder which has become its own child', async () => {
		const page = await openVault();
		await page.add(folder('a'));
		await page.add(folder('b'));
		// Another page moves b into a; this one does not know yet
		await (await openPage()).add(folder('b', 'a'));
		const before = await local().get(null);

		await expect(page.add(folder('a', 'b'))).rejects.toMatchObject({
			code: 'cycle',
		});

		expect(await local().get(null)).toEqual(before);
	});

	it('loads, saves and removes in a cycle of folders', async () => {
		const page = await openVault();
		await put({
			a: { type: 'folder', name: 'a', parentId: 'b' },
			b: { type: 'folder', name: 'b', parentId: 'a' },
		});
		expect(await page.list()).toHaveLength(2);
		await page.add({ ...folder('a', 'b'), name: 'renamed' } as NewItem);
		await page.add(folder('a'));
		await put({ a: { type: 'folder', name: 'a', parentId: 'b' } });
		await page.store.remove('a');
		expect(await storedIds()).toEqual([]);
	});

	it('one damaged entry does not hide the others', async () => {
		const page = await openVault();
		await page.add(bookmark('a'));
		await page.add(bookmark('b'));
		const record = (await itemRecord('b')) as object;
		await local().set({
			'wl1:item:b': { ...record, d: 'damaged' },
			'wl1:item:c': 'damaged',
			'wl1:item:d': { ...record, k: 5, t: 'x' },
			'wl1:vault:x': 'damaged',
			'wl1:vault:y': { account: page.auth.accountId.value, key: 5 },
			'wl1:item:e': { ...record, v: 'y' },
		});
		expect(await page.list()).toEqual([
			bookmark('a'),
			unreadable('b'),
			unreadable('c'),
			unreadable('d'),
			unreadable('e'),
		]);
	});

	it('removes only an unreadable entry, also a folder or one of an unknown vault', async () => {
		const page = await openVault();
		await page.add(folder('f'));
		await page.add(bookmark('child', 'f'));
		const record = (await itemRecord('f')) as object;
		await local().set({
			'wl1:item:f': { ...record, d: 'damaged' },
			'wl1:item:x': { ...record, v: 'unknown' },
		});

		await page.store.remove('f');
		await page.store.remove('x');

		expect(await storedIds()).toEqual(['child']);
	});

	it('removes no entry of a vault of another account', async () => {
		const page = await openVault();
		const foreign = {
			'wl1:vault:other': { account: 'other', key: 'k', name: 'n' },
			'wl1:item:x': { v: 'other', k: 'k', d: 'd' },
		};
		await local().set(foreign);

		await expect(page.store.remove('x')).rejects.toThrow();

		expect(await local().get(Object.keys(foreign))).toEqual(foreign);
	});

	it('a damaged entry stays in storage after saving another', async () => {
		const page = await openVault();
		const damaged = { 'wl1:item:x': 'damaged', 'wl1:item:y': { v: 5 } };
		await local().set(damaged);

		await page.add(bookmark('a'));
		await page.add({ ...bookmark('a'), title: 'Changed' } as NewItem);
		await page.store.remove('a');

		expect(await local().get(['wl1:item:x', 'wl1:item:y'])).toEqual(
			damaged
		);
	});

	it('shows an entry as unreadable until its vault arrives', async () => {
		const page = await openVault('browsercloud');
		await page.add(bookmark('a'));
		const key = await keyOf('sync', 'wl1:vault:');
		const record = (await vaultData('sync'))[key];
		await browser.storage.sync.remove(key);
		expect(await page.list()).toEqual([unreadable('a')]);

		await browser.storage.sync.set({ [key]: record });

		await vi.waitFor(() =>
			expect(page.store.items.value).toMatchObject([bookmark('a')])
		);
	});

	it('shows neither vaults nor entries of another account', async () => {
		const page = await openVault('browsercloud');
		await page.add(bookmark('a'));
		const own = await vaultData('sync');
		await browser.storage.sync.clear();
		await onOtherDevice(async () => {
			await (
				await openVault('browsercloud', 'another')
			).add(bookmark('b'));
		});
		await browser.storage.sync.set(own);

		const again = await openPage();
		expect(await again.list()).toEqual([bookmark('a')]);
		expect(again.store.vaults.value).toHaveLength(1);
	});

	it('keeps note, title, tags and unknown fields when a form saves an entry', async () => {
		const page = await openVault();
		const more = { tags: ['t'], later: { a: 1 } };
		await put({
			b: { type: 'bookmark', title: 'b', url: 'u', note: 'n', ...more },
			n: { type: 'note', content: 'c', title: 'Title', ...more },
			f: { type: 'folder', name: 'f', later: 1 },
		});

		await page.add({ ...bookmark('b'), url: 'changed' } as NewItem);
		await page.add({
			id: 'n',
			type: 'note',
			content: 'changed',
			parentId: 'f',
			createdAt: 1,
		});
		const saved = await page.add(folder('f'));

		expect(saved).toMatchObject({ later: 1 });
		expect(await page.list()).toEqual([
			{ ...bookmark('b'), url: 'changed', note: 'n', ...more },
			{ ...folder('f'), later: 1 },
			{
				id: 'n',
				type: 'note',
				content: 'changed',
				title: 'Title',
				parentId: 'f',
				createdAt: 1,
				...more,
			},
		]);
	});

	it('removes a field which a form passes as undefined', async () => {
		const page = await openVault();
		await put({
			b: { type: 'bookmark', title: 'b', url: 'u', note: 'n', tags: [] },
		});

		const saved = await page.add({
			...bookmark('b'),
			note: undefined,
		} as NewItem);

		expect(saved).not.toHaveProperty('note');
		expect(await page.list()).toEqual([{ ...bookmark('b'), tags: [] }]);
	});

	it('neither shows nor changes entries in the trash and tags', async () => {
		const page = await openVault();
		await page.add(folder('f'));
		await put({ tag: { type: 'tag', name: 'x', color: 'red' } });
		await put({ gone: { ...bookmark(), parentId: 'f' } }, { t: 5 });
		const before = await local().get(['wl1:item:tag', 'wl1:item:gone']);

		expect(await page.list()).toEqual([folder('f')]);
		await page.add(bookmark('a', 'f'));
		await page.store.remove('f');

		expect(await page.list()).toEqual([]);
		expect(await local().get(['wl1:item:tag', 'wl1:item:gone'])).toEqual(
			before
		);
	});

	it('writes nothing readable', async () => {
		const page = await openVault();
		await page.add();
		const text = JSON.stringify(await local().get(null));
		for (const secret of ['Title of', 'example.com', 'Private', PASSWORD])
			expect(text).not.toContain(secret);
	});

	it('saves nothing after locking or without the vault', async () => {
		const page = await openVault();
		const item = await page.add();
		await expect(
			page.store.save({ ...item, vaultId: 'gone' })
		).rejects.toThrow();
		const before = await vaultData('local');
		await page.app.lock();
		await expect(page.store.save(item)).rejects.toMatchObject(locked);
		await expect(page.store.remove(item.id)).rejects.toMatchObject(locked);
		expect(await vaultData('local')).toEqual(before);
	});
});
