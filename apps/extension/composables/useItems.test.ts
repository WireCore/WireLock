import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	importUserKey,
	openItem,
	openVault as openVaultRecord,
	sealItem,
	type AccountRecord,
	type ItemContent,
	type ItemRecord,
	type VaultRecord,
} from '@wirelock/core';
import {
	OTHER,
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

// The first or the given vault, opened with the key of the session
async function vault(vaultId?: string) {
	const data = await vaultData('local');
	const session = await browser.storage.session.get<Record<string, string>>();
	const account = data[
		`wl1:account:${session['session:accountId']}`
	] as AccountRecord;
	const userKey = await importUserKey(
		session['session:userKey'],
		account.publicKey
	);
	const key = vaultId
		? `wl1:vault:${vaultId}`
		: await keyOf('local', 'wl1:vault:');
	const id = key.slice('wl1:vault:'.length);
	const opened = await openVaultRecord(id, data[key] as VaultRecord, userKey);
	return { id, ...opened };
}

// Writes entries past the forms, e.g. of a later version
async function put(
	items: Record<string, object>,
	extra: { t?: number; v?: string } = {},
	into?: string
) {
	const { id: vaultId, key } = await vault(into);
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

	describe('with several vaults', () => {
		// A page with the vaults "Private" and "Work"
		async function twoVaults() {
			const page = await openVault();
			await page.store.load();
			const [first] = page.store.vaults.value;
			const second = await page.store.createVault('Work');
			await page.store.load();
			const saveIn = (vaultId: string, item: NewItem) =>
				page.store.save({ ...item, vaultId });
			const at = async () => {
				await page.store.load();
				return Object.fromEntries(
					page.store.items.value.map((i) => [
						i.id,
						[i.vaultId, i.parentId],
					])
				);
			};
			return { page, a: first.id, b: second.id, saveIn, at };
		}
		const names = (page: Awaited<ReturnType<typeof openPage>>) =>
			page.store.vaults.value.map(({ name }) => name);

		it('moves a folder with everything inside to another vault in one write', async () => {
			const { page, a, b, saveIn, at } = await twoVaults();
			await saveIn(a, folder('f'));
			await saveIn(a, folder('g', 'f'));
			await saveIn(a, bookmark('other'));
			await saveIn(b, folder('target'));
			const more = { tags: ['t'], later: { a: 1 }, createdAt: 7 };
			const inside = {
				mark: { ...bookmark(), id: undefined, note: 'n', ...more },
				text: { type: 'note', content: 'c', title: 'T', ...more },
			};
			await put(
				{
					mark: { ...inside.mark, parentId: 'g' },
					text: { ...inside.text, parentId: 'f' },
				},
				{},
				a
			);
			const before = await page.list();
			const set = vi.spyOn(settable('local'), 'set');

			await page.store.moveItem('f', { vaultId: b, parentId: 'target' });

			expect(set).toHaveBeenCalledOnce();
			expect(await at()).toEqual({
				f: [b, 'target'],
				g: [b, 'f'],
				mark: [b, 'g'],
				text: [b, 'f'],
				other: [a, null],
				target: [b, null],
			});
			expect(await page.list()).toEqual(
				before.map((i) =>
					i.id === 'f' ? { ...i, parentId: 'target' } : i
				)
			);
		});

		it('a rejected write leaves every entry in its old vault', async () => {
			const { page, a, b, saveIn } = await twoVaults();
			await saveIn(a, folder('f'));
			await saveIn(a, bookmark('x', 'f'));
			const before = await local().get(null);
			const shown = page.store.items.value;
			const set = vi
				.spyOn(settable('local'), 'set')
				.mockRejectedValue(new Error('BROKEN'));

			await expect(
				page.store.moveItem('f', { vaultId: b, parentId: null })
			).rejects.toThrow('BROKEN');

			set.mockRestore();
			expect(await local().get(null)).toEqual(before);
			expect(page.store.items.value).toEqual(shown);
		});

		it.each([
			['full', 'QUOTA_BYTES quota exceeded'],
			['itemTooLarge', 'QUOTA_BYTES_PER_ITEM quota exceeded'],
		])(
			'changes nothing when the browser cloud refuses a move: %s',
			async (code, message) => {
				const page = await openVault('browsercloud');
				const { id: b } = await page.store.createVault('Work');
				await page.add(folder('f'));
				await page.add(bookmark('x', 'f'));
				const { sync } = browser.storage;
				const before = await sync.get(null);
				vi.spyOn(settable('sync'), 'set').mockRejectedValue(
					new Error(message)
				);

				await expect(
					page.store.moveItem('f', { vaultId: b, parentId: null })
				).rejects.toMatchObject({ code });

				expect(await sync.get(null)).toEqual(before);
			}
		);

		it('an entry cannot be opened with the key of its old vault after a move', async () => {
			const { page, a, b, saveIn } = await twoVaults();
			await saveIn(a, bookmark('x'));

			await page.store.moveItem('x', { vaultId: b, parentId: null });

			const record = (await itemRecord('x')) as ItemRecord;
			const [old, now] = [await vault(a), await vault(b)];
			await expect(openItem('x', record, old.key)).rejects.toThrow();
			await expect(
				openItem('x', { ...record, v: a }, old.key)
			).rejects.toThrow();
			expect(await openItem('x', record, now.key)).toMatchObject({
				title: 'Title of x',
			});
		});

		it('moves what is stored now, not what the page has loaded', async () => {
			const { page, a, b, saveIn, at } = await twoVaults();
			await saveIn(a, folder('f'));
			await put(
				{ late: { ...bookmark(), id: undefined, parentId: 'f' } },
				{},
				a
			);
			await put(
				{ x: { type: 'bookmark', title: 'new', url: 'u', note: 'n' } },
				{},
				a
			);

			await page.store.moveItem('f', { vaultId: b, parentId: null });
			await page.store.moveItem('x', { vaultId: b, parentId: 'f' });

			expect(await at()).toEqual({
				f: [b, null],
				late: [b, 'f'],
				x: [b, 'f'],
			});
			expect(
				page.store.items.value.find((i) => i.id === 'x')
			).toMatchObject({ title: 'new', note: 'n' });
		});

		it('refuses a move into itself, a folder or a vault which is not there', async () => {
			const { page, a, b, saveIn } = await twoVaults();
			await saveIn(a, folder('f'));
			await saveIn(a, folder('g', 'f'));
			await saveIn(a, bookmark('x', 'f'));
			const before = await local().get(null);
			const move = (vaultId: string, parentId: string | null) =>
				page.store.moveItem('f', { vaultId, parentId });

			await expect(move(a, 'g')).rejects.toMatchObject({ code: 'cycle' });
			await expect(move(b, 'gone')).rejects.toThrow();
			// Of the other vault, and no folder
			await expect(move(b, 'x')).rejects.toThrow();
			await expect(move('gone', null)).rejects.toThrow();
			await expect(
				page.store.moveItem('gone', { vaultId: b, parentId: null })
			).rejects.toThrow();

			expect(await local().get(null)).toEqual(before);
		});

		it('leaves an unreadable entry and the trash in the old vault', async () => {
			const { page, a, b, saveIn, at } = await twoVaults();
			await saveIn(a, folder('f'));
			await saveIn(a, bookmark('broken', 'f'));
			await put(
				{ gone: { ...bookmark(), id: undefined, parentId: 'f' } },
				{ t: 5 },
				a
			);
			const record = (await itemRecord('broken')) as object;
			await local().set({
				'wl1:item:broken': { ...record, d: 'damaged' },
			});
			const trash = await itemRecord('gone');

			await page.store.moveItem('f', { vaultId: b, parentId: null });

			expect(await at()).toEqual({ f: [b, null], broken: [a, null] });
			expect(await itemRecord('gone')).toEqual(trash);
		});

		it('takes along what is inside when a form saves a folder into another vault', async () => {
			const { page, a, b, saveIn, at } = await twoVaults();
			await saveIn(a, folder('f'));
			await saveIn(a, bookmark('x', 'f'));
			const set = vi.spyOn(settable('local'), 'set');

			await saveIn(b, { ...folder('f'), name: 'new' } as NewItem);

			expect(set).toHaveBeenCalledOnce();
			expect(await at()).toEqual({ f: [b, null], x: [b, 'f'] });
			expect(page.store.items.value).toContainEqual(
				expect.objectContaining({ id: 'f', name: 'new' })
			);
		});

		it('takes a folder which is in another vault now for none', async () => {
			const { page, a, b, saveIn, at } = await twoVaults();
			await saveIn(a, folder('f'));
			await saveIn(a, bookmark('x', 'f'));
			// As sync may bring it: the folder first
			await put(
				{ f: { type: 'folder', name: 'f', parentId: null } },
				{},
				b
			);
			expect(await at()).toEqual({ f: [b, null], x: [a, null] });

			expect(await saveIn(a, bookmark('x', 'f'))).toMatchObject({
				parentId: null,
			});

			// Neither moving nor deleting the folder touches it
			await page.store.remove('f');
			expect(await at()).toEqual({ x: [a, null] });
		});

		it('keeps an unknown folder which is damaged', async () => {
			const { a, saveIn } = await twoVaults();
			await saveIn(a, folder('f'));
			await saveIn(a, bookmark('x', 'f'));
			await local().set({ 'wl1:item:f': 'damaged' });

			expect(await saveIn(a, bookmark('x', 'f'))).toMatchObject({
				parentId: 'f',
			});
		});

		it('refuses to delete the last vault', async () => {
			const { page, a, b } = await twoVaults();
			await page.store.deleteVault(b);
			const before = await local().get(null);

			await expect(page.store.deleteVault(a)).rejects.toMatchObject({
				code: 'inUse',
			});

			expect(await local().get(null)).toEqual(before);
		});

		it('two pages which delete different vaults at once leave one', async () => {
			const { page, a, b, saveIn, at } = await twoVaults();
			await saveIn(a, bookmark('x'));
			await saveIn(b, bookmark('y'));
			const other = await openPage();
			await other.store.load();
			expect(names(page)).toHaveLength(2);
			expect(names(other)).toHaveLength(2);

			const results = await Promise.allSettled([
				page.store.deleteVault(a),
				other.store.deleteVault(b),
			]);

			expect(results.filter((r) => r.status === 'rejected')).toEqual([
				{
					status: 'rejected',
					reason: expect.objectContaining({ code: 'inUse' }) as Error,
				},
			]);
			const left = await at();
			expect(names(page)).toHaveLength(1);
			expect([{ x: [a, null] }, { y: [b, null] }]).toContainEqual(left);
		});

		it('deleting a vault keeps the entries of the others', async () => {
			const { page, a, b, saveIn, at } = await twoVaults();
			await saveIn(a, folder('f'));
			await saveIn(a, bookmark('x', 'f'));
			await saveIn(b, folder('g'));
			await saveIn(b, bookmark('y', 'g'));
			await saveIn(b, bookmark('broken'));
			const record = (await itemRecord('broken')) as object;
			const kept = {
				'wl1:item:unknown': { ...record, v: 'unknown' },
				'wl1:item:damaged': 'damaged',
			};
			await local().set({
				...kept,
				'wl1:item:broken': { ...record, d: 'damaged' },
			});
			await page.store.load();
			expect(page.store.vaults.value).toEqual([
				{ id: a, name: 'Private', size: 2 },
				{ id: b, name: 'Work', size: 3 },
			]);

			await page.store.deleteVault(b);

			expect(await at()).toEqual({
				f: [a, null],
				x: [a, 'f'],
				unknown: ['unknown', null],
				damaged: ['', null],
			});
			expect(await local().get(Object.keys(kept))).toEqual(kept);
			expect(names(page)).toEqual(['Private']);
			expect(await vaultData('local')).not.toHaveProperty([
				`wl1:vault:${b}`,
			]);
		});

		it('another page sees a new, renamed and deleted vault', async () => {
			const page = await openVault();
			const other = await openPage();
			await other.store.load();

			const { id } = await page.store.createVault('  Work ');
			await vi.waitFor(() =>
				expect(names(other)).toEqual(['Private', 'Work'])
			);
			await page.store.renameVault(id, ' Archive ');
			await vi.waitFor(() =>
				expect(names(other)).toEqual(['Archive', 'Private'])
			);
			await page.store.deleteVault(id);
			await vi.waitFor(() => expect(names(other)).toEqual(['Private']));
		});

		it('keeps the entries of a renamed vault and allows a name twice', async () => {
			const { page, b, saveIn, at } = await twoVaults();
			await saveIn(b, bookmark('x'));

			await page.store.renameVault(b, 'Private');

			expect(await at()).toEqual({ x: [b, null] });
			expect(names(page)).toEqual(['Private', 'Private']);
			expect(JSON.stringify(await local().get(null))).not.toContain(
				'Work'
			);
		});

		it.each([' ', 'x'.repeat(61)])(
			'takes %j for no vault name',
			async (name) => {
				const { page, b } = await twoVaults();
				const before = await local().get(null);
				await expect(page.store.createVault(name)).rejects.toThrow();
				await expect(page.store.renameVault(b, name)).rejects.toThrow();
				expect(await local().get(null)).toEqual(before);
			}
		);

		it('saving into a vault which another page has deleted fails and keeps the input', async () => {
			const { page, b, saveIn } = await twoVaults();
			const other = await openPage();
			await other.store.deleteVault(b);
			const before = await local().get(null);
			const input = bookmark('x');

			await expect(saveIn(b, input)).rejects.toMatchObject({
				code: 'noVault',
			});

			expect(input).toEqual(bookmark('x'));
			expect(await local().get(null)).toEqual(before);
			expect(await page.list()).toEqual([]);
		});

		it('an account without a vault can create one and save into it', async () => {
			const page = await openVault();
			await local().remove(await keyOf('local', 'wl1:vault:'));
			await page.store.load();
			expect(names(page)).toEqual([]);
			await expect(
				page.store.save({ ...bookmark('x'), vaultId: '' })
			).rejects.toThrow();

			await page.store.createVault('Work');
			await page.add(bookmark('x'));

			expect(names(page)).toEqual(['Work']);
			expect(await page.list()).toEqual([bookmark('x')]);
		});

		it('touches nothing of another account and never shows its vaults', async () => {
			const { page, a, b, saveIn } = await twoVaults();
			await local().set(OTHER);
			await saveIn(a, folder('f'));
			await saveIn(a, bookmark('x', 'f'));
			const { store } = page;
			const to = { vaultId: 'other', parentId: null };

			await expect(store.renameVault('other', 'n')).rejects.toThrow();
			await expect(store.deleteVault('other')).rejects.toThrow();
			await expect(store.moveItem('x', to)).rejects.toThrow();
			await expect(
				store.moveItem('other', { vaultId: a, parentId: null })
			).rejects.toThrow();
			await store.createVault('Third');
			await store.renameVault(b, 'Second');
			await store.moveItem('f', { vaultId: b, parentId: null });
			await store.load();
			expect(names(page)).toEqual(['Private', 'Second', 'Third']);
			await store.deleteVault(b);
			await store.deleteVault(a);
			// The vault of the other account does not count as one more
			await store.load();
			await expect(
				store.deleteVault(store.vaults.value[0].id)
			).rejects.toMatchObject({ code: 'inUse' });

			expect(await local().get(Object.keys(OTHER))).toEqual(OTHER);
			expect(await page.list()).toEqual([]);
		});

		it('changes no vault after locking', async () => {
			const { page, a, b, saveIn } = await twoVaults();
			await saveIn(a, bookmark('x'));
			const before = await vaultData('local');
			await page.app.lock();
			const { store } = page;
			for (const change of [
				() => store.createVault('Third'),
				() => store.renameVault(b, 'n'),
				() => store.deleteVault(b),
				() => store.moveItem('x', { vaultId: b, parentId: null }),
			])
				await expect(change()).rejects.toMatchObject(locked);
			expect(await vaultData('local')).toEqual(before);
		});
	});
});
