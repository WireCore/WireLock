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
	openConflicts,
	openPage,
	openVault,
	type Page,
} from '../test/pages';
import { TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';
import type { OpenMerge } from '../utils/afterSync';
import { createReplicaStore, readPending } from '../utils/serverArea';
import { runSync } from '../utils/syncRunner';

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
const titles = async (page: Page) =>
	(await page.list())
		.map((i) => ('title' in i ? i.title : 'name' in i ? i.name : ''))
		.sort();

// Entries which both devices have, changed on both; this one has synced since
async function changedOnBoth(
	here: object,
	there: object,
	items = [bookmark(randomId())]
) {
	const first = await openVault('server');
	for (const item of items) await first.add(item);
	await runSync();
	await elsewhere(async (other) => {
		for (const { id } of items) await edit(other, id, there);
	});
	const page = await openPage();
	for (const { id } of items) await edit(page, id, here);
	await runSync();
	const view = await openConflicts();
	return { id: items[0].id, page, view, merge: view.merges.value![0] };
}
const recordOf = async (id: string) =>
	(await browser.storage.local.get(`srv:wl1:item:${id}`))[
		`srv:wl1:item:${id}`
	];
const fieldsOf = async (merge: OpenMerge) =>
	(await import('./useConflicts')).fieldsOf(merge);

describe('the choice', () => {
	it('is made for each field, and keeps what was merged', async () => {
		const { id, page, view, merge } = await changedOnBoth(
			{ title: 'Here', note: 'Here', url: 'https://here.example' },
			{ title: 'There', note: 'There' }
		);
		expect((await fieldsOf(merge)).map(({ name }) => name)).toEqual([
			'title',
			'note',
		]);
		const settled = { title: 'mine', note: 'theirs' } as const;
		await expect(view.settle(merge, settled)).resolves.toBe(true);

		const result = {
			title: 'Here',
			note: 'There',
			url: 'https://here.example',
		};
		expect(await page.list()).toMatchObject([result]);
		await runSync();
		expect(await readPending()).toEqual({});
		await elsewhere(async (other) =>
			expect(await other.list()).toMatchObject([result])
		);
		await view.refresh();
		expect(view.merges.value).toEqual([]);
		expect(id).toBeTruthy();
	});

	it('writes the record of a side as it is if that is the result', async () => {
		const { id, view, merge } = await changedOnBoth(
			{ title: 'Here' },
			{ title: 'There' }
		);
		const theirs = merge.seen.mark.theirs!.record;
		await expect(view.settle(merge, { title: 'theirs' })).resolves.toBe(
			true
		);
		expect(await recordOf(id)).toEqual(theirs);
		expect(await readPending()).toEqual({});
	});

	it('is asked for again if the server has a newer version', async () => {
		const { id, page, view, merge } = await changedOnBoth(
			{ title: 'Here', note: 'Here' },
			{ title: 'There', note: 'There' }
		);
		await elsewhere((other) => edit(other, id, { title: 'Newer' }));
		await openPage();
		await runSync();
		const again = await openConflicts();
		await expect(
			again.settle(merge, { title: 'theirs', note: 'mine' })
		).resolves.toBe(false);
		expect(await titles(page)).toEqual(['Here']);
		const [next] = again.merges.value!;
		expect(next).toMatchObject({
			theirs: { content: { title: 'Newer', note: 'There' } },
		});

		// What was chosen for a field stays as long as both sides are the same
		const { keptChoices } = await import('./useConflicts');
		expect(
			keptChoices(merge, next, { title: 'theirs', note: 'theirs' })
		).toEqual({ note: 'theirs' });
		expect(
			keptChoices(merge, next, { title: 'mine', note: 'mine' })
		).toEqual({ note: 'mine' });
		// Nobody can tell what has changed in one which does not open
		const closed = { ...merge, theirs: null } as OpenMerge;
		expect(keptChoices(closed, closed, { whole: 'mine' })).toEqual({});
		expect(view.merges.value).toHaveLength(1);
	});

	it('keeps nothing readable in the storage', async () => {
		const { view, merge } = await changedOnBoth(
			{ title: 'Secret here' },
			{ title: 'Secret there' }
		);
		await view.keepBoth(merge);
		for (const area of ['local', 'session'] as const)
			expect(
				JSON.stringify(await browser.storage[area].get(null))
			).not.toContain('Secret');
	});

	it('is not needed for an entry which was deleted here since', async () => {
		const { id, page, view } = await changedOnBoth(
			{ title: 'Here' },
			{ title: 'There' }
		);
		await page.store.remove(id);
		await view.refresh();
		expect(view.merges.value).toEqual([]);
	});

	it('refuses what is larger than the server takes', async () => {
		const { id, view, merge } = await changedOnBoth(
			{ title: 'Here' },
			{ title: 'There' }
		);
		const before = await recordOf(id);
		const { mine } = merge as { mine: { content: { note?: string } } };
		mine.content.note = 'x'.repeat(800_000);
		await expect(view.keepBoth(merge)).rejects.toMatchObject({
			code: 'tooLarge',
		});
		expect(await recordOf(id)).toEqual(before);
	});

	it('says that the device is full, and stays', async () => {
		const { view, merge } = await changedOnBoth(
			{ title: 'Here' },
			{ title: 'There' }
		);
		vi.spyOn(browser.storage.local, 'set').mockRejectedValueOnce(
			new Error('QUOTA_BYTES quota exceeded')
		);
		await expect(view.settle(merge, { title: 'mine' })).rejects.toThrow(
			expect.objectContaining({ code: 'deviceFull' })
		);
		await view.refresh();
		expect(view.merges.value).toHaveLength(1);
	});
});

describe('keeping both', () => {
	it('leaves the one of the server its id, and adds the other', async () => {
		const { id, page, view, merge } = await changedOnBoth(
			{ title: 'Here', url: 'https://here.example' },
			{ title: 'There' }
		);
		const theirs = merge.seen.mark.theirs!.record;
		expect(view.canKeepBoth(merge)).toBe(true);
		await expect(view.keepBoth(merge)).resolves.toBe(true);

		expect(await recordOf(id)).toEqual(theirs);
		const both = [
			{ id, title: 'There' },
			{ id: copyId(id, 1), title: 'Here', url: 'https://here.example' },
		].sort((a, b) => (a.id < b.id ? -1 : 1));
		expect(await page.list()).toMatchObject(both);
		// Only the new one has to be sent
		expect(await readPending()).toEqual({
			[`wl1:item:${copyId(id, 1)}`]: { revision: 0, base: null },
		});
		// A second click, or another window
		await expect(view.keepBoth(merge)).resolves.toBe(false);
		await expect(view.settle(merge, { title: 'mine' })).resolves.toBe(
			false
		);
		expect(await page.list()).toHaveLength(2);

		// The answer gets lost: sent again, but there is no third one
		let lost = 0;
		server.after = ({ path }) => {
			if (path.endsWith('/changes') && lost++ === 0)
				throw new TypeError('Failed to fetch');
		};
		await runSync().catch(() => {});
		await runSync();
		expect(lost).toBeGreaterThan(0);
		await elsewhere(async (other) =>
			expect(await other.list()).toMatchObject(both)
		);
	});

	it('is not offered for a folder, nor for one in the trash', async () => {
		const { view, merge, id } = await changedOnBoth(
			{ name: 'Here' },
			{ name: 'There' },
			[folder(randomId())]
		);
		expect(view.canKeepBoth(merge)).toBe(false);
		await expect(view.keepBoth(merge)).rejects.toThrow();
		expect(id).toBeTruthy();
	});

	it('is not offered if the vault is on the server no more', async () => {
		const { merge } = await changedOnBoth(
			{ title: 'Here' },
			{ title: 'There' }
		);
		const { canKeepBoth } = await import('../utils/afterSync');
		const now = await createReplicaStore().read();
		expect(canKeepBoth(now, merge)).toBe(true);
		expect(canKeepBoth({ ...now, vaults: new Map() }, merge)).toBe(false);
	});

	it('is offered for each of several', async () => {
		const items = [bookmark(randomId()), bookmark(randomId())];
		const { page, view } = await changedOnBoth(
			{ title: 'Here' },
			{ title: 'There' },
			items
		);
		expect(view.merges.value).toHaveLength(2);
		for (const merge of view.merges.value!) await view.keepBoth(merge);
		expect(await titles(page)).toEqual(['Here', 'Here', 'There', 'There']);
	});
});

describe('a side', () => {
	it('in the trash comes back with what was changed on the other', async () => {
		const id = randomId();
		const first = await openVault('server');
		await first.add(bookmark(id));
		await runSync();
		await elsewhere(async (other) => {
			await edit(other, id, { title: 'There' });
			await other.store.moveToTrash(id);
		});
		const page = await openPage();
		await edit(page, id, { title: 'Here' });
		await runSync();
		const view = await openConflicts();
		const [merge] = view.merges.value!;
		// It would be another live entry which the user wanted to be rid of
		expect(view.canKeepBoth(merge)).toBe(false);
		await view.settle(merge, { title: 'theirs' });
		expect(await titles(page)).toEqual(['There']);
	});

	it('which does not open can only be taken or left as a whole', async () => {
		const id = randomId();
		const first = await openVault('server');
		await first.add(bookmark(id));
		await runSync();
		await elsewhere((other) => edit(other, id, { title: 'There' }));
		const page = await openPage();
		await edit(page, id, { title: 'Here' });
		const key = `srv:wl1:item:${id}`;
		const mine = (await recordOf(id)) as object;
		await browser.storage.local.set({
			[key]: { ...mine, d: 'AAAA' },
			'srv:stamp': 'changed',
		});
		await runSync();
		const view = await openConflicts();
		const [merge] = view.merges.value!;
		expect(merge).toMatchObject({
			mine: null,
			theirs: { content: { title: 'There' } },
		});
		expect(await fieldsOf(merge)).toMatchObject([{ name: 'whole' }]);
		expect(view.canKeepBoth(merge)).toBe(false);
		await expect(view.settle(merge, { whole: 'theirs' })).resolves.toBe(
			true
		);
		expect(await titles(page)).toEqual(['There']);
	});
});

describe('a vault', () => {
	const setMark = async (vaultId: string, key: string) => {
		const name = `srv:wl1:vault:${vaultId}`;
		const record = (await browser.storage.local.get(name))[name] as object;
		const theirs = { record: { ...record, key }, revision: 9 };
		await browser.storage.local.set({
			[`srv:mark:wl1:vault:${vaultId}`]: {
				revision: 1,
				base: null,
				theirs,
			},
			'srv:stamp': key,
		});
	};

	it('with another key keeps its entries waiting, not closed', async () => {
		const { page, view } = await changedOnBoth(
			{ title: 'Here' },
			{ title: 'There' }
		);
		expect(view.waiting.value).toEqual([]);
		// Does not open here, so it is not resealed either
		await setMark(page.store.vaults.value[0].id, 'other');
		await view.refresh();
		expect(view.merges.value).toEqual([]);
		// The vault and the entry
		expect(view.waiting.value).toHaveLength(2);
	});

	it('which the server has no more is told, and moving the entry ends it', async () => {
		const id = randomId();
		const first = await openVault('server');
		await first.add(bookmark(id));
		const { id: B } = await first.store.createVault('B');
		const { id: C } = await first.store.createVault('C');
		await runSync();
		const move = async (page: Page, vaultId: string) => {
			await page.store.load();
			await page.store.moveItem(id, { vaultId, parentId: null });
		};
		await elsewhere(async (other) => {
			await move(other, C);
			await other.store.deleteVault(B);
		});
		const page = await openPage();
		await move(page, B);
		await expect(runSync()).resolves.toMatchObject({ lostVaults: [B] });
		const view = await openConflicts();
		const [merge] = view.merges.value!;
		expect(view.lostVault(merge, {})).toBeUndefined();
		expect(view.lostVault(merge, { vault: 'theirs' })).toBeUndefined();
		expect(view.lostVault(merge, { vault: 'mine' })).toBe(B);
		expect(view.canKeepBoth(merge)).toBe(false);
		await view.settle(merge, { vault: 'mine' });

		// Never sent, and told as long as it is so
		await runSync();
		expect(Object.keys(await readPending())).toContain(`wl1:item:${id}`);
		const { useSync } = await import('./useSync');
		const { lostVaults } = useSync();
		await vi.waitFor(() => expect(lostVaults.value).toEqual([B]));

		await move(page, C);
		await runSync();
		await vi.waitFor(() => expect(lostVaults.value).toEqual([]));
		expect(await readPending()).toEqual({});
		await page.store.load();
		expect(page.store.vaults.value.map((v) => v.id)).not.toContain(B);
		expect(page.store.items.value).toMatchObject([{ id, vaultId: C }]);
	});

	it('which the server has no more is told also if it was renamed here', async () => {
		const id = randomId();
		const first = await openVault('server');
		const { id: B } = await first.store.createVault('B');
		await first.store.save({ ...bookmark(id), vaultId: B });
		await runSync();
		await elsewhere((other) => other.store.deleteVault(B));
		const page = await openPage();
		await edit(page, id, { title: 'Here' });
		await page.store.renameVault(B, 'New');
		await runSync();
		await runSync();
		const { useSync } = await import('./useSync');
		const { lostVaults } = useSync();
		await vi.waitFor(() => expect(lostVaults.value).toEqual([B]));
		// The other way out
		await page.store.load();
		await page.store.deleteVault(B);
		await vi.waitFor(() => expect(lostVaults.value).toEqual([]));
		await runSync();
		expect(await readPending()).toEqual({});
		await vi.waitFor(() => expect(lostVaults.value).toEqual([]));
	});
});

it('a vault renamed on two devices takes the chosen name', async () => {
	const first = await openVault('server');
	await first.store.load();
	const [{ id }] = first.store.vaults.value;
	await runSync();
	await elsewhere((other) => other.store.renameVault(id, 'There'));
	const page = await openPage();
	await page.store.load();
	await page.store.renameVault(id, 'Here');
	await runSync();
	const view = await openConflicts();
	const [merge] = view.merges.value!;
	expect(await fieldsOf(merge)).toEqual([
		{ name: 'name', mine: 'Here', theirs: 'There' },
	]);
	expect(view.canKeepBoth(merge)).toBe(false);
	await expect(view.settle(merge, { name: 'theirs' })).resolves.toBe(true);
	await page.store.load();
	expect(page.store.vaults.value).toMatchObject([{ name: 'There' }]);
});

it('names the folders, tags and vaults of both sides', async () => {
	const [here, there] = [folder(randomId()), folder(randomId())];
	const item = bookmark(randomId());
	const first = await openVault('server');
	for (const one of [here, there, item]) await first.add(one);
	await runSync();
	await elsewhere((other) => edit(other, item.id, { parentId: there.id }));
	const page = await openPage();
	await edit(page, item.id, { parentId: here.id });
	await runSync();
	const view = await openConflicts();
	const [merge] = view.merges.value!;
	expect(await fieldsOf(merge)).toEqual([
		{ name: 'parentId', mine: here.id, theirs: there.id },
	]);
	expect(view.names.value.get(here.id)).toBe(here.id);
	expect(view.names.value.get(there.id)).toBe(there.id);
	const bookmarkNow = (await page.list()).find((i) => i.id === item.id);
	expect((bookmarkNow as Bookmark).parentId).toBe(here.id);
});

it('shows two moves as one choice, with the folder and the tags', async () => {
	const at = (v: string, parentId: string | null, tags: string[]) => ({
		v,
		content: { type: 'bookmark', title: 'a', parentId, tags },
	});
	const merge = {
		kind: 'item',
		mine: at('one', 'f', ['x']),
		theirs: at('two', null, []),
		conflicts: ['vault'],
	} as unknown as OpenMerge;
	expect(await fieldsOf(merge)).toEqual([
		{
			name: 'vault',
			mine: { vault: 'one', parentId: 'f', tags: ['x'] },
			theirs: { vault: 'two', parentId: null, tags: [] },
		},
	]);
});

it('tells when the version of the server came there, if it can be true', async () => {
	const { savedAt } = await import('./useConflicts');
	const at = (seconds: number) =>
		savedAt({
			seen: { mark: { theirs: { record: null, revision: seconds } } },
		} as unknown as OpenMerge);
	const now = Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 1000);
	expect(at(now - 60)).toBe(Date.UTC(2026, 0, 1) + (now - 60) * 1000);
	expect(at(0)).toBeUndefined();
	// The clock of this device or of the server is wrong
	expect(at(now + 3600)).toBeUndefined();
});
