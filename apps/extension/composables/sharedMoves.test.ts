// Moves into and out of a shared vault: a copy, and the deletion once the server has it
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { movedId } from '@wirelock/core';
import {
	bookmark,
	closePages,
	folder,
	type NewItem,
	type Page,
} from '../test/pages';
import { idOf, type OrgServer, type Person } from '../test/orgServer';
import { onPage, setRight, team } from '../test/orgSteps';
import { keepNull } from '../test/storage';
import type { ReadableItem } from '../types/items';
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

const inTeam = (item: NewItem) => ({ ...item, vaultId: id });
const ownOf = ({ store }: Page) =>
	store.vaults.value.find((v) => !v.shared)!.id;
const [A, B, F] = ['a', 'b', 'f'].map(idOf);
const N = idOf('item-Team');
const titles = ({ store }: Page, vaultId: string) =>
	store.items.value
		.filter((i) => i.vaultId === vaultId)
		.map((i) => ('title' in i ? i.title : i.type))
		.sort();
const RED = [{ name: 'Tag', color: 'red' }];

describe('a move', () => {
	it('takes a folder into the team, with its content and tags by name', async () => {
		await onPage(ben, async (page) => {
			const { store } = page;
			const own = ownOf(page);
			const mine = (i: NewItem) => ({ ...i, vaultId: own });
			await store.save(
				mine({ ...folder(F), title: 'Folder' } as NewItem)
			);
			await store.save(
				mine({
					...bookmark(A),
					title: 'Inside',
					parentId: F,
				} as NewItem),
				RED
			);
			await store.save(inTeam(bookmark(B)), [
				{ name: 'tag', color: 'blue' },
			]);
			await runSync();
			const moved = await store.moveItem(F, {
				vaultId: id,
				parentId: null,
			});
			expect(moved).toBe(await movedId(F, id));
			// Until the server has the copy, the entry is there twice
			await store.load();
			expect(titles(page, own)).toEqual(['Folder', 'Inside']);
			await runSync();
			await store.load();
			expect(titles(page, own)).toEqual([]);
			const copy = store.items.value.find(
				(i) => i.type === 'bookmark' && i.parentId === moved
			) as { id: string; tags: string[] };
			expect(copy.id).toBe(await movedId(A, id));
			const there = store.tags.value.filter((t) => t.vaultId === id);
			expect(there).toMatchObject([{ name: 'tag', color: 'blue' }]);
			expect(copy.tags).toEqual([there[0].id]);
		});
	});

	it('out of the team takes the right to manage', async () => {
		await onPage(ben, async (page) => {
			const before = await browser.storage.local.get(null);
			await expect(
				page.store.moveItem(N, { vaultId: ownOf(page), parentId: null })
			).rejects.toMatchObject({ code: 'right' });
			expect(await browser.storage.local.get(null)).toEqual(before);
		});
		await onPage(ann, async (page) => {
			const { store } = page;
			const own = ownOf(page);
			await store.moveItem(N, { vaultId: own, parentId: null });
			await runSync();
			await store.load();
			expect(titles(page, own)).toContain('In Team');
			expect(titles(page, id)).toEqual([]);
		});
		expect(org.items.get(N)!.k).toBeNull();
	});

	it('makes another copy only if the first one is there already', async () => {
		await onPage(ann, async (page) => {
			const { store } = page;
			const own = ownOf(page);
			const to = { vaultId: own, parentId: null };
			await store.moveItem(N, to);
			await expect(store.moveItem(N, to)).rejects.toMatchObject({
				code: 'onTheWay',
			});
		});
	});

	it('from the form takes what was typed along', async () => {
		await onPage(ann, async (page) => {
			const { store } = page;
			const own = ownOf(page);
			const entry = store.items.value.find(
				(i) => i.id === N
			) as ReadableItem;
			const saved = await store.save(
				{ ...entry, vaultId: own, title: 'Typed' } as ReadableItem,
				RED,
				[],
				entry
			);
			expect(saved.id).toBe(await movedId(N, own));
			await runSync();
			await store.load();
			expect(titles(page, own)).toContain('Typed');
			expect(titles(page, id)).toEqual([]);
			expect(store.tags.value).toMatchObject([{ vaultId: own }]);
		});
	});

	it('leaves the entry if it was changed on the way, and says so', async () => {
		await onPage(ann, async (page) => {
			const { store } = page;
			const own = ownOf(page);
			await store.moveItem(N, { vaultId: own, parentId: null });
			const entry = store.items.value.find(
				(i) => i.id === N
			) as ReadableItem;
			await store.save({ ...entry, title: 'Newer' } as ReadableItem);
			await runSync();
			await store.load();
			expect(titles(page, own)).toContain('In Team');
			expect(titles(page, id)).toEqual(['Newer']);
			expect((await statusItem.getValue()).unmoved).toEqual([
				{ key: `wl1:item:${N}`, reason: 'changed' },
			]);
		});
	});

	it('with a right which the server does not grant leaves the entry', async () => {
		await onPage(ben, async (page) => {
			const { store } = page;
			const own = ownOf(page);
			setRight(org, id, 'ben', 'manage');
			await runSync();
			await store.load();
			await store.moveItem(N, { vaultId: own, parentId: null });
			setRight(org, id, 'ben', 'write');
			await runSync();
			await store.load();
			expect(titles(page, own)).toContain('In Team');
			expect(titles(page, id)).toEqual(['In Team']);
			expect((await statusItem.getValue()).unmoved).toMatchObject([
				{ key: `wl1:item:${N}` },
			]);
		});
		expect(org.items.get(N)!.k).not.toBeNull();
	});
});
