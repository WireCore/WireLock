import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { Mark } from '@wirelock/client';
import { copyId, createVault as newVault, randomId } from '@wirelock/core';
import type { Bookmark, ReadableItem } from '../types/items';
import {
	PASSWORD,
	bookmark,
	closePages,
	folder,
	onOtherDevice,
	openConflicts,
	openPage,
	openVault,
	type Page,
} from '../test/pages';
import { TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';
import { closeMerge, finishSync, openMerge } from './afterSync';
import { createReplicaStore, readPending } from './serverArea';
import { checkRemovable, runSync, statusItem } from './syncRunner';

let server: TestServer;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	server = new TestServer();
	await signIn(server);
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

// Of the page opened last
const sync = async () => (await import('../composables/useSync')).useSync();

// Another device with the same account. It comes new each time.
const elsewhere = <T>(task: (page: Page) => Promise<T>) =>
	onOtherDevice(async () => {
		await signIn(server);
		const page = await openPage();
		await expect(page.app.openServer()).resolves.toBe('found');
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
		await page.store.load();
		const result = await task(page);
		await runSync();
		return result;
	});

const edit = async (page: Page, id: string, change: object) => {
	await page.store.load();
	const item = page.store.items.value.find((i) => i.id === id)!;
	await page.store.save({ ...item, ...change } as ReadableItem);
};
const find = async (page: Page, id: string) => {
	await page.store.load();
	return page.store.items.value.find((i) => i.id === id) as Bookmark;
};
const opened = (page: Page) => ({
	accountId: page.auth.accountId.value!,
	userKey: page.auth.userKey.value!,
});
const conflicts = async () =>
	Object.keys(await browser.storage.local.get(null)).filter((key) =>
		key.startsWith('srv:conflict:')
	);

// An entry which both devices have, changed on both; this one has synced since
async function changedOnBoth(here: object, there: object) {
	const id = randomId();
	const first = await openVault('server');
	await first.add(bookmark(id));
	await runSync();
	await elsewhere((other) => edit(other, id, there));
	const page = await openPage();
	await edit(page, id, here);
	await expect(runSync()).resolves.toMatchObject({
		toMerge: [`wl1:item:${id}`],
	});
	return { id, page };
}

describe('an entry changed on two devices', () => {
	it('is merged without a question if the fields differ', async () => {
		const { id, page } = await changedOnBoth(
			{ title: 'Here' },
			{ url: 'https://there.example' }
		);
		await vi.waitFor(async () =>
			expect(await find(page, id)).toMatchObject({
				title: 'Here',
				url: 'https://there.example',
			})
		);
		expect(await conflicts()).toEqual([]);
		await runSync();
		expect(await readPending()).toEqual({});
		await elsewhere(async (other) =>
			expect(await find(other, id)).toMatchObject({
				title: 'Here',
				url: 'https://there.example',
			})
		);
	});

	it('waits for the user if both changed the same, sealed', async () => {
		const { id, page } = await changedOnBoth(
			{ title: 'Secret here' },
			{ title: 'Secret there' }
		);
		const key = `wl1:item:${id}`;
		const { conflicts: shown, pendingCount } = await sync();
		await vi.waitFor(() => expect(shown.value).toEqual([key]));
		expect(await conflicts()).toEqual([`srv:conflict:${id}`]);
		expect(pendingCount.value).toBe(1);
		// Until then this device shows its own version, also after more syncs
		await runSync();
		expect((await find(page, id)).title).toBe('Secret here');
		const stored = JSON.stringify(await browser.storage.local.get(null));
		expect(stored).not.toContain('Secret');

		const store = createReplicaStore();
		const merge = await openMerge(await store.read(), key, opened(page));
		expect(merge).toMatchObject({
			kind: 'item',
			conflicts: ['title'],
			mine: { content: { title: 'Secret here' } },
			theirs: { content: { title: 'Secret there' } },
		});
		await expect(
			closeMerge(store, merge!, 'theirs', opened(page))
		).resolves.toBe(true);
		await vi.waitFor(() => expect(shown.value).toEqual([]));
		expect(await conflicts()).toEqual([]);
		expect(await readPending()).toEqual({});
		expect((await find(page, id)).title).toBe('Secret there');
	});

	it('is not overwritten if it changes while the user chooses', async () => {
		const { id, page } = await changedOnBoth(
			{ title: 'Here' },
			{ title: 'There' }
		);
		const store = createReplicaStore();
		const key = `wl1:item:${id}`;
		const merge = await openMerge(await store.read(), key, opened(page));
		await edit(page, id, { title: 'Here again' });
		await expect(
			closeMerge(store, merge!, 'theirs', opened(page))
		).resolves.toBe(false);
		expect((await find(page, id)).title).toBe('Here again');
	});

	it('waits while the page is locked', async () => {
		const id = randomId();
		const first = await openVault('server');
		await first.add(bookmark(id));
		await runSync();
		await elsewhere((other) => edit(other, id, { note: 'There' }));
		const page = await openPage();
		await edit(page, id, { title: 'Here' });
		await page.auth.lock();
		await runSync();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect((await readPending())[`wl1:item:${id}`].theirs).toBeDefined();
		await page.auth.unlock(PASSWORD);
		await vi.waitFor(async () =>
			expect(await find(page, id)).toMatchObject({
				title: 'Here',
				note: 'There',
			})
		);
	});
});

describe('a vault', () => {
	it('is not deleted while a merge needs it', async () => {
		const { page } = await changedOnBoth(
			{ title: 'Here' },
			{ title: 'There' }
		);
		const other = await page.store.createVault('Work');
		await page.store.load();
		const id = page.store.vaults.value.find(
			(vault) => vault.id !== other.id
		)!.id;
		await expect(page.store.deleteVault(id)).rejects.toMatchObject({
			code: 'unmerged',
		});
		await expect(page.store.deleteVault(other.id)).resolves.toBe(undefined);
	});

	it('is not deleted for either version which waits', async () => {
		const theirs = (v: string, server?: string) => ({
			record: { v },
			revision: 1,
			...(server && {
				server: { record: { v: server }, revision: 2 },
			}),
		});
		const mark = { revision: 0, base: null, theirs: theirs('a', 'b') };
		await browser.storage.local.set({
			'srv:mark:wl1:item:x': mark,
		});
		for (const id of ['a', 'b'])
			await expect(checkRemovable(id)).rejects.toMatchObject({
				code: 'unmerged',
			});
		await expect(checkRemovable('c')).resolves.toEqual(new Set());
	});

	it('is deleted only after a sync, without unsent entries', async () => {
		const page = await openVault('server');
		const { id } = await page.store.createVault('Work');
		await page.store.load();
		server.isDown = true;
		await expect(page.store.deleteVault(id)).rejects.toThrow('unreachable');
		server.isDown = false;
		// Nothing waits, but nobody is signed in
		await runSync();
		const { loginItem } = await import('./server');
		const login = await loginItem.getValue();
		await loginItem.setValue({ ...login!, token: null });
		await expect(page.store.deleteVault(id)).rejects.toMatchObject({
			code: 'noServer',
		});
		await loginItem.setValue(login);
		server.data.maxItems = 0;
		const entry = { ...bookmark(randomId()), vaultId: id };
		await page.store.save(entry);
		await expect(page.store.deleteVault(id)).rejects.toMatchObject({
			code: 'unsent',
		});
		await expect(page.store.hasVaultRecord(id)).resolves.toBe(true);
		server.data.maxItems = Infinity;
		await page.store.deleteVault(id);
		await runSync();
		expect(server.data.data.vaults.get(id)?.key).toBeNull();
	});

	it('is not deleted with what another device has just added', async () => {
		const first = await openVault('server');
		const { id } = await first.store.createVault('Work');
		await runSync();
		await elsewhere((other) =>
			other.store.save({ ...bookmark(randomId()), vaultId: id })
		);
		const page = await openPage();
		await page.store.load();
		await expect(page.store.deleteVault(id)).rejects.toMatchObject({
			code: 'changed',
		});
		// Now the user has seen it
		await page.store.deleteVault(id);
	});

	it('which is back after it was deleted here asks once more', async () => {
		const first = await openVault('server');
		const { id } = await first.store.createVault('Work');
		await runSync();
		await first.store.deleteVault(id);
		await elsewhere((other) =>
			other.store.save({ ...bookmark(randomId()), vaultId: id })
		);
		const page = await openPage();
		await expect(runSync()).resolves.toMatchObject({ toConfirm: [id] });
		await runSync();
		const { toConfirm, dismissReturned } = await sync();
		await vi.waitFor(() => expect(toConfirm.value).toEqual([id]));
		await page.store.load();
		expect(page.store.vaults.value.map((vault) => vault.id)).toContain(id);
		await dismissReturned(id);
		await vi.waitFor(() => expect(toConfirm.value).toEqual([]));
	});

	it('renamed on two devices waits for the user', async () => {
		const first = await openVault('server');
		await first.store.load();
		const [{ id }] = first.store.vaults.value;
		await elsewhere((other) => other.store.renameVault(id, 'There'));
		const page = await openPage();
		await page.store.renameVault(id, 'Here');
		await runSync();
		const { conflicts: shown } = await sync();
		await vi.waitFor(() =>
			expect(shown.value).toEqual([`wl1:vault:${id}`])
		);
		const store = createReplicaStore();
		const merge = await openMerge(
			await store.read(),
			`wl1:vault:${id}`,
			opened(page)
		);
		expect(merge).toMatchObject({ mine: 'Here', theirs: 'There' });
		await closeMerge(store, merge!, 'mine', opened(page));
		await runSync();
		expect(await readPending()).toEqual({});
		await page.store.load();
		expect(page.store.vaults.value[0].name).toBe('Here');
	});
});

describe('deleting a vault which the server has no more', () => {
	const move = async (page: Page, id: string, vaultId: string) => {
		await page.store.load();
		await page.store.moveItem(id, { vaultId, parentId: null });
	};
	const onServer = (id: string) => server.data.data.items.get(id);

	// X in the vault A, which both devices have, as B and C
	async function start() {
		const X = randomId();
		const page = await openVault('server');
		await page.add(bookmark(X));
		const A = page.store.vaults.value[0].id;
		const { id: B } = await page.store.createVault('B');
		const { id: C } = await page.store.createVault('C');
		await runSync();
		return { X, A, B, C, page };
	}
	async function remove(B: string) {
		const page = await openPage();
		await expect(runSync()).resolves.toMatchObject({ lostVaults: [B] });
		await page.store.load();
		await page.store.deleteVault(B);
		return page;
	}
	// Here at once, and everywhere after the next sync
	async function expectAt(page: Page, X: string, v: string, title: string) {
		const expected = { vaultId: v, title };
		expect(await find(page, X)).toMatchObject(expected);
		await runSync();
		expect(await find(page, X)).toMatchObject(expected);
		expect(await readPending()).toEqual({});
		expect(onServer(X)).toMatchObject({
			v,
			k: expect.any(String) as string,
		});
		await elsewhere(async (other) =>
			expect(await find(other, X)).toMatchObject(expected)
		);
	}
	async function expectGone(page: Page, id: string, B: string) {
		await runSync();
		expect(await find(page, id)).toBeUndefined();
		expect(page.store.vaults.value.map((v) => v.id)).not.toContain(B);
		expect(await readPending()).toEqual({});
		expect(onServer(id)?.k ?? null).toBeNull();
		await elsewhere(async (other) =>
			expect(await find(other, id)).toBeUndefined()
		);
	}
	const drop = (when: 'before' | 'after') => {
		const lose = ({ path }: { path: string }) => {
			if (path.endsWith('/changes'))
				throw new TypeError('Failed to fetch');
		};
		if (when === 'before') server.intercept = lose;
		else server.after = lose;
	};
	const mend = () => {
		server.intercept = () => {};
		server.after = () => {};
	};

	it('brings back an entry which was only moved here', async () => {
		const { X, A, B, page: first } = await start();
		await move(first, X, B);
		await edit(first, X, { title: 'Here' });
		await elsewhere((other) => other.store.deleteVault(B));
		await expectAt(await remove(B), X, A, `Title of ${X}`);
	});

	it('brings back an entry whose conflict was settled into it', async () => {
		const { X, B, C } = await start();
		await elsewhere(async (other) => {
			await move(other, X, C);
			await other.store.deleteVault(B);
		});
		const page = await openPage();
		await move(page, X, B);
		await runSync();
		const store = createReplicaStore();
		const merge = await openMerge(
			await store.read(),
			`wl1:item:${X}`,
			opened(page)
		);
		await expect(
			closeMerge(store, merge!, 'mine', opened(page))
		).resolves.toBe(true);
		await expectAt(await remove(B), X, C, `Title of ${X}`);
	});

	it.each(['title', 'vault'] as const)(
		'takes the version of the server if a conflict is still open: %s',
		async (what) => {
			const { X, A, B, C, page: first } = await start();
			await elsewhere(async (other) => {
				if (what === 'title') await edit(other, X, { title: 'There' });
				else await move(other, X, C);
				await other.store.deleteVault(B);
			});
			await move(first, X, B);
			if (what === 'title') await edit(first, X, { title: 'Here' });
			const page = await openPage();
			await expect(runSync()).resolves.toMatchObject({
				toMerge: [`wl1:item:${X}`],
			});
			await vi.waitFor(async () =>
				expect(await conflicts()).toEqual([`srv:conflict:${X}`])
			);
			await page.store.load();
			await page.store.deleteVault(B);
			await runSync();
			expect(await conflicts()).toEqual([]);
			await expectAt(
				page,
				X,
				what === 'title' ? A : C,
				what === 'title' ? 'There' : `Title of ${X}`
			);
			expect(page.store.vaults.value.map((v) => v.id)).not.toContain(B);
		}
	);

	it('takes along what was never sent', async () => {
		const { X, A, B, page: first } = await start();
		const id = randomId();
		await first.store.save({ ...bookmark(id), vaultId: B });
		await elsewhere((other) => other.store.deleteVault(B));
		const page = await remove(B);
		await expectGone(page, id, B);
		await expectAt(page, X, A, `Title of ${X}`);
	});

	it.each(['before', 'after'] as const)(
		'knows what became of a change whose request was cut: %s it arrived',
		async (when) => {
			const { X, A, B, page: first } = await start();
			await edit(first, X, { title: 'Sent' });
			drop(when);
			await expect(runSync()).rejects.toThrow();
			mend();
			await move(first, X, B);
			await elsewhere((other) => other.store.deleteVault(B));
			await expectAt(await remove(B), X, A, 'Sent');
		}
	);

	it('knows that a move did not arrive', async () => {
		const { X, A, B, page: first } = await start();
		await move(first, X, B);
		drop('before');
		await expect(runSync()).rejects.toThrow();
		mend();
		await elsewhere((other) => other.store.deleteVault(B));
		await expectAt(await remove(B), X, A, `Title of ${X}`);
	});

	it('takes along what went with it on the server', async () => {
		const { X, B, page: first } = await start();
		await move(first, X, B);
		drop('after');
		await expect(runSync()).rejects.toThrow();
		mend();
		await edit(first, X, { title: 'Here' });
		await elsewhere((other) => other.store.deleteVault(B));
		await expectGone(await remove(B), X, B);
	});

	it('refuses while it is not known what the server has', async () => {
		const { X, A, B, page } = await start();
		await move(page, X, B);
		await statusItem.setValue({ lostVaults: [B] });
		const name = `srv:mark:wl1:item:${X}`;
		const mark = (await browser.storage.local.get(name))[name] as Mark;
		const put = (values: object) =>
			browser.storage.local.set({ ...values, 'srv:stamp': randomId() });
		await expect(checkRemovable(B)).resolves.toEqual(
			new Set([`wl1:item:${X}`])
		);
		await put({ [name]: { ...mark, sent: mark.base } });
		await expect(checkRemovable(B)).rejects.toMatchObject({
			code: 'unsent',
		});
		// The vault it would go back to was deleted here
		await put({ [name]: mark, [`srv:wl1:vault:${A}`]: null });
		await expect(checkRemovable(B)).rejects.toMatchObject({
			code: 'moveFirst',
		});
	});

	it('works also if it does not open here', async () => {
		const { X, A, B, page: first } = await start();
		await move(first, X, B);
		await elsewhere((other) => other.store.deleteVault(B));
		const name = `srv:wl1:vault:${B}`;
		const record = (await browser.storage.local.get(name))[name] as object;
		await browser.storage.local.set({
			[name]: { ...record, key: 'broken' },
			'srv:stamp': 'broken',
		});
		await expectAt(await remove(B), X, A, `Title of ${X}`);
	});
});

describe('a vault whose key on the server does not open here', () => {
	const setTheirs = async (page: Page, id: string, change: object) => {
		const record = (await createReplicaStore().read()).records.get(
			`wl1:vault:${id}`
		)!;
		await browser.storage.local.set({
			[`srv:mark:wl1:vault:${id}`]: {
				revision: 1,
				base: record,
				theirs: { record: { ...record, ...change }, revision: 1 },
			},
			'srv:stamp': randomId(),
		});
		await finishSync(opened(page));
	};

	it('is a conflict until it opens', async () => {
		const page = await openVault('server');
		await page.store.load();
		const [{ id }] = page.store.vaults.value;
		await runSync();
		await setTheirs(page, id, { key: 'other' });
		expect(await conflicts()).toEqual([`srv:conflict:${id}`]);
		const { conflicts: shown } = await sync();
		await vi.waitFor(() =>
			expect(shown.value).toEqual([`wl1:vault:${id}`])
		);
		// Another key of the same account
		const { record } = await newVault(
			opened(page).accountId,
			opened(page).userKey,
			page.store.vaults.value[0].name,
			id
		);
		await setTheirs(page, id, record);
		expect(await conflicts()).toEqual([]);
	});

	it('is none once another device has deleted it', async () => {
		const first = await openVault('server');
		const { id } = await first.store.createVault('Work');
		await runSync();
		await elsewhere((other) => other.store.deleteVault(id));
		const page = await openPage();
		await setTheirs(page, id, { key: 'other' });
		expect(await conflicts()).toEqual([`srv:conflict:${id}`]);
		await runSync();
		expect(await conflicts()).toEqual([]);
	});

	it('can be deleted if the server has it no more', async () => {
		const first = await openVault('server');
		const { id } = await first.store.createVault('Work');
		await runSync();
		await first.store.save({ ...bookmark(randomId()), vaultId: id });
		await elsewhere((other) => other.store.deleteVault(id));
		const page = await openPage();
		await setTheirs(page, id, { key: 'other' });
		await expect(runSync()).resolves.toMatchObject({ lostVaults: [id] });
		// Its own mark still has the other version, which is no question any more
		expect((await readPending())[`wl1:vault:${id}`].theirs).toBeDefined();
		const { lostVaults } = await sync();
		await vi.waitFor(() => expect(lostVaults.value).toEqual([id]));
		await page.store.load();
		await page.store.deleteVault(id);
		await runSync();
		expect(await conflicts()).toEqual([]);
		expect(await readPending()).toEqual({});
	});
});

describe('an id which belongs to somebody else', () => {
	it('is replaced, with everything that names it', async () => {
		const page = await openVault('server');
		const [F, a, tag] = [randomId(), randomId(), randomId()];
		await page.add(folder(F));
		await page.add(bookmark(a, F));
		const [{ id: vaultId }] = page.store.vaults.value;
		await page.store.saveTag({
			vaultId,
			name: 'Red',
			color: 'red',
		});
		const [{ id: tagId }] = page.store.tags.value;
		await edit(page, a, { tags: [tagId] });
		server.data.foreign.add(F).add(tagId).add(tag);
		await runSync();
		await vi.waitFor(async () =>
			expect(await find(page, a)).toMatchObject({
				parentId: copyId(F, 1),
				tags: [copyId(tagId, 1)],
			})
		);
		await runSync();
		expect(await readPending()).toEqual({});
		expect([...server.data.data.items.keys()].sort()).toEqual(
			[a, copyId(F, 1), copyId(tagId, 1)].sort()
		);
		expect(await find(page, F)).toBeUndefined();
	});

	it('is replaced without losing what is saved meanwhile', async () => {
		const page = await openVault('server');
		const id = randomId();
		await page.add(bookmark(id));
		await page.store.load();
		server.data.foreign.add(id);
		const { subtle } = crypto;
		const encrypt = subtle.encrypt.bind(subtle);
		let saved: Promise<void> | undefined;
		// Sealing for the new id has begun
		vi.spyOn(subtle, 'encrypt').mockImplementation(async (...args) => {
			const isFirst = !saved;
			saved ??= Promise.resolve().then(() =>
				edit(page, id, { title: 'Saved meanwhile' })
			);
			if (isFirst) await saved;
			return encrypt(...args);
		});
		await runSync();
		await vi.waitFor(async () =>
			expect(await find(page, copyId(id, 1))).toMatchObject({
				title: 'Saved meanwhile',
			})
		);
		expect(await find(page, id)).toBeUndefined();
	});

	// As `writeMove` leaves it: `source` goes once the server has the copy
	const copyTo = async (page: Page, source: string, copy: string) => {
		await page.add(bookmark(copy));
		await createReplicaStore().apply(({ records, marks }) => {
			const key = `wl1:item:${copy}`;
			const moved = {
				key: `wl1:item:${source}`,
				record: records.get(`wl1:item:${source}`)!,
			};
			return { marks: new Map([[key, { ...marks.get(key)!, moved }]]) };
		});
	};
	const live = () =>
		[...server.data.data.items.values()]
			.filter(({ k }) => k !== null)
			.map(({ id }) => id)
			.sort();

	it('is replaced for a copy, and its source goes nevertheless', async () => {
		const page = await openVault('server');
		const [a, copy] = [randomId(), randomId()];
		await page.add(bookmark(a));
		await runSync();
		await copyTo(page, a, copy);
		server.data.foreign.add(copy);
		await runSync();
		await vi.waitFor(async () => {
			await runSync();
			expect(await readPending()).toEqual({});
		});
		expect(live()).toEqual([copyId(copy, 1)]);
	});

	it.each(['the same', 'changed', 'in a folder with another id'])(
		'is replaced for the source of a copy: %s',
		async (what) => {
			const page = await openVault('server');
			const [F, a, copy] = [randomId(), randomId(), randomId()];
			const inFolder = what === 'in a folder with another id';
			if (inFolder) await page.add(folder(F));
			await page.add(bookmark(a, inFolder ? F : undefined));
			await copyTo(page, a, copy);
			if (what === 'changed') await edit(page, a, { title: 'Later' });
			server.data.foreign.add(inFolder ? F : a);
			// The copy still waits when the id is replaced
			server.data.maxItems = 0;
			const source = inFolder ? a : copyId(a, 1);
			await runSync();
			await vi.waitFor(async () => {
				const { parentId } = (await find(page, source)) ?? {};
				expect(parentId).toBe(inFolder ? copyId(F, 1) : null);
			});
			server.data.maxItems = Infinity;
			const told: unknown[] = [];
			await vi.waitFor(async () => {
				told.push(...((await runSync())?.unmoved ?? []));
				expect(await readPending()).toEqual({});
			});
			const isLeft = what === 'changed';
			expect(live()).toEqual(
				[
					copy,
					...(inFolder ? [copyId(F, 1)] : []),
					...(isLeft ? [source] : []),
				].sort()
			);
			expect(told).toEqual(
				isLeft ? [{ key: `wl1:item:${source}`, reason: 'changed' }] : []
			);
		}
	);

	it('does not keep a merge waiting if it cannot be replaced', async () => {
		const [id, other] = [randomId(), randomId()];
		const first = await openVault('server');
		await first.add(bookmark(id));
		await runSync();
		await elsewhere((device) =>
			edit(device, id, { url: 'https://example.org/' })
		);
		const page = await openPage();
		await edit(page, id, { title: 'Here' });
		await page.add(bookmark(other));
		server.data.foreign.add(other);
		// The spy is there already
		const set = vi.spyOn(
			browser.storage.local as { set(values: object): Promise<void> },
			'set'
		);
		const write = set.getMockImplementation()!;
		set.mockImplementation(async (values) => {
			if (`srv:wl1:item:${copyId(other, 1)}` in values)
				throw new Error('no room');
			return write(values);
		});
		// Locked, so that the page itself does not merge in between
		const keys = opened(page);
		await page.auth.lock();
		await runSync();
		await finishSync(keys);
		await page.auth.unlock(PASSWORD);
		expect(await find(page, id)).toMatchObject({
			title: 'Here',
			url: 'https://example.org/',
		});
	});

	it('is not replaced for a vault deleted on another device', async () => {
		const page = await openVault('server');
		const { id } = await page.store.createVault('Work');
		await statusItem.setValue({
			refused: { [`wl1:vault:${id}`]: 'EX' },
			lostVaults: [id],
		});
		await finishSync(opened(page));
		await page.store.load();
		expect(page.store.vaults.value).toHaveLength(2);
		expect(page.store.vaults.value.map((vault) => vault.id)).toContain(id);
	});

	it('is not replaced for a sent vault which another device has deleted', async () => {
		const page = await openVault('server');
		await runSync();
		const { id } = await page.store.createVault('Work');
		await page.store.save({ ...bookmark(randomId()), vaultId: id });
		server.after = ({ path }) => {
			if (path.endsWith('/changes')) throw new TypeError('lost');
		};
		await runSync().catch(() => {});
		server.after = () => {};
		await elsewhere((other) => other.store.deleteVault(id));
		const next = await openPage();
		await runSync();
		expect(await readPending()).toMatchObject({
			[`wl1:vault:${id}`]: { base: null, sent: {} },
		});
		await finishSync(opened(next));
		await runSync();
		await next.store.load();
		expect(next.store.vaults.value.map((vault) => vault.id)).toContain(id);
		expect(server.data.data.vaults.has(copyId(id, 1))).toBe(false);
		expect((await statusItem.getValue()).lostVaults).toEqual([id]);
	});

	it('is replaced for a vault which a backup has brought back', async () => {
		const page = await openVault('server');
		const { id } = await page.store.createVault('Work');
		const [a, b] = [randomId(), randomId()];
		await page.store.save({ ...bookmark(a), vaultId: id });
		await page.store.save({ ...bookmark(b), vaultId: id });
		await page.store.moveToTrash(b);
		await runSync();
		await runSync();
		const { content } = await page.store.backupContent();
		await page.store.deleteVault(id);
		await runSync();
		await runSync();
		expect(await readPending()).toEqual({});

		const vaults = async () => {
			await vi.waitFor(async () => {
				await runSync();
				expect(await readPending()).toEqual({});
			});
			await page.store.load();
			return page.store.vaults.value.map((vault) => vault.id).sort();
		};
		await page.store.restoreBackup(content, 'keep');
		const after = await vaults();
		expect(after).toHaveLength(2);
		expect(after).toContain(copyId(id, 1));
		expect((await statusItem.getValue()).lostVaults).toEqual([]);
		expect((await find(page, a)).vaultId).toBe(copyId(id, 1));
		expect(page.store.trash.value).toMatchObject([{ id: b }]);
		await elsewhere(async (other) => {
			expect(await find(other, a)).toMatchObject({
				vaultId: copyId(id, 1),
			});
		});

		// Again, it is found
		const again = await openPage();
		await again.store.restoreBackup(content, 'keep');
		await again.store.load();
		expect(again.store.vaults.value).toHaveLength(2);
		expect(again.store.items.value).toHaveLength(1);
	});

	it('is replaced for a vault, which keeps its entries', async () => {
		const page = await openVault('server');
		const { id } = await page.store.createVault('Work');
		const [a, b] = [randomId(), randomId()];
		await page.store.save({ ...bookmark(a), vaultId: id });
		await page.store.save({ ...bookmark(b), vaultId: id });
		await page.store.moveToTrash(b);
		server.data.foreign.add(id);
		await runSync();
		await vi.waitFor(async () =>
			expect((await find(page, a)).vaultId).toBe(copyId(id, 1))
		);
		await runSync();
		expect(await readPending()).toEqual({});
		expect([...server.data.data.items.keys()].sort()).toEqual(
			[a, b].sort()
		);
		await page.store.load();
		expect(page.store.trash.value).toMatchObject([
			{ id: b, vaultId: copyId(id, 1), title: `Title of ${b}` },
		]);
		expect(page.store.vaults.value.map(({ name }) => name).sort()).toEqual([
			'Private',
			'Work',
		]);
	});
});

it('loses nothing if two devices restore the same backup of a deleted vault', async () => {
	const page = await openVault('server');
	const { id } = await page.store.createVault('Work');
	const [a, b] = [randomId(), randomId()];
	for (const item of [a, b])
		await page.store.save({ ...bookmark(item), vaultId: id });
	await runSync();
	const { content } = await page.store.backupContent();
	await page.store.deleteVault(id);
	await runSync();
	await page.store.restoreBackup(content, 'keep');
	const settled = () =>
		vi.waitFor(async () => {
			await runSync();
			expect(await readPending()).toEqual({});
		});
	// Before the other one learns of it
	await elsewhere(async (other) => {
		expect(other.store.vaults.value).toHaveLength(1);
		await other.store.restoreBackup(content, 'keep');
		await settled();
	});

	const here = await openPage();
	const view = await openConflicts();
	await vi.waitFor(async () => {
		await runSync();
		await view.refresh();
		expect(view.merges.value).toHaveLength(2);
	});
	const names = (of: Page) => of.store.vaults.value.map(({ name }) => name);
	await here.store.load();
	expect(names(here).sort()).toEqual(['Private', 'Work', 'Work']);
	for (const vault of ['mine', 'theirs'] as const)
		// A sync may come in between: then it is asked again, as in the window
		await vi.waitFor(async () => {
			await view.refresh();
			const [merge] = view.merges.value!;
			expect(await view.settle(merge, { vault })).toBe(true);
		});
	await settled();
	const items = async (of: Page) => {
		await of.store.load();
		return of.store.items.value.map((i) => [i.id, i.vaultId]).sort();
	};
	const kept = await items(here);
	expect(kept.map(([item]) => item)).toEqual([a, b].sort());
	expect(new Set(kept.map(([, vault]) => vault)).size).toBe(2);
	await elsewhere(async (other) => {
		expect(await items(other)).toEqual(kept);
		expect(names(other)).toHaveLength(3);
	});
});

it('seals entries again for the key which the server has', async () => {
	const backup = (id: string, ...ids: string[]) => ({
		vaults: [
			{
				id,
				name: 'Work',
				items: ids.map((item) => {
					const content = { ...bookmark(item) } as Partial<
						ReturnType<typeof bookmark>
					>;
					delete content.id;
					return { id: item, content: content as never };
				}),
			},
		],
	});
	const [vault, a, b, c] = [1, 2, 3, 4].map(() => randomId());
	await openVault('server');
	await runSync();
	await elsewhere((other) =>
		other.store.restoreBackup(backup(vault, a, b), 'keep')
	);
	const page = await openPage();
	await page.store.restoreBackup(backup(vault, a, c), 'keep');
	await expect(runSync()).resolves.toMatchObject({ toReseal: [vault] });
	await vi.waitFor(async () =>
		expect(
			[a, b, c].map(
				(id) => page.store.items.value.find((i) => i.id === id)?.type
			)
		).toEqual(['bookmark', 'bookmark', 'bookmark'])
	);
	await vi.waitFor(async () => {
		await runSync();
		expect(await readPending()).toEqual({});
	});
	await elsewhere(async (other) => {
		expect(other.store.items.value.map(({ type }) => type)).toEqual([
			'bookmark',
			'bookmark',
			'bookmark',
		]);
	});
});

describe('keys which the server has lost', () => {
	const lose = () => {
		server.data.data.keys = null;
		server.data.data.vaults.clear();
		server.data.data.items.clear();
	};

	it('are created again with everything, never with `again`', async () => {
		const page = await openVault('server');
		const id = randomId();
		await page.add(bookmark(id));
		await runSync();
		lose();
		await runSync();
		await vi.waitFor(() =>
			expect(server.data.data.items.has(id)).toBe(true)
		);
		const created = server.calls.filter(
			({ method, path }) => method === 'POST' && path.endsWith('/keys/me')
		);
		expect(created).toHaveLength(2);
		expect(created[1].body).not.toHaveProperty('again');
	});

	it('do not go to a login which comes just then', async () => {
		await openVault('server');
		await runSync();
		lose();
		const { loginItem } = await import('./server');
		const mine = (await loginItem.getValue())!;
		// Read once for the check; whoever reads it again gets the other one
		const page = await openPage();
		const token = server.token();
		await statusItem.setValue({
			keys: 'missing',
			owner: `${mine.email} ${mine.origin}`,
		});
		const read = vi.spyOn(loginItem, 'getValue');
		read.mockResolvedValueOnce(mine).mockResolvedValue({
			...mine,
			email: 'other@example.com',
			token,
		});
		await finishSync(opened(page)).catch(() => {});
		expect(
			server.calls
				.filter(({ method }) => method === 'POST')
				.filter(({ path }) => path === '/api/v1/keys/me')
				.map(({ headers }) => headers.get('authorization'))
		).not.toContain(`Bearer ${token}`);
	});

	it('do not go to another login', async () => {
		const page = await openVault('server');
		await page.add(bookmark(randomId()));
		await runSync();
		lose();
		const { loginItem } = await import('./server');
		await loginItem.setValue({
			...(await loginItem.getValue())!,
			email: 'other@example.com',
		});
		await runSync();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(server.data.data.keys).toBeNull();
		expect((await statusItem.getValue()).keys).toBe('missing');

		// Until the user says so
		const { uploadVaults } = await sync();
		server.data.seconds += 10;
		await uploadVaults();
		expect(server.data.data.keys).not.toBeNull();
		expect((await statusItem.getValue()).keys).toBeUndefined();
		expect(server.data.data.items.size).toBeGreaterThan(0);
		expect(await readPending()).toEqual({});
	});
});
