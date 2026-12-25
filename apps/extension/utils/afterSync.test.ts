import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { copyId, randomId } from '@wirelock/core';
import type { Bookmark, ReadableItem } from '../types/items';
import {
	PASSWORD,
	bookmark,
	closePages,
	folder,
	onOtherDevice,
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
			'srv:pending': { 'wl1:item:x': mark },
		});
		for (const id of ['a', 'b'])
			await expect(checkRemovable(id)).rejects.toMatchObject({
				code: 'unmerged',
			});
		await expect(checkRemovable('c')).resolves.toBe(undefined);
	});

	it('is deleted only after a sync, without unsent entries', async () => {
		const page = await openVault('server');
		const { id } = await page.store.createVault('Work');
		await page.store.load();
		server.isDown = true;
		await expect(page.store.deleteVault(id)).rejects.toThrow('unreachable');
		server.isDown = false;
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
		await openVault('server');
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
	});
});
