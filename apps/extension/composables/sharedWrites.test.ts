// What a person does in a shared vault, with the rights they have there
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { Right } from '@wirelock/client';
import { createSharedVault, sealVaultName, wrapVaultKey } from '@wirelock/core';
import {
	bookmark,
	closePages,
	folder,
	type NewItem,
	type Page,
} from '../test/pages';
import { idOf, type OrgServer, type Person } from '../test/orgServer';
import {
	keyOf,
	onPage,
	plant,
	setRight,
	share,
	shown,
	team,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';
import type { ReadableItem } from '../types/items';
import { placeIn } from '../utils/items';
import { openVaults } from '../utils/open';
import { syncOrgKeys } from '../utils/orgKeys';
import { defaultPlace, isOtherPlace } from '../utils/quickSave';
import { ITEM, readRecords, writeRecords } from '../utils/records';
import { serverArea } from '../utils/serverArea';
import { runSync, statusItem } from '../utils/syncRunner';

let org: OrgServer;
let ann: Person;
let ben: Person;
let id: string;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	({ org, ann, ben, id } = await team());
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const right = (to: Right) => setRight(org, id, 'ben', to);
const inTeam = (item: NewItem) => ({ ...item, vaultId: id });
const ownOf = ({ store }: Page) => store.vaults.value[0].id;
const find = <T = ReadableItem>({ store }: Page, item: string) =>
	store.items.value.find((i) => i.id === item) as T;
const [A, B, F] = ['a', 'b', 'f'].map(idOf);
const N = idOf('item-Team');
// But for what the passes over the keys note
const storage = async () => {
	const all = await browser.storage.local.get(null);
	return Object.fromEntries(
		Object.entries(all).filter(
			([key]) => !['srv:orgReport', 'srv:status'].includes(key)
		)
	);
};
const isRefused = (task: Promise<unknown>, code = 'right') =>
	expect(task).rejects.toMatchObject({ code });

describe('who may write', () => {
	it('creates, changes, moves, tags, deletes and restores for all', async () => {
		await onPage(ben, async ({ store, ...page }) => {
			await store.save(inTeam(folder(F)));
			await store.save(inTeam(bookmark(A)), [
				{ name: 'Tag', color: 'red' },
			]);
			await store.save(inTeam(bookmark(B)));
			await store.moveItem(B, { vaultId: id, parentId: F });
			await store.load();
			const entry = find({ store, ...page }, A);
			await store.save({ ...entry, title: 'Changed' } as ReadableItem);
			const tag = store.tags.value[0];
			await store.saveTag({ ...tag, name: 'Other' }, tag);
			await store.keepDuplicates([A, B]);
			await store.moveToTrash(F);
			await store.load();
			expect(store.trash.value.map((i) => i.id).sort()).toEqual([B, F]);
			await store.restore(F);
			await runSync();
			expect((await statusItem.getValue()).refused ?? {}).toEqual({});
		});
		for (const { kv } of org.items.values()) expect(kv).toBe(1);
		await work(ann);
		await onPage(ann, async (page) => {
			expect(find(page, B)).toMatchObject({ parentId: F, keep: true });
			expect(find(page, A)).toMatchObject({ title: 'Changed' });
			expect(page.store.tags.value).toMatchObject([
				{ vaultId: id, name: 'Other' },
			]);
		});
	});

	it('merges duplicates in one vault, and never of two', async () => {
		await onPage(ben, async ({ store, ...page }) => {
			const own = ownOf({ store, ...page });
			await store.save(
				inTeam({ ...bookmark(A), note: 'one' } as NewItem)
			);
			await store.save(
				inTeam({ ...bookmark(B), note: 'two' } as NewItem)
			);
			await store.save({ ...bookmark(F), vaultId: own });
			const before = await storage();
			await isRefused(store.mergeDuplicates(A, [B, F]), 'changed');
			await isRefused(store.keepDuplicates([A, B, F]), 'changed');
			expect(await storage()).toEqual(before);
			await store.mergeDuplicates(A, [B]);
			await store.load();
			expect(find({ store, ...page }, A)).toMatchObject({
				note: 'one\n\ntwo',
			});
			expect(store.trash.value).toMatchObject([{ id: B }]);
		});
	});

	it('deletes nothing for good, which takes the right to manage', async () => {
		await onPage(ben, async ({ store }) => {
			await store.save(inTeam(bookmark(A)), [
				{ name: 'Tag', color: 'red' },
			]);
			await store.moveToTrash(N);
			await runSync();
			await store.load();
			const before = await storage();
			await isRefused(store.emptyTrash([N]));
			await isRefused(store.remove(A));
			await isRefused(store.removeTag(store.tags.value[0].id));
			await store.emptyTrash();
			expect(await storage()).toEqual(before);
		});
		await work(ann);
		await onPage(ann, async ({ store }) => {
			await store.removeTag(store.tags.value[0].id);
			await store.emptyTrash([N]);
			await runSync();
		});
		expect(org.items.get(N)!.k).toBeNull();
	});

	it('puts what does not open into the trash', async () => {
		org.items.get(N)!.d = org.items.get(N)!.k!;
		org.touch();
		org.items.get(N)!.seq = org.vaults.get(id)!.seq;
		await work(ben);
		await onPage(ben, async ({ store }) => {
			expect(store.items.value).toMatchObject([{ type: 'unreadable' }]);
			await store.moveToTrash(N);
			await runSync();
			await store.load();
			expect(store.trash.value).toMatchObject([{ id: N }]);
		});
		expect(org.items.get(N)!.t).toEqual(expect.any(Number));
	});
});

it('offers nothing of a vault which does not open to be deleted one by one', async () => {
	await onPage(ann, async ({ store }) => {
		expect(find({ store } as Page, N)).toBeDefined();
		// As with a key which the user has not accepted yet
		const key = `srv:wl1:vault:${id}`;
		const { [key]: vault } = await browser.storage.local.get(key);
		await browser.storage.local.set({
			[key]: { ...(vault as object), key: 'broken' },
		});
		await store.load();
		expect(store.vaults.value.map((one) => one.id)).not.toContain(id);
		expect(store.items.value).toEqual([]);
	});
});

it('who may only read changes nothing at all', async () => {
	org.items.get(N)!.t = 5;
	org.items.get(N)!.seq = org.vaults.get(id)!.seq + 1;
	right('read');
	await onPage(ann, async ({ store }) => {
		await store.save(inTeam(bookmark(A)), [{ name: 'Tag', color: 'red' }]);
		await store.save(inTeam(folder(F)));
		await runSync();
	});
	await work(ben);
	await onPage(ben, async (page) => {
		const { store } = page;
		expect(store.vaults.value).toMatchObject([{}, { right: 'read' }]);
		expect(store.vaults.value[0].right).toBeUndefined();
		const entry = find(page, A);
		const tag = store.tags.value[0];
		const before = await storage();
		await isRefused(store.save({ ...entry, title: 'x' } as ReadableItem));
		await isRefused(store.save(inTeam(bookmark(B))));
		await isRefused(store.moveItem(A, { vaultId: id, parentId: F }));
		await isRefused(store.moveToTrash(A));
		await isRefused(store.restore(N));
		await isRefused(store.emptyTrash([N]));
		await isRefused(store.remove(A));
		await isRefused(store.removeTag(tag.id));
		await isRefused(store.saveTag({ ...tag, name: 'New' }));
		await isRefused(store.addAll([inTeam(bookmark(B))], []));
		await store.emptyTrash();
		expect(await storage()).toEqual(before);
	});
});

it('a vault which is only for reading is offered nowhere for writing', async () => {
	const places = (store: Page['store']) => {
		const [own, theirs] = store.vaults.value;
		const { value: writable } = store.writable;
		const folder = { id: 'f', vaultId: id } as never;
		// A folder of it as the standard one, from before
		const stored = { vaultId: id, parentId: 'f', shared: true as const };
		const items = [{ ...bookmark('f'), type: 'folder', vaultId: id }];
		const standard = defaultPlace(writable, items as never, stored);
		return {
			writable: writable.length,
			items: store.writableItems.value.length,
			own: own.id,
			isOtherPlace: isOtherPlace(standard, stored),
			places: [
				placeIn(writable, folder, theirs),
				placeIn(writable, undefined, theirs),
				standard,
			].map((place) => place.vaultId),
		};
	};
	await onPage(ben, async ({ store }) => {
		expect(places(store)).toMatchObject({
			...{ writable: 2, items: 1, isOtherPlace: false },
			places: [id, id, id],
		});
	});
	right('read');
	await work(ben);
	await onPage(ben, async ({ store }) => {
		const { own, ...rest } = places(store);
		expect(rest).toEqual({
			...{ writable: 1, items: 0, isOtherPlace: true },
			places: [own, own, own],
		});
		expect([store.mayIn(id), store.mayIn(own, 'manage')]).toEqual([
			false,
			true,
		]);
	});
});

describe('while a form is open', () => {
	it('nothing goes into a vault which was private and is shared now', async () => {
		await onPage(ben, async (page) => {
			const { store } = page;
			const own = ownOf(page);
			const later = (await store.createVault('Later')).id;
			const mine = (i: NewItem) => ({ ...i, vaultId: own });
			const entry = await store.save(mine(bookmark(A)));
			await store.load();
			const { usePlace } = await import('./usePlace');
			const form = usePlace();
			form.begin(A, entry);
			// The private one is gone, and Ann has made one with its id
			await store.deleteVault(own);
			await runSync();
			const grants = {
				'member:ann': 'manage',
				'member:ben': 'write',
			} as const;
			await share('Planted', ann, grants, undefined, own);
			org.touch();
			await runSync();
			await syncOrgKeys(ben.opened, () => true);
			await runSync();
			await store.load();
			const planted = store.vaults.value.find((v) => v.id === own);
			expect(planted).toMatchObject({ name: 'Planted', shared: true });
			const before = JSON.stringify(await storage());

			const secret = { note: 'my secret', ...form.chosen() };
			const known = { ...entry, ...form.start.value };
			const typed = { ...entry, ...secret } as ReadableItem;
			const error: unknown = await store
				.save(typed, [], [], known)
				.catch((e: unknown) => e);
			expect(error).toMatchObject({ code: 'movedShared' });
			// A new one there, a tag and an import, too
			await isRefused(store.save(mine(bookmark(B))), 'movedShared');
			await isRefused(
				store.saveTag({ vaultId: own, name: 'x', color: 'red' }),
				'movedShared'
			);
			await isRefused(
				store.addAll([mine(bookmark(B))], []),
				'movedShared'
			);
			await isRefused(
				store.moveItem(N, { vaultId: own, parentId: null }),
				'movedShared'
			);
			expect(JSON.stringify(await storage())).toBe(before);
			// It is no choice for what is new
			expect(store.writable.value.map((v) => v.id)).not.toContain(own);

			await form.refused(error);
			expect(form.chosen().vaultId).toBe(later);
		});
	});

	it('an entry of others under an id seen in a private vault does not show', async () => {
		const planting = await plant(ann, id, F, {
			...{ type: 'folder', name: 'Planted' },
			...{ parentId: null, createdAt: 1 },
		});
		await onPage(ben, async (page) => {
			const { store } = page;
			const own = ownOf(page);
			await store.save({ ...folder(F), vaultId: own });
			await store.load();
			await store.remove(F);
			await runSync();
			await runSync();
			await store.load();
			planting();
			await runSync();
			await store.load();
			expect((await readRecords(serverArea)).items.get(F)?.v).toBe(id);
			// So neither an open folder nor the question of a form takes it for
			// the one of the user
			expect(find(page, F)).toBeUndefined();
			expect(find(page, N)).toBeDefined();
			// Nor does the number of its vault
			const vault = store.vaults.value.find((v) => v.id === id);
			expect(vault?.size).toBe(1);
		});
	});

	it('a new key of the vault is used for what is saved then', async () => {
		org.vaults.get(id)!.stale = true;
		org.touch();
		await work(ann);
		expect(org.vaults.get(id)!.version).toBe(2);
		await onPage(ben, async (page) => {
			const entry = find(page, N);
			await runSync();
			await page.store.save({ ...entry, title: 'Later' } as ReadableItem);
			await runSync();
		});
		expect(org.items.get(N)!.kv).toBe(2);
		await work(ann);
		expect(await shown(ann)).toEqual([['Team', 'Later']]);
	});

	it('a key which the server has planted gets nothing', async () => {
		const planted = await createSharedVault('Team', id);
		const me = await keyOf(ann);
		const { publicKey: to } = org.members.get('ben')!.key!;
		const vault = org.vaults.get(id)!;
		await onPage(ben, async (page) => {
			const entry = find(page, N);
			Object.assign(vault, {
				version: 2,
				name: await sealVaultName(id, 2, planted.key, 'Team'),
			});
			Object.assign(vault.grants.get('member:ben')!, {
				wrap: await wrapVaultKey(id, 2, planted.raw, me, to),
			});
			org.touch();
			await runSync();
			const before = await storage();
			await isRefused(
				page.store.save({ ...entry, title: 'x' } as ReadableItem),
				'noVault'
			);
			await isRefused(page.store.save(inTeam(bookmark(A))), 'noVault');
			const after = await storage();
			for (const key of Object.keys(after))
				if (key.includes('wl1:item:'))
					expect(Reflect.get(after, key)).toEqual(
						Reflect.get(before, key)
					);
		});
	});

	it('a right that is gone stores nothing', async () => {
		await onPage(ben, async (page) => {
			const entry = find(page, N);
			right('read');
			await runSync();
			const before = await storage();
			await isRefused(
				page.store.save({ ...entry, title: 'x' } as ReadableItem)
			);
			expect(await storage()).toEqual(before);
		});
	});

	it('nothing is sealed to a key which this device has not accepted', async () => {
		await ben.on(async () => {
			const records = await readRecords(serverArea);
			const vaults = await openVaults(records, ben.opened);
			const mine = vaults.get(id)!;
			const [[item, record]] = records.items;
			const { k, d } = records.items.get(N)!;
			const write = (change: object, as: object = {}) =>
				writeRecords(
					'server',
					{ [ITEM + item]: { ...record, d: k, ...change } },
					[],
					new Map([[id, { ...mine, ...as }]])
				);
			const before = await storage();
			await isRefused(write({ kv: 2 }), 'changed');
			await isRefused(write({ kv: undefined }), 'changed');
			await isRefused(write({}, { wrap: 'another' }), 'changed');
			await isRefused(
				writeRecords('server', { [ITEM + idOf('x')]: { v: id, k, d } }),
				'changed'
			);
			expect(await storage()).toEqual(before);
		});
	});
});
