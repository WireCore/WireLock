import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watch } from 'vue';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	importUserKey,
	openItem,
	openVault as openVaultRecord,
	randomId,
	sealItem,
	type AccountRecord,
	type BackupContent,
	type ItemContent,
	type ItemRecord,
	type VaultRecord,
} from '@wirelock/core';
import {
	OTHER,
	PASSWORD,
	bookmark,
	closePages,
	folder,
	keyOf,
	onOtherDevice,
	openPage,
	openVault,
	settable,
	vaultData,
	type NewItem,
	type Page,
} from '../test/pages';
import type { Bookmark, Folder } from '../types/items';
import { readable, tagsOf, unreadableOf } from '../utils/items';
import { SYNC_ITEM_QUOTA, SYNC_QUOTA, SYNC_RESERVE } from '../utils/records';
import { MAX_TAG_NAME } from '../utils/tags';
import { trashRoots } from '../utils/trash';
import { duplicateGroups } from '../utils/url';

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

	it('opens again only what has changed, until it locks', async () => {
		const page = await openVault();
		await put({ a: bookmark('a'), b: bookmark('b'), c: bookmark('c') });
		await page.store.load();
		const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
		const load = async () => {
			decrypt.mockClear();
			await page.store.load();
			return decrypt.mock.calls.length;
		};
		const vaultOnly = await load();
		await put({ b: { ...bookmark('b'), title: 'Changed' } });
		// Not by the event of that write
		await vi.waitFor(() =>
			expect(page.store.items.value).toContainEqual(
				expect.objectContaining({ title: 'Changed' })
			)
		);
		expect(await load()).toBe(vaultOnly);

		await page.app.lock();
		expect(await page.auth.unlock(PASSWORD)).toBe(true);
		// The key and the content of each
		expect(await load()).toBe(vaultOnly + 3 * 2);
	});

	it('shows nothing of a long load during which it locks', async () => {
		const page = await openVault();
		await put(
			Object.fromEntries(
				Array.from({ length: 700 }, (_, i) => [`e${i}`, bookmark()])
			)
		);
		const { store } = await openPage();
		// Locks from inside the load: a timer would come late on a fast machine
		const real = crypto.subtle.decrypt.bind(crypto.subtle);
		let locked: Promise<void> | undefined;
		const decrypt = vi
			.spyOn(crypto.subtle, 'decrypt')
			.mockImplementation((...args) => {
				if (decrypt.mock.calls.length === 51) locked = page.app.lock();
				return real(...args);
			});
		await store.load();
		expect(locked).toBeDefined();
		await locked;
		expect(decrypt.mock.calls.length).toBeLessThan(1000);
		expect(store.items.value).toEqual([]);
	});

	it('shows nothing older or after a lock once it has paused before the lists', async () => {
		const { app, store, add } = await openVault();
		await add(bookmark('old'));
		await store.load();
		// Instead of the next pause, which is the only one of a short load
		let meanwhile: (() => Promise<unknown>) | undefined;
		class Held extends MessageChannel {
			constructor() {
				super();
				const now = meanwhile;
				meanwhile = undefined;
				if (!now) return;
				const post = this.port2.postMessage.bind(this.port2);
				this.port2.postMessage = () =>
					void now().then(() => post(null));
			}
		}
		vi.stubGlobal('MessageChannel', Held);
		const shown: string[][] = [];
		const stop = watch(
			store.items,
			(items) => shown.push(items.map(({ id }) => id)),
			{ flush: 'sync' }
		);

		meanwhile = async () => {
			await put({ new: bookmark('new') });
			await store.load();
		};
		await store.load();
		expect(shown.length).toBeGreaterThan(0);
		for (const ids of shown) expect(ids).toContain('new');

		shown.length = 0;
		meanwhile = () => app.lock();
		await store.load();
		expect(meanwhile).toBeUndefined();
		expect(shown).toEqual([[]]);
		stop();
		vi.unstubAllGlobals();
	});

	it('writes nothing if it locks while a write still opens entries', async () => {
		const { app } = await openVault();
		await put({
			f: { type: 'folder', name: 'f' },
			...Object.fromEntries(
				Array.from({ length: 700 }, (_, i) => [
					`e${i}`,
					bookmark(`e${i}`, 'f'),
				])
			),
		});
		// Has not loaded anything yet
		const { store } = await openPage();
		const before = await local().get(null);
		const real = crypto.subtle.decrypt.bind(crypto.subtle);
		let ended: Promise<void> | undefined;
		const decrypt = vi
			.spyOn(crypto.subtle, 'decrypt')
			.mockImplementation((...args) => {
				if (decrypt.mock.calls.length === 51) ended = app.lock();
				return real(...args);
			});

		await expect(store.moveToTrash('f')).rejects.toMatchObject(locked);
		expect(ended).toBeDefined();
		await ended;

		expect(await local().get(null)).toEqual(before);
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

	it('lists no vault which cannot be opened, and keeps it', async () => {
		const page = await openVault();
		const { id } = await page.store.createVault('Work');
		await page.store.save({ ...bookmark('x'), vaultId: id });
		const key = `wl1:vault:${id}`;
		const record = (await vaultData('local'))[key] as object;
		const damaged = { ...record, key: 'damaged' };
		await local().set({ [key]: damaged });
		await page.store.load();

		expect(page.store.vaults.value).toMatchObject([{ name: 'Private' }]);
		expect(await page.list()).toEqual([unreadable('x')]);
		expect((await vaultData('local'))[key]).toEqual(damaged);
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

	describe('an open form while something else is stored', () => {
		const known = {
			...bookmark(),
			note: 'n',
			vaultId: '',
		} as Bookmark;
		// The entry as another page or device has changed it since
		async function changedTo(fields: Partial<Bookmark>) {
			const page = await openVault();
			await page.add(known);
			const vaultId = page.store.vaults.value[0].id;
			await page.add({ ...known, ...fields });
			const stored = async () => (await page.list())[0];
			const save = (mine: Partial<Bookmark>, from = known) =>
				page.store.save(
					{ ...from, ...mine, vaultId },
					undefined,
					undefined,
					from
				);
			return { page, vaultId, save, stored };
		}

		it('writes only what was changed there', async () => {
			const { save, stored } = await changedTo({
				note: 'long',
				url: 'https://example.org',
			});

			await save({ title: 'Mine' });

			expect(await stored()).toMatchObject({
				title: 'Mine',
				note: 'long',
				url: 'https://example.org',
			});
		});

		it('saves nothing if the same field was changed, and names the other value', async () => {
			const { save, stored } = await changedTo({
				title: 'Theirs',
				note: undefined,
			});
			const before = await stored();

			await expect(
				save({ title: 'Mine', note: 'mine', url: 'https://mine.org' })
			).rejects.toMatchObject({
				code: 'changed',
				theirs: { title: 'Theirs', note: '' },
			});
			expect(await stored()).toEqual(before);

			// Knowing it now
			const from = { ...known, title: 'Theirs', note: '' };
			await save({ title: 'Mine', note: 'mine' }, from);
			expect(await stored()).toMatchObject({
				title: 'Mine',
				note: 'mine',
			});
		});

		it('takes the same change for none, and saves a deleted entry whole', async () => {
			const { page, save, stored } = await changedTo({ title: 'Same' });
			await save({ title: 'Same', note: 'mine' });
			expect(await stored()).toMatchObject({
				title: 'Same',
				note: 'mine',
			});

			await page.store.remove('b1');
			await save({ title: 'Mine' });
			expect(await stored()).toMatchObject({ title: 'Mine', note: 'n' });
		});

		// In no folder, with a tag, and with another vault and a folder to go to
		async function movable() {
			const { page, vaultId } = await changedTo({});
			const { store } = page;
			await store.save({ ...folder('f'), vaultId });
			const own = (await store.save(
				{ ...known, vaultId, parentId: null },
				[{ name: 'Red', color: 'red' }]
			)) as Bookmark;
			const { id: work } = await store.createVault('Work');
			// As the form does which was opened before
			const save = (mine: Partial<Bookmark>) =>
				store.save(
					{ ...own, ...mine },
					[{ name: 'New', color: 'blue' }],
					[],
					own
				);
			const now = async () => {
				await store.load();
				const item = store.items.value.find(
					(i) => i.id === 'b1'
				) as Bookmark;
				const tags = store.tags.value.filter(({ id }) =>
					item.tags?.includes(id)
				);
				return {
					title: item.title,
					at: [item.vaultId, item.parentId],
					tags: tags
						.map((tag) => `${tag.vaultId} ${tag.name}`)
						.sort(),
				};
			};
			const at = (vault: string, parentId: string | null) => ({
				title: 'Mine',
				at: [vault, parentId],
				tags: [`${vault} New`, `${vault} Red`],
			});
			return { store, vaultId, work, save, now, at };
		}

		it.each(['folder', 'vault'])(
			'leaves it in the %s it was moved to',
			async (to) => {
				const { store, vaultId, work, save, now, at } = await movable();
				const [vault, parentId] =
					to === 'vault'
						? ([work, null] as const)
						: ([vaultId, 'f'] as const);
				await store.moveItem('b1', { vaultId: vault, parentId });
				await save({ title: 'Mine' });
				expect(await now()).toEqual(at(vault, parentId));
			}
		);

		it('takes it where the form says if a place was chosen there', async () => {
			const { store, vaultId, work, save, now, at } = await movable();
			await store.moveItem('b1', { vaultId: work, parentId: null });
			await save({ title: 'Mine', parentId: 'f' });
			expect(await now()).toEqual(at(vaultId, 'f'));
		});

		it('does the same for folders, tags and vaults', async () => {
			const { page, vaultId } = await changedTo({});
			const { store } = page;
			const from = { ...folder('f'), vaultId } as Folder;
			await store.save({ ...from, name: 'Theirs' });
			const saveFolder = (name: string) =>
				store.save({ ...from, name }, undefined, undefined, from);
			await expect(saveFolder('Mine')).rejects.toMatchObject({
				theirs: { name: 'Theirs' },
			});
			expect(await saveFolder('f')).toMatchObject({ name: 'Theirs' });

			const tag = await store.saveTag({
				vaultId,
				name: 'a',
				color: 'red',
			});
			await store.saveTag({ ...tag, name: 'b' });
			expect(
				await store.saveTag({ ...tag, color: 'blue' }, tag)
			).toMatchObject({ name: 'b', color: 'blue' });
			await expect(
				store.saveTag({ ...tag, name: 'c', color: 'green' }, tag)
			).rejects.toMatchObject({ theirs: { name: 'b', color: 'blue' } });

			await store.renameVault(vaultId, 'Theirs');
			await expect(
				store.renameVault(vaultId, 'Mine', 'Private')
			).rejects.toMatchObject({ theirs: { name: 'Theirs' } });
			await store.renameVault(vaultId, 'Private', 'Private');
			await store.load();
			expect(store.vaults.value[0].name).toBe('Theirs');
			await store.renameVault(vaultId, 'Mine', 'Theirs');
			await store.load();
			expect(store.vaults.value[0].name).toBe('Mine');
		});
	});

	describe('the trash', () => {
		const DAY = 86_400_000;
		const raw = async (...ids: string[]) =>
			local().get(ids.map((id) => `wl1:item:${id}`));
		const trashIds = async (page: Page) => {
			await page.store.load();
			return page.store.trash.value.map((i) => i.id).sort();
		};
		const more = { note: 'n', later: { a: 1 }, deletedAt: 'x' };
		// A folder with a folder, in which lies a bookmark
		async function nested(method?: 'browsercloud') {
			const page = await openVault(method);
			await page.add(folder('f'));
			await page.add(folder('g', 'f'));
			await page.add({ ...bookmark('x', 'g'), ...more });
			return page;
		}

		it('restores a folder with everything inside, unchanged', async () => {
			const page = await nested();
			const before = await page.list();
			const records = await raw('f', 'g', 'x');
			const set = vi.spyOn(settable('local'), 'set');

			await page.store.moveToTrash('f');

			expect(set).toHaveBeenCalledOnce();
			expect(await page.list()).toEqual([]);
			expect(await trashIds(page)).toEqual(['f', 'g', 'x']);
			const times = page.store.trash.value.map((i) => i.deletedAt);
			expect(new Set(times).size).toBe(1);
			expect(Date.now() - times[0]).toBeLessThan(DAY);

			set.mockClear();
			// It keeps its folder
			expect(await page.store.restore('f')).toBe(false);

			expect(set).toHaveBeenCalledOnce();
			expect(await page.list()).toEqual(before);
			expect(await trashIds(page)).toEqual([]);
			expect(await raw('f', 'g', 'x')).toEqual(records);
		});

		it('leaves what was deleted before its folder in the trash', async () => {
			const page = await nested();
			await page.store.moveToTrash('x');
			const x = await raw('x');
			vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5);
			await page.store.moveToTrash('f');
			expect(await raw('x')).toEqual(x);

			await page.store.restore('f');

			expect(await page.list()).toEqual([folder('f'), folder('g', 'f')]);
			expect(await trashIds(page)).toEqual(['x']);
			await page.store.restore('x');
			expect(await page.list()).toContainEqual({
				...bookmark('x', 'g'),
				...more,
			});
		});

		it.each(['deleted', 'in the trash', 'in another vault'])(
			'restores into no folder if the old one is gone: %s',
			async (how) => {
				const page = await nested();
				await page.store.moveToTrash('x');
				if (how === 'deleted') await page.store.remove('g');
				else if (how === 'in the trash') {
					vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5);
					await page.store.moveToTrash('g');
				} else {
					const { id } = await page.store.createVault('Work');
					await page.store.moveItem('g', {
						vaultId: id,
						parentId: null,
					});
				}

				// Says that the folder was dropped
				expect(await page.store.restore('x')).toBe(true);

				const restored = { ...bookmark('x'), ...more };
				expect(await page.list()).toContainEqual(restored);
				// Also as stored, so that it does not jump back later
				const { key } = await vault(
					((await itemRecord('x')) as ItemRecord).v
				);
				expect(
					await openItem(
						'x',
						(await itemRecord('x')) as ItemRecord,
						key
					)
				).toEqual({ ...restored, id: undefined });
			}
		);

		it('restores no folder into one which lies in it by now', async () => {
			const page = await openVault();
			await page.add(folder('g'));
			await page.add(folder('f', 'g'));
			await page.store.moveToTrash('f');
			// As sync may bring it from another device
			await put({ g: { type: 'folder', name: 'g', parentId: 'f' } });

			await page.store.restore('f');

			expect(await page.list()).toEqual([folder('f'), folder('g', 'f')]);
		});

		it('an entry saved in another window comes back from the trash', async () => {
			const page = await nested();
			const other = await openPage();
			await page.store.moveToTrash('f');

			const saved = await other.add({
				...bookmark('x', 'g'),
				title: 'Changed',
			} as NewItem);

			expect(saved.parentId).toBeNull();
			expect(await itemRecord('x')).not.toHaveProperty('t');
			expect(await page.list()).toEqual([
				{ ...bookmark('x'), ...more, title: 'Changed' },
			]);
			expect(await trashIds(page)).toEqual(['f', 'g']);
			// Restoring the folder does not touch what was saved
			await page.store.restore('f');
			expect(await page.list()).toContainEqual({
				...bookmark('x'),
				...more,
				title: 'Changed',
			});
		});

		it('a folder saved in another window comes back with everything deleted along', async () => {
			const page = await nested();
			await page.add(bookmark('early', 'g'));
			const other = await openPage();
			await page.store.moveToTrash('early');
			const records = await raw('g', 'x');
			vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5);
			await page.store.moveToTrash('f');
			await other.store.load();
			const set = vi.spyOn(settable('local'), 'set');

			await other.add({ ...folder('f'), name: 'new' } as NewItem);

			expect(set).toHaveBeenCalledOnce();
			// What the page shows at once is what is stored
			expect(other.store.items.value).toHaveLength(3);
			expect(other.store.trash.value).toMatchObject([{ id: 'early' }]);
			expect(await page.list()).toEqual([
				{ ...folder('f'), name: 'new' },
				folder('g', 'f'),
				{ ...bookmark('x', 'g'), ...more },
			]);
			expect(await trashIds(page)).toEqual(['early']);
			expect(await raw('g', 'x')).toEqual(records);
		});

		it('takes along what was deleted with a folder when it is saved into another vault', async () => {
			const page = await nested();
			await page.add(bookmark('early', 'g'));
			const { id: work } = await page.store.createVault('Work');
			await page.store.moveToTrash('early');
			const early = await itemRecord('early');
			vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5);
			await page.store.moveToTrash('f');
			const set = vi.spyOn(settable('local'), 'set');

			await page.store.save({
				...folder('f'),
				vaultId: work,
			});

			expect(set).toHaveBeenCalledOnce();
			expect(await page.list()).toEqual([
				folder('f'),
				folder('g', 'f'),
				{ ...bookmark('x', 'g'), ...more },
			]);
			expect(
				page.store.items.value.every((i) => i.vaultId === work)
			).toBe(true);
			expect(await itemRecord('early')).toEqual(early);
		});

		it('takes the live entries of the old vault along when a folder of the trash is saved into another one', async () => {
			const page = await nested();
			const { id: work } = await page.store.createVault('Work');
			await page.store.moveToTrash('f');
			const { v } = (await itemRecord('f')) as ItemRecord;
			// As sync may bring them from another device
			await put(
				{
					late: { ...bookmark(), id: undefined, parentId: 'g' },
					sub: { type: 'folder', name: 'sub', parentId: 'f' },
					deep: { ...bookmark(), id: undefined, parentId: 'sub' },
				},
				{},
				v
			);
			const set = vi.spyOn(settable('local'), 'set');

			await page.store.save({ ...folder('f'), vaultId: work });

			expect(set).toHaveBeenCalledOnce();
			await page.list();
			const at = Object.fromEntries(
				page.store.items.value.map((i) => [
					i.id,
					[i.vaultId, i.parentId],
				])
			);
			expect(at).toEqual({
				f: [work, null],
				g: [work, 'f'],
				x: [work, 'g'],
				late: [work, 'g'],
				sub: [work, 'f'],
				deep: [work, 'sub'],
			});
		});

		it('shows what does not open in the trash, restores it and deletes it for good', async () => {
			const page = await nested();
			await page.add(bookmark('other'));
			await page.store.moveToTrash('f');
			// A folder which got damaged: what was inside stays on its own
			const broken = async (id: string) => {
				const record = (await itemRecord(id)) as object;
				await local().set({
					[`wl1:item:${id}`]: { ...record, d: 'damaged' },
				});
			};
			await broken('f');
			await page.store.load();

			expect(page.store.trash.value).toContainEqual(
				expect.objectContaining({
					id: 'f',
					type: 'unreadable',
					parentId: null,
					deletedAt: expect.any(Number) as number,
				})
			);
			expect(trashRoots(page.store.trash.value)).toHaveLength(2);
			const record = (await itemRecord('f')) as ItemRecord;

			await page.store.restore('f');

			expect(await itemRecord('f')).toEqual({ ...record, t: undefined });
			expect(await trashIds(page)).toEqual(['g', 'x']);

			await local().set({ 'wl1:item:f': record });
			await page.store.emptyTrash(['f']);

			expect(await storedIds()).toEqual(['g', 'other', 'x']);
		});

		it('saves a folder of the trash into none which lies in it by now', async () => {
			const page = await openVault();
			await page.add(folder('p'));
			await page.add(folder('f', 'p'));
			await page.add(folder('g', 'f'));
			await page.store.moveToTrash('f');
			// As sync may bring it from another device
			await put({ p: { type: 'folder', name: 'p', parentId: 'g' } });

			await page.add(folder('f', 'p'));

			expect(await page.list()).toEqual([
				folder('f'),
				folder('g', 'f'),
				folder('p', 'g'),
			]);
		});

		it('takes a folder in the trash for none when saving and moving', async () => {
			const page = await nested();
			await page.add(bookmark('y'));
			await page.store.moveToTrash('f');

			expect(await page.add(bookmark('new', 'f'))).toMatchObject({
				parentId: null,
			});
			const { vaultId } = page.store.items.value[0];
			await expect(
				page.store.moveItem('y', { vaultId, parentId: 'f' })
			).rejects.toThrow();
			await expect(
				page.store.moveItem('x', { vaultId, parentId: null })
			).rejects.toThrow();
			expect(await trashIds(page)).toEqual(['f', 'g', 'x']);
		});

		it('an entry which arrives in a deleted folder stays when that one goes', async () => {
			const page = await nested();
			await page.store.moveToTrash('f');
			await put({
				late: { ...bookmark(), id: undefined, parentId: 'g' },
			});

			await page.store.emptyTrash(['f']);

			expect(await storedIds()).toEqual(['late']);
			expect(await page.list()).toMatchObject([{ id: 'late' }]);
		});

		it('two windows neither delete twice nor lose what was restored', async () => {
			const page = await nested();
			const other = await openPage();
			await page.store.moveToTrash('f');
			const records = await raw('f', 'g', 'x');
			vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5);
			// Its time does not start anew, and its folder does not lose it
			await other.store.moveToTrash('x');
			expect(await raw('f', 'g', 'x')).toEqual(records);

			await page.store.restore('f');
			const restored = await raw('f', 'g', 'x');
			await other.store.restore('f');
			await other.store.emptyTrash(['f']);
			await other.store.emptyTrash();

			expect(await raw('f', 'g', 'x')).toEqual(restored);
		});

		it('deletes one entry of the trash for good, with what was deleted along', async () => {
			const page = await nested();
			await page.add(bookmark('y'));
			await page.add(bookmark('live'));
			await page.store.moveToTrash('f');
			await page.store.moveToTrash('y');
			const remove = vi.spyOn(local(), 'remove');

			await page.store.emptyTrash(['f']);

			expect(remove).toHaveBeenCalledOnce();
			expect(await storedIds()).toEqual(['live', 'y']);
			await expect(page.store.restore('f')).rejects.toThrow();
			// Not in the trash
			await page.store.emptyTrash(['live']);
			expect(await storedIds()).toEqual(['live', 'y']);
		});

		it('says whether it moved anything to the trash', async () => {
			const page = await openVault();
			await page.add(bookmark('a'));
			const other = await openPage();
			expect(await page.store.moveToTrash('a')).toBe(true);
			// Already there
			expect(await other.store.moveToTrash('a')).toBe(false);
			await page.store.emptyTrash(['a']);
			// Gone for good
			expect(await other.store.moveToTrash('a')).toBe(false);
		});

		it('tells which entries of the trash have no vault here', async () => {
			const page = await nested();
			const record = (await itemRecord('x')) as object;
			await page.store.moveToTrash('f');
			await local().set({
				'wl1:item:early': { ...record, v: 'missing', t: 5 },
				'wl1:item:broken': { ...record, d: 'damaged', t: 5 },
			});
			await page.store.load();

			const noVault = Object.fromEntries(
				page.store.trash.value.map((i) => [
					i.id,
					i.type === 'unreadable' && !!i.noVault,
				])
			);
			expect(noVault).toEqual({
				f: false,
				g: false,
				x: false,
				early: true,
				broken: false,
			});
		});

		it('empties only vaults of the open account', async () => {
			const page = await nested();
			const record = (await itemRecord('x')) as object;
			await page.store.moveToTrash('f');
			const kept = {
				...OTHER,
				'wl1:item:other': { v: 'other', k: 'k', d: 'd', t: 5 },
				'wl1:item:early': { ...record, v: 'missing', t: 5 },
				'wl1:item:text': { ...record, t: 'x' },
			};
			await local().set({
				...kept,
				'wl1:item:broken': { ...record, d: 'damaged', t: 5 },
			});

			await page.store.emptyTrash();

			expect(await storedIds()).toEqual(['early', 'other', 'text']);
			expect(await local().get(Object.keys(kept))).toEqual(kept);
		});

		it('deleting a vault deletes its trash too', async () => {
			const page = await nested();
			await page.store.moveToTrash('g');
			await page.store.createVault('Work');
			const { v } = (await itemRecord('x')) as ItemRecord;

			await page.store.deleteVault(v);

			expect(await storedIds()).toEqual([]);
		});

		it('refuses an unreadable entry and one of another account', async () => {
			const page = await nested();
			const record = (await itemRecord('x')) as object;
			await local().set({
				...OTHER,
				'wl1:item:x': { ...record, d: 'damaged' },
			});
			const before = await local().get(null);

			await expect(page.store.moveToTrash('x')).rejects.toThrow();
			await expect(page.store.moveToTrash('other')).rejects.toThrow();

			expect(await local().get(null)).toEqual(before);
		});

		it('shows what has no valid time in the list, not in the trash', async () => {
			const page = await nested();
			const record = (await itemRecord('x')) as object;
			await local().set({ 'wl1:item:x': { ...record, t: 'x' } });

			expect(await trashIds(page)).toEqual([]);
			expect(await page.list()).toHaveLength(3);
		});

		it('deletes nothing if the trash does not fit', async () => {
			const page = await nested('browsercloud');
			const { sync } = browser.storage;
			// Up to the reserve, but for a few bytes
			const fill = async (free: number) => {
				await sync.remove(['fill:a', 'fill:b']);
				const used = Object.entries(await sync.get(null)).reduce(
					(sum, [key, value]) =>
						sum + key.length + JSON.stringify(value).length,
					0
				);
				const size = SYNC_QUOTA - SYNC_RESERVE - used - free;
				await sync.set({
					'fill:a': 'x'.repeat(size - 24),
					'fill:b': 'xxxxxxxx',
				});
			};
			// Room for the times of two of the three
			await fill(40);
			const before = await sync.get(null);

			await expect(page.store.moveToTrash('f')).rejects.toMatchObject({
				code: 'full',
			});
			expect(await sync.get(null)).toEqual(before);

			// What is in the trash can still leave it
			await fill(60);
			await page.store.moveToTrash('f');
			await sync.set({ 'fill:b': 'x'.repeat(100) });
			const trashed = await sync.get(null);
			await expect(
				page.add({ ...folder('f'), name: 'n'.repeat(200) } as NewItem)
			).rejects.toMatchObject({ code: 'full' });
			expect(await sync.get(null)).toEqual(trashed);
			await page.store.restore('f');
			expect(await page.list()).toHaveLength(3);
			await page.store.remove('f');
			expect(await page.list()).toEqual([]);
		});

		it('changes nothing if an entry has no room for its time', async () => {
			const page = await openVault('browsercloud');
			const { sync } = browser.storage;
			const key = 'wl1:item:b1';
			const saveWith = async (length: number) => {
				await page.add({
					...bookmark(),
					note: 'n'.repeat(length),
				} as NewItem);
				const record = (await sync.get(key))[key];
				return key.length + JSON.stringify(record).length;
			};
			// Base64 takes 4 characters for 3 bytes
			const room = SYNC_ITEM_QUOTA - (await saveWith(3_000));
			const size = await saveWith(3_000 + Math.floor((room * 3) / 4) - 3);
			expect(size).toBeLessThanOrEqual(SYNC_ITEM_QUOTA);
			expect(size).toBeGreaterThan(SYNC_ITEM_QUOTA - 18);
			const before = await sync.get(null);

			await expect(page.store.moveToTrash('b1')).rejects.toMatchObject({
				code: 'itemTooLarge',
			});

			expect(await sync.get(null)).toEqual(before);
		});

		it('is empty and unchangeable once the page locks', async () => {
			const page = await nested();
			await page.store.moveToTrash('f');
			expect(await trashIds(page)).toHaveLength(3);
			const before = await vaultData('local');

			await page.app.lock();

			expect(page.store.trash.value).toEqual([]);
			for (const change of [
				() => page.store.moveToTrash('f'),
				() => page.store.restore('f'),
				() => page.store.emptyTrash(),
			])
				await expect(change()).rejects.toMatchObject(locked);
			expect(await vaultData('local')).toEqual(before);
		});

		it('is cleared of what has expired at every unlock, before the first load', async () => {
			const page = await nested();
			await page.store.moveToTrash('g');
			const expire = async () => {
				const record = (await itemRecord('g')) as object;
				await local().set({
					'wl1:item:g': { ...record, t: Date.now() - 31 * DAY },
				});
			};
			await page.app.lock();
			await expire();
			// Another account was the last one, and a view loads at once
			await local().set({ accountId: 'other' });
			let first: Promise<void> | undefined;
			const stop = watch(
				page.auth.userKey,
				() => (first = page.store.load()),
				{ flush: 'sync' }
			);
			await page.auth.unlock(PASSWORD);
			stop();
			await first;

			expect(page.store.trash.value).toMatchObject([{ id: 'x' }]);
			expect(await storedIds()).toEqual(['f', 'x']);
		});

		it('loads although the clearing fails', async () => {
			const page = await nested();
			await page.store.moveToTrash('g');
			const record = (await itemRecord('g')) as object;
			await page.app.lock();
			await local().set({ 'wl1:item:g': { ...record, t: 5 } });
			const error = new Error('BROKEN');
			vi.spyOn(local(), 'remove').mockRejectedValue(error);
			const log = vi.spyOn(console, 'error').mockReturnValue();
			await page.auth.unlock(PASSWORD);

			expect(await page.list()).toEqual([folder('f')]);
			expect(log).toHaveBeenCalledWith('[WireLock]', error);
		});
	});

	describe('tags', () => {
		async function twoVaults(method?: 'browsercloud') {
			const page = await openVault(method);
			const { id: b } = await page.store.createVault('Work');
			await page.store.load();
			const a = page.store.vaults.value.find((v) => v.id !== b)!.id;
			const tag = (vaultId: string, name: string, color = 'red') =>
				page.store.saveTag({ vaultId, name, color });
			const named = (vaultId: string) =>
				page.store.tags.value
					.filter((t) => t.vaultId === vaultId)
					.map((t) => `${t.name} ${t.color}`)
					.sort();
			// The names of the tags of an entry as stored
			const of = async (id: string) => {
				await page.store.load();
				const item = readable(page.store.items.value).find(
					(i) => i.id === id
				)!;
				expect(
					tagsOf(item, page.store.tags.value).every(
						(t) => t.vaultId === item.vaultId
					)
				).toBe(true);
				return tagsOf(item, page.store.tags.value).map((t) => t.name);
			};
			return { page, a, b, tag, named, of };
		}
		const tagged = (id: string, tags: string[], parentId?: string) =>
			({ ...bookmark(id, parentId), tags }) as Omit<Bookmark, 'vaultId'>;

		it('takes the tags along by name into another vault', async () => {
			const { page, a, b, tag, named, of } = await twoVaults();
			const { id: doku } = await tag(a, 'Doku', 'blue');
			const { id: vue } = await tag(a, 'Vue', 'mauve');
			const { id: there } = await tag(b, 'doku', 'pink');
			const x = { ...tagged('x', [doku, vue]), vaultId: a };
			await page.store.save(x);
			const set = vi.spyOn(settable('local'), 'set');

			const saved = await page.store.save({ ...x, vaultId: b });

			expect(set).toHaveBeenCalledOnce();
			expect(saved).toMatchObject({
				tags: [there, expect.any(String)],
			});
			expect(named(b)).toEqual(['Vue mauve', 'doku pink']);
			expect(await of('x')).toEqual(['doku', 'Vue']);
			expect(named(b)).toEqual(['Vue mauve', 'doku pink']);
			expect(named(a)).toEqual(['Doku blue', 'Vue mauve']);
		});

		it.each(['live', 'deleted'])(
			'takes the tags of everything in a folder along, each once: %s',
			async (where) => {
				const { page, a, b, tag, named, of } = await twoVaults();
				const { id: doku } = await tag(a, 'Doku', 'blue');
				const { id: vue } = await tag(a, 'Vue', 'green');
				await tag(b, 'Doku', 'pink');
				await page.store.save({ ...folder('f'), vaultId: a });
				for (const [id, tags] of [
					['x', [doku, vue]],
					['y', [vue, 'unknown']],
				] as const)
					await page.store.save({
						...tagged(id, [...tags], 'f'),
						vaultId: a,
					});
				if (where === 'deleted') await page.store.moveToTrash('f');
				const set = vi.spyOn(settable('local'), 'set');

				if (where === 'deleted')
					await page.store.save({ ...folder('f'), vaultId: b });
				else
					await page.store.moveItem('f', {
						vaultId: b,
						parentId: null,
					});

				expect(set).toHaveBeenCalledOnce();
				expect(await of('x')).toEqual(['Doku', 'Vue']);
				expect(await of('y')).toEqual(['Vue']);
				expect(named(b)).toEqual(['Doku pink', 'Vue green']);
				// What means nothing in the new vault is gone
				expect(
					page.store.items.value.find((i) => i.id === 'y')
				).toMatchObject({ tags: [expect.any(String)] });
			}
		);

		it('keeps the ids of tags which have not arrived', async () => {
			const { page, a, tag } = await twoVaults();
			const { id: doku } = await tag(a, 'Doku');
			const x = { ...tagged('x', ['unknown', doku]), vaultId: a };
			await page.store.save(x);

			await page.store.save({ ...x, title: 'Changed' });

			expect(await page.list()).toEqual([
				{ ...tagged('x', ['unknown', doku]), title: 'Changed' },
			]);
		});

		it('leaves the tags of the trash alone when restoring', async () => {
			const { page, a, tag, of } = await twoVaults();
			const { id: doku } = await tag(a, 'Doku');
			await page.store.save({
				...tagged('x', ['unknown', doku]),
				vaultId: a,
			});
			const before = await itemRecord('x');

			await page.store.moveToTrash('x');
			await page.store.restore('x');

			expect(await itemRecord('x')).toEqual(before);
			expect(await of('x')).toEqual(['Doku']);
		});

		it('a removed tag disappears from its entries', async () => {
			const { page, a, tag, of } = await twoVaults();
			const { id } = await tag(a, 'Doku');
			await page.store.save({ ...tagged('x', [id]), vaultId: a });
			const before = await itemRecord('x');

			await page.store.removeTag(id);
			// Another window was faster
			await page.store.removeTag(id);

			expect(await of('x')).toEqual([]);
			expect(page.store.tags.value).toEqual([]);
			expect(await storedIds()).toEqual(['x']);
			expect(await itemRecord('x')).toEqual(before);
		});

		it('removes nothing but tags', async () => {
			const { page, a } = await twoVaults();
			await page.store.save({ ...bookmark('x'), vaultId: a });
			await expect(page.store.removeTag('x')).rejects.toThrow();
			await expect(
				page.store.saveTag({
					id: 'x',
					vaultId: a,
					name: 'n',
					color: 'red',
				})
			).rejects.toThrow();
			expect(await page.list()).toEqual([bookmark('x')]);
		});

		it('refuses the same name in one vault, allows it in another', async () => {
			const { page, a, b, tag, named } = await twoVaults();
			await tag(a, ' Doku ');
			const { id, createdAt } = await tag(a, 'Vue', 'blue');
			const before = await local().get(null);
			const exists = { code: 'tagExists' };

			await expect(tag(a, 'doku')).rejects.toMatchObject(exists);
			await expect(
				page.store.saveTag({
					id,
					vaultId: a,
					name: 'DOKU',
					color: 'blue',
				})
			).rejects.toMatchObject(exists);
			for (const name of ['  ', 'x'.repeat(MAX_TAG_NAME + 1)])
				await expect(tag(a, name)).rejects.toThrow();
			expect(await local().get(null)).toEqual(before);

			await tag(b, 'doku');
			const changed = await page.store.saveTag({
				id,
				vaultId: a,
				name: 'vue',
				color: 'mauve',
			});
			expect(changed).toEqual({
				id,
				vaultId: a,
				name: 'vue',
				color: 'mauve',
				createdAt,
			});
			await page.store.load();
			expect(named(a)).toEqual(['Doku red', 'vue mauve']);
			expect(named(b)).toEqual(['doku red']);
		});

		it('judges a name by what is stored, not by what this page shows', async () => {
			const { a, tag } = await twoVaults();
			const other = await openPage();
			await other.store.load();
			closePages();
			await tag(a, 'Doku');
			await expect(
				other.store.saveTag({ vaultId: a, name: 'Doku', color: 'red' })
			).rejects.toMatchObject({ code: 'tagExists' });
		});

		it('shows two tags of the same name, which still can be changed', async () => {
			const { page, a, named } = await twoVaults();
			const content = { type: 'tag', name: 'Doku', later: 1 };
			// As two devices could create them
			await put({ s: { ...content, color: 'red' } }, {}, a);
			await put({ t: { ...content, color: 'blue' } }, {}, a);
			await page.store.load();
			expect(named(a)).toEqual(['Doku blue', 'Doku red']);

			await page.store.saveTag({
				id: 't',
				vaultId: a,
				name: 'Doku',
				color: 'pink',
			});
			await page.store.load();
			expect(named(a)).toEqual(['Doku pink', 'Doku red']);
			const { key } = await vault(a);
			expect(
				await openItem('t', (await itemRecord('t')) as ItemRecord, key)
			).toMatchObject({ later: 1, color: 'pink', createdAt: 1 });
		});

		it('creates new tags with their entry in one write', async () => {
			const { page, a, b, tag, named, of } = await twoVaults();
			const { id: old } = await tag(a, 'Old');
			await tag(b, 'Node', 'pink');
			// Another window was faster
			await (
				await openPage()
			).store.saveTag({
				vaultId: a,
				name: 'Doku',
				color: 'blue',
			});
			const set = vi.spyOn(settable('local'), 'set');

			await page.store.save({ ...tagged('x', [old]), vaultId: a }, [
				{ name: 'doku', color: 'red' },
				{ name: ' Node ', color: 'green' },
				{ name: 'node', color: 'teal' },
			]);

			expect(set).toHaveBeenCalledOnce();
			expect(await of('x')).toEqual(['Doku', 'Node', 'Old']);
			expect(named(a)).toEqual(['Doku blue', 'Node green', 'Old red']);
			expect(named(b)).toEqual(['Node pink']);
		});

		it('changes the tags which are stored, not those a form still has', async () => {
			const { page, a, b, tag, named, of } = await twoVaults();
			const { id: doku } = await tag(a, 'Doku', 'blue');
			const { id: vue } = await tag(a, 'Vue', 'green');
			const form = { ...tagged('x', ['unknown', doku]), vaultId: a };
			// Without a stored entry there is only what the form has
			await page.store.save(form, [], []);
			expect(await page.list()).toEqual([tagged('x', ['unknown', doku])]);
			const { store } = await openPage();
			await store.save({ ...form, tags: ['unknown', doku, vue] });

			await page.store.save(form, [{ name: 'Node', color: 'red' }]);
			expect(await of('x')).toEqual(['Doku', 'Node', 'Vue']);
			expect(await page.list()).toMatchObject([
				{ tags: ['unknown', doku, vue, expect.any(String)] },
			]);

			await store.moveItem('x', { vaultId: b, parentId: null });
			const set = vi.spyOn(settable('local'), 'set');
			await page.store.save(
				{ ...form, vaultId: b },
				[{ name: 'New', color: 'red' }],
				['doku']
			);
			expect(set).toHaveBeenCalledOnce();
			expect(await of('x')).toEqual(['New', 'Node', 'Vue']);

			// Removed ones are not made in the next vault
			await page.store.removeTag(doku);
			await page.store.save({ ...form, vaultId: a }, [], ['Node']);
			expect(await of('x')).toEqual(['New', 'Vue']);
			expect(named(a)).toEqual(['New red', 'Node red', 'Vue green']);
		});

		it('finds the tags again when another window has moved the entry', async () => {
			const { page, a, b, tag, of } = await twoVaults();
			const { id: doku } = await tag(a, 'Doku');
			await page.store.save({ ...tagged('x', [doku]), vaultId: a });
			await (
				await openPage()
			).store.moveItem('x', {
				vaultId: b,
				parentId: null,
			});

			// The form still has the ids of the old vault
			await page.store.save({ ...tagged('x', [doku]), vaultId: b });

			expect(await of('x')).toEqual(['Doku']);
		});

		it.each([
			['full', 'QUOTA_BYTES quota exceeded'],
			['itemTooLarge', 'QUOTA_BYTES_PER_ITEM quota exceeded'],
		])(
			'changes nothing when a write is refused: %s',
			async (code, text) => {
				const { page, a, b, tag } = await twoVaults('browsercloud');
				const { id } = await tag(a, 'Doku');
				const x = { ...tagged('x', [id]), vaultId: a };
				await page.store.save(x);
				const { sync } = browser.storage;
				const before = await sync.get(null);
				const shown = page.store.tags.value;
				vi.spyOn(settable('sync'), 'set').mockRejectedValue(
					new Error(text)
				);

				for (const attempt of [
					() => page.store.save(x, [{ name: 'New', color: 'red' }]),
					() => page.store.save({ ...x, vaultId: b }),
					() => tag(a, 'New'),
				])
					await expect(attempt()).rejects.toMatchObject({ code });

				expect(await sync.get(null)).toEqual(before);
				expect(page.store.tags.value).toEqual(shown);
			}
		);

		it('are no entries, but one which does not open shows as one', async () => {
			const { page, a, tag } = await twoVaults();
			await tag(a, 'Doku');
			const { id } = await tag(a, 'Vue');
			await page.store.save({ ...bookmark('x'), vaultId: a });
			// Anyone who writes the storage can set a time
			const record = (await itemRecord(id)) as object;
			await local().set({ [`wl1:item:${id}`]: { ...record, t: 5 } });

			expect(await page.list()).toEqual([bookmark('x')]);
			expect(page.store.trash.value).toEqual([]);
			expect(page.store.tags.value).toHaveLength(2);
			expect(
				page.store.vaults.value.find((v) => v.id === a)
			).toMatchObject({ size: 1 });

			await local().set({ [`wl1:item:${id}`]: { ...record, d: 'x' } });
			expect(await page.list()).toHaveLength(2);
			expect(unreadableOf(page.store.items.value)).toMatchObject([
				{ id },
			]);
			expect(
				page.store.vaults.value.find((v) => v.id === a)
			).toMatchObject({ size: 2 });
		});

		it('go with their vault and with the page when it locks', async () => {
			const { page, a, b, tag } = await twoVaults();
			await tag(a, 'Doku');
			await tag(b, 'Vue');
			await page.store.deleteVault(b);
			expect(await storedIds()).toHaveLength(1);

			await page.app.lock();

			expect(page.store.tags.value).toEqual([]);
			await expect(tag(a, 'New')).rejects.toMatchObject(locked);
			await expect(page.store.removeTag('x')).rejects.toMatchObject(
				locked
			);
		});

		it('saves a tag into no vault which is gone', async () => {
			const { page, b, tag } = await twoVaults();
			await page.store.deleteVault(b);
			await expect(tag(b, 'Doku')).rejects.toMatchObject({
				code: 'noVault',
			});
		});
	});

	describe('duplicates', () => {
		const URL = 'https://example.com/a';
		const mark = (id: string, more: Partial<Bookmark> = {}) =>
			({
				...bookmark(id),
				url: URL,
				...more,
			}) as Omit<Bookmark, 'vaultId'>;
		// The vaults "Private" (a) and "Work" (b)
		async function open(method?: 'browsercloud') {
			const page = await openVault(method);
			const { id: b } = await page.store.createVault('Work');
			await page.store.load();
			const a = page.store.vaults.value.find((v) => v.id !== b)!.id;
			const saveIn = (vaultId: string, item: NewItem) =>
				page.store.save({ ...item, vaultId });
			const tag = async (vaultId: string, name: string, color: string) =>
				(await page.store.saveTag({ vaultId, name, color })).id;
			const get = async (id: string) => {
				await page.store.load();
				return readable(page.store.items.value).find(
					(i) => i.id === id
				) as Bookmark;
			};
			const groups = async () => {
				await page.store.load();
				return duplicateGroups(readable(page.store.items.value)).map(
					(group) => group.map((i) => i.id)
				);
			};
			return { page, a, b, saveIn, tag, get, groups };
		}

		it('merges notes and tags into the chosen one', async () => {
			const { page, a, b, saveIn, tag, get } = await open();
			await saveIn(a, folder('f'));
			const doku = await tag(a, 'Doku', 'blue');
			const own = await tag(a, 'Vue', 'red');
			const there = await tag(b, 'doku', 'pink');
			const more = await tag(b, 'Neu', 'mauve');
			const chosen = mark('x', {
				title: 'Chosen',
				note: 'First',
				parentId: 'f',
				createdAt: 5,
				tags: [doku, 'unknown'],
			});
			await saveIn(a, chosen);
			await saveIn(a, mark('y', { note: ' First\n', tags: [own, doku] }));
			await saveIn(
				b,
				mark('z', {
					url: 'http://www.example.com/a/#top',
					note: 'Second',
					tags: [there, more],
				})
			);
			await saveIn(b, mark('blank', { note: ' ' }));
			const before = await vaultData('local');
			const set = vi.spyOn(settable('local'), 'set');
			const remove = vi.spyOn(local(), 'remove');

			await page.store.mergeDuplicates('x', ['y', 'z', 'blank']);

			expect(set).toHaveBeenCalledOnce();
			expect(remove).not.toHaveBeenCalled();
			const { tags, ...merged } = await get('x');
			expect(merged).toEqual({
				...chosen,
				tags: undefined,
				vaultId: a,
				note: 'First\n\nSecond',
			});
			const added = page.store.tags.value.find(
				(t) => t.vaultId === a && t.name === 'Neu'
			);
			expect(added).toMatchObject({ color: 'mauve' });
			expect(tags).toEqual([doku, 'unknown', own, added!.id]);
			// The others as they were, but for one common time
			const trashed = page.store.trash.value;
			expect(trashed.map((i) => i.id).sort()).toEqual([
				'blank',
				'y',
				'z',
			]);
			const [{ deletedAt }] = trashed;
			const after = await vaultData('local');
			for (const id of ['y', 'z', 'blank'])
				expect(after[`wl1:item:${id}`]).toEqual({
					...(before[`wl1:item:${id}`] as object),
					t: deletedAt,
				});
		});

		it('takes two tags of the same name for one', async () => {
			const { page, a, saveIn, get } = await open();
			const label = { type: 'tag', name: 'Doku', color: 'red' };
			await put({ t1: label, t2: { ...label, name: 'doku' } }, {}, a);
			await saveIn(a, mark('x', { tags: ['t2'] }));
			await saveIn(a, mark('y', { tags: ['t1'] }));
			await page.store.mergeDuplicates('x', ['y']);
			expect((await get('x')).tags).toEqual(['t2']);
		});

		it('adds no empty fields and keeps unknown ones', async () => {
			const { page, a, saveIn, get } = await open();
			await put({ x: { ...mark('x'), later: 1 } }, {}, a);
			await saveIn(a, mark('y'));
			await page.store.mergeDuplicates('x', ['y']);
			expect(await get('x')).toEqual({
				...mark('x'),
				vaultId: a,
				later: 1,
			});
		});

		it('a merged note which is too large changes nothing', async () => {
			const { page, a, saveIn } = await open('browsercloud');
			await saveIn(a, mark('x', { note: 'x'.repeat(3_500) }));
			await saveIn(a, mark('y', { note: 'y'.repeat(3_500) }));
			const before = await vaultData('sync');
			await expect(
				page.store.mergeDuplicates('x', ['y'])
			).rejects.toMatchObject({ code: 'itemTooLarge' });
			expect(await vaultData('sync')).toEqual(before);
		});

		it('both kept do not show again, a third one does', async () => {
			const { page, a, b, saveIn, groups } = await open();
			await saveIn(a, mark('x'));
			await saveIn(b, mark('y', { createdAt: 2 }));
			expect(await groups()).toEqual([['x', 'y']]);
			const set = vi.spyOn(settable('local'), 'set');

			await page.store.keepDuplicates(['x', 'y']);

			expect(set).toHaveBeenCalledOnce();
			expect(await groups()).toEqual([]);
			await saveIn(a, mark('z', { createdAt: 3 }));
			expect(await groups()).toEqual([['x', 'y', 'z']]);
		});

		it('an entry stays kept until its address changes', async () => {
			const { page, a, b, saveIn, get } = await open();
			await saveIn(a, folder('f'));
			await saveIn(a, mark('x'));
			await saveIn(a, mark('y'));
			await page.store.keepDuplicates(['x', 'y']);
			const kept = { keep: true };

			await saveIn(a, mark('x', { title: 'Changed' }));
			expect(await get('x')).toMatchObject(kept);
			await page.store.moveItem('x', { vaultId: a, parentId: 'f' });
			await page.store.moveItem('x', { vaultId: b, parentId: null });
			expect(await get('x')).toMatchObject(kept);
			await page.store.moveToTrash('x');
			await page.store.restore('x');
			expect(await get('x')).toMatchObject(kept);
			// Still the same page
			const same = 'http://www.example.com/a/';
			await saveIn(b, mark('x', { url: same }));
			expect(await get('x')).toMatchObject(kept);

			// The form passes the entry as it was
			const other = 'https://example.com/b';
			await page.store.save({ ...(await get('x')), url: other });
			expect(await get('x')).not.toHaveProperty('keep');
		});

		it('merges what is stored now, and nothing which is no duplicate any more', async () => {
			const { page, a, saveIn, get } = await open();
			for (const id of ['x', 'y', 'z']) await saveIn(a, mark(id));
			const unchanged = async (task: () => Promise<void>) => {
				const before = await vaultData('local');
				await expect(task()).rejects.toMatchObject({
					code: 'changed',
				});
				expect(await vaultData('local')).toEqual(before);
			};
			const { mergeDuplicates, keepDuplicates } = page.store;

			// The chosen one is gone or in the trash
			await unchanged(() => mergeDuplicates('gone', ['y', 'z']));
			await page.store.moveToTrash('x');
			await unchanged(() => mergeDuplicates('x', ['y', 'z']));
			await unchanged(() => mergeDuplicates('y', ['x', 'gone']));
			await unchanged(() => keepDuplicates(['x', 'y']));
			await page.store.restore('x');

			// Another address by now
			await saveIn(a, mark('z', { url: 'https://z.example/' }));
			await unchanged(() => mergeDuplicates('x', ['z']));
			await unchanged(() => keepDuplicates(['x', 'y', 'z']));

			// Another window has changed the note; what is left is merged
			await saveIn(a, mark('y', { note: 'Newer' }));
			await mergeDuplicates('x', ['y', 'z', 'gone']);
			expect(await get('x')).toMatchObject({ note: 'Newer' });
			expect(await get('z')).toMatchObject({ url: 'https://z.example/' });
		});

		it('merges and keeps nothing after locking or if there is no room', async () => {
			const { page, a, b, saveIn, tag } = await open('browsercloud');
			await saveIn(a, mark('x'));
			await saveIn(b, mark('y', { tags: [await tag(b, 'New', 'red')] }));
			const { sync } = browser.storage;
			const used = JSON.stringify(await sync.get(null)).length;
			await sync.set({
				fill: 'x'.repeat(SYNC_QUOTA - SYNC_RESERVE - used),
			});
			const before = await sync.get(null);
			const { mergeDuplicates, keepDuplicates } = page.store;
			await expect(mergeDuplicates('x', ['y'])).rejects.toMatchObject({
				code: 'full',
			});
			await expect(keepDuplicates(['x', 'y'])).rejects.toMatchObject({
				code: 'full',
			});
			expect(await sync.get(null)).toEqual(before);
			await page.auth.lock();
			await expect(mergeDuplicates('x', ['y'])).rejects.toMatchObject(
				locked
			);
			await expect(keepDuplicates(['x', 'y'])).rejects.toMatchObject(
				locked
			);
			expect(await sync.get(null)).toEqual(before);
		});

		it('keep comes back from a backup', async () => {
			const { page, a, saveIn, groups } = await open();
			const [x, y] = [randomId(), randomId()];
			await saveIn(a, mark(x));
			await saveIn(a, mark(y));
			await page.store.keepDuplicates([x, y]);
			const { content } = await page.store.backupContent();
			await page.auth.resetVault();
			await page.app.completeSetup('local', PASSWORD, 'Private');
			await page.store.restoreBackup(content, 'keep');
			expect(await groups()).toEqual([]);
			expect(page.store.items.value).toMatchObject([
				{ keep: true },
				{ keep: true },
			]);
		});
	});

	describe('importing', () => {
		const imported = (
			vaultId: string,
			n: number,
			more: Partial<Bookmark> = {}
		) =>
			Array.from({ length: n }, (_, i) => ({
				...(bookmark(`i${i}`) as Bookmark),
				vaultId,
				...more,
			}));
		const newTag = (vaultId: string) => ({
			id: 't',
			vaultId,
			name: 'Doku',
			color: 'red',
			createdAt: 1,
		});

		it('adds entries, folders and tags in one write', async () => {
			const page = await openVault();
			await page.add(bookmark('before'));
			const vaultId = page.store.vaults.value[0].id;
			const set = vi.spyOn(local(), 'set');

			await page.store.addAll(
				[
					{ ...folder('f'), vaultId },
					...imported(vaultId, 3, { parentId: 'f', tags: ['t'] }),
				],
				[newTag(vaultId)]
			);

			expect(set).toHaveBeenCalledOnce();
			const shown = await page.list();
			expect(shown.map((i) => i.id)).toEqual([
				'before',
				'f',
				'i0',
				'i1',
				'i2',
			]);
			expect(shown[2]).toMatchObject({ parentId: 'f', tags: ['t'] });
			expect(page.store.tags.value).toEqual([newTag(vaultId)]);
		});

		it('writes nothing if the import does not fit', async () => {
			const page = await openVault('browsercloud');
			await page.add(bookmark('before'));
			const vaultId = page.store.vaults.value[0].id;
			const before = await browser.storage.sync.get(null);
			await expect(
				page.store.addAll(imported(vaultId, 300), [newTag(vaultId)])
			).rejects.toMatchObject({ name: 'StorageError', code: 'full' });
			expect(await browser.storage.sync.get(null)).toEqual(before);
			expect(page.store.items.value).toHaveLength(1);
			expect(page.store.tags.value).toEqual([]);
		});

		it('writes nothing if this device has no room', async () => {
			const page = await openVault();
			await page.store.load();
			const vaultId = page.store.vaults.value[0].id;
			const before = await local().get(null);
			vi.spyOn(settable('local'), 'set').mockRejectedValue(
				new Error('Resource::kQuotaBytes quota exceeded')
			);
			await expect(
				page.store.addAll(imported(vaultId, 2), [])
			).rejects.toMatchObject({ code: 'deviceFull' });
			expect(await local().get(null)).toEqual(before);
			expect(page.store.items.value).toEqual([]);
		});

		it('puts entries at the top whose folder is gone by now', async () => {
			const page = await openVault();
			await page.add(folder('trashed'));
			await page.add(folder('removed'));
			const vaultId = page.store.vaults.value[0].id;
			await page.store.moveToTrash('trashed');
			await page.store.remove('removed');
			const [a, b] = imported(vaultId, 2);
			await page.store.addAll(
				[
					{ ...a, parentId: 'trashed' },
					{ ...b, parentId: 'removed' },
				],
				[]
			);
			expect(await page.list()).toMatchObject([
				{ id: 'i0', parentId: null },
				{ id: 'i1', parentId: null },
			]);
		});

		it('adds nothing after locking or to a vault which is gone', async () => {
			const page = await openVault();
			await page.store.load();
			const vaultId = page.store.vaults.value[0].id;
			await expect(
				page.store.addAll(imported('gone', 1), [])
			).rejects.toMatchObject({ code: 'noVault' });
			await page.auth.lock();
			await expect(
				page.store.addAll(imported(vaultId, 1), [])
			).rejects.toMatchObject(locked);
			expect(await storedIds()).toEqual([]);
		});
	});

	describe('backup', () => {
		const [F, B, N, T, GONE] = Array.from({ length: 5 }, () => randomId());
		const T1 = Date.now() - 1_000;

		// As the forms write the address
		const link = (id: string, parentId: string | null = null) => ({
			...(bookmark(id, parentId) as Bookmark),
			url: 'https://example.com/',
		});

		// A vault "Private" with one of everything, and an empty one
		async function filled(method: 'local' | 'browsercloud' = 'local') {
			const page = await openVault(method);
			await page.store.load();
			const vaultId = page.store.vaults.value[0].id;
			await page.store.createVault('Work');
			await page.store.addAll(
				[
					{ ...folder(F), vaultId },
					{ ...link(B, F), vaultId, tags: [T] },
					{
						id: N,
						vaultId,
						type: 'note',
						content: 'Text',
						parentId: null,
						createdAt: 1,
					},
					{ ...link(GONE), vaultId },
				],
				[{ id: T, vaultId, name: 'Doc', color: 'mauve', createdAt: 1 }]
			);
			const key = `wl1:item:${GONE}`;
			const area = method === 'local' ? local() : browser.storage.sync;
			const { [key]: record } =
				await area.get<Record<string, object>>(key);
			await area.set({ [key]: { ...record, t: T1 } });
			return { page, vaultId };
		}
		const sorted = ({ vaults }: BackupContent) =>
			vaults
				.map((vault) => ({
					...vault,
					items: [...vault.items].sort((a, b) =>
						a.id < b.id ? -1 : 1
					),
				}))
				.sort((a, b) => a.name.localeCompare(b.name));

		it('holds all vaults with trash and tags, and counts what does not open', async () => {
			const { page, vaultId } = await filled();
			const damaged = { v: vaultId, k: 'k', d: 'd' };
			await local().set({
				...OTHER,
				'wl1:item:damaged': damaged,
				'wl1:item:trashed': { ...damaged, t: 5 },
				'wl1:item:lost': { ...damaged, v: 'nowhere' },
			});
			const { content, unreadable } = await page.store.backupContent();
			expect(unreadable).toBe(3);
			const [first, second] = sorted(content);
			expect(first).toMatchObject({ id: vaultId, name: 'Private' });
			expect(second).toMatchObject({ name: 'Work', items: [] });
			expect(first.items).toHaveLength(5);
			for (const item of [
				{ id: B, content: expect.objectContaining({ tags: [T] }) },
				{ id: T, content: expect.objectContaining({ color: 'mauve' }) },
				{ id: GONE, t: T1, content: expect.anything() },
			])
				expect(first.items).toContainEqual(item);
			expect(content.vaults).toHaveLength(2);
			await page.auth.lock();
			await expect(page.store.backupContent()).rejects.toMatchObject(
				locked
			);
		});

		it('brings back what has no date in the trash', async () => {
			const { page } = await filled();
			const key = `wl1:item:${GONE}`;
			const [record] = Object.values(
				await local().get<Record<string, object>>(key)
			);
			await local().set({ [key]: { ...record, t: -9e15 } });
			const { content } = await page.store.backupContent();
			await page.auth.resetVault();
			await page.app.completeSetup('local', PASSWORD, 'Private');
			await expect(
				page.store.restoreBackup(content, 'keep')
			).resolves.toMatchObject({ added: 3, skipped: 0 });
			await page.store.load();
			expect(page.store.trash.value).toMatchObject([{ id: GONE }]);
		});

		it('comes back in one write, with new keys', async () => {
			const { page } = await filled();
			const { content } = await page.store.backupContent();
			const before = await vaultData('local');
			await page.auth.resetVault();
			closePages();
			const next = await openVault('local', 'another password');
			await local().set(OTHER);
			const set = vi.spyOn(local(), 'set');
			await expect(
				next.store.restoreBackup(content, 'keep')
			).resolves.toMatchObject({
				added: 3,
				replaced: 0,
				kept: 0,
				skipped: 0,
				changed: true,
			});
			expect(set).toHaveBeenCalledOnce();

			const back = await next.store.backupContent();
			// "Private" is the one of the setup
			expect(sorted(back.content)[0].items).toEqual(
				sorted(content)[0].items
			);
			expect(sorted(back.content)[1]).toEqual(sorted(content)[1]);
			const work = `wl1:vault:${sorted(content)[1].id}`;
			const after = await vaultData('local');
			expect(after[work]).not.toEqual(before[work]);
			expect(after).toMatchObject(OTHER);
			expect(JSON.stringify(after)).not.toContain('Title of');

			// Nothing is new any more
			set.mockClear();
			for (const mode of ['keep', 'replace'] as const)
				await expect(
					next.store.restoreBackup(back.content, mode)
				).resolves.toMatchObject({ kept: 3, changed: false });
			expect(set).not.toHaveBeenCalled();
		});

		it.each(['keep', 'replace'] as const)(
			'changes nothing the second time, whatever is in the trash: %s',
			async (mode) => {
				const { page } = await filled();
				const key = `wl1:item:${GONE}`;
				const record = (await itemRecord(GONE)) as ItemRecord;
				await local().set({ [key]: { ...record, t: 1e300 } });
				const { content } = await page.store.backupContent();
				// Deleted since the backup was made
				await page.store.moveToTrash(F);
				await page.store.moveToTrash(N);
				await page.store.restoreBackup(content, mode);
				const before = await vaultData('local');
				await expect(
					page.store.restoreBackup(content, mode)
				).resolves.toMatchObject({
					added: 0,
					replaced: 0,
					changed: false,
				});
				expect(await vaultData('local')).toEqual(before);
				await page.store.load();
				const items = readable(page.store.items.value);
				expect(items.filter((i) => i.type === 'note')).toHaveLength(1);
			}
		);

		it('looks at what is stored now, not at what the page shows', async () => {
			const { page } = await filled();
			await page.store.load();
			const { content } = await page.store.backupContent();
			await local().remove(`wl1:item:${N}`);
			await expect(
				page.store.restoreBackup(content, 'keep')
			).resolves.toMatchObject({ added: 1, kept: 2 });
			expect(await storedIds()).toContain(N);
		});

		it('gives a new id to what another account has', async () => {
			const { page } = await filled();
			const { content } = await page.store.backupContent();
			const work = sorted(content)[1].id;
			await page.auth.resetVault();
			closePages();
			const next = await openVault();
			const foreign = {
				...OTHER,
				[`wl1:vault:${work}`]: {
					account: 'other',
					key: 'k',
					name: 'n',
				},
				[`wl1:item:${B}`]: { v: work, k: 'k', d: 'd' },
				// Its vault has not arrived yet
				[`wl1:item:${N}`]: { v: 'nowhere', k: 'k', d: 'd' },
			};
			await local().set(foreign);
			await next.store.restoreBackup(content, 'replace');
			expect(await vaultData('local')).toMatchObject(foreign);
			await next.store.load();
			expect(readable(next.store.items.value)).toHaveLength(3);
			expect(next.store.vaults.value.map((v) => v.name)).toEqual([
				'Private',
				'Work',
			]);
		});

		it('does not take the id of a vault which may still arrive', async () => {
			const { page } = await filled();
			const { content } = await page.store.backupContent();
			const work = sorted(content)[1].id;
			await local().remove(`wl1:vault:${work}`);
			await local().set({
				'wl1:item:early': { v: work, k: 'k', d: 'd' },
			});
			await page.store.restoreBackup(content, 'keep');
			expect(await vaultData('local')).not.toHaveProperty(
				`wl1:vault:${work}`
			);
		});

		it('keeps fields of a tag which it does not know', async () => {
			const { page, vaultId } = await filled();
			const { content } = await page.store.backupContent();
			await put({
				[T]: { type: 'tag', name: 'Doc', color: 'red', later: 1 },
			});
			await expect(
				page.store.restoreBackup(content, 'replace')
			).resolves.toMatchObject({ replaced: 0, changed: true });
			const { key } = await vault(vaultId);
			expect(
				await openItem(T, (await itemRecord(T)) as ItemRecord, key)
			).toMatchObject({ color: 'mauve', later: 1 });
		});

		it('writes nothing if it does not fit or the page is locked', async () => {
			const { page } = await filled('browsercloud');
			const { content } = await page.store.backupContent();
			for (let i = 0; i < 300; i++)
				content.vaults[0].items.push({
					id: randomId(),
					content: {
						type: 'note',
						content: 'x'.repeat(200),
						parentId: null,
						createdAt: 1,
					},
				});
			const before = await vaultData('sync');
			await expect(
				page.store.restoreBackup(content, 'keep')
			).rejects.toMatchObject({ code: 'full' });
			expect(await vaultData('sync')).toEqual(before);
			await page.auth.lock();
			await expect(
				page.store.restoreBackup(content, 'keep')
			).rejects.toMatchObject(locked);
			expect(await vaultData('sync')).toEqual(before);
		});
	});

	it('writes nothing readable', async () => {
		const page = await openVault();
		await page.add();
		await page.store.saveTag({
			vaultId: page.store.vaults.value[0].id,
			name: 'My tag',
			color: 'purple',
		});
		const text = JSON.stringify(await local().get(null));
		for (const secret of [
			'Title of',
			'example.com',
			'Private',
			'My tag',
			'purple',
			PASSWORD,
		])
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
				before.map((i) => {
					if (i.id === 'f') return { ...i, parentId: 'target' };
					// An unknown tag means nothing in the new vault
					return 'tags' in i ? { ...i, tags: [] } : i;
				})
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

		it('leaves trashed entries behind when their folder changes the vault', async () => {
			const { page, a, b, saveIn, at } = await twoVaults();
			await saveIn(a, folder('f'));
			await saveIn(a, bookmark('x', 'f'));
			await page.store.moveToTrash('x');
			const x = await itemRecord('x');

			await page.store.moveItem('f', { vaultId: b, parentId: null });

			expect(x).toMatchObject({ v: a, t: expect.any(Number) as number });
			expect(await itemRecord('x')).toEqual(x);
			await page.store.restore('x');
			expect(await at()).toEqual({ f: [b, null], x: [a, null] });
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
