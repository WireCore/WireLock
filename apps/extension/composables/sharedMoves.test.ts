// Moves into and out of a shared vault: a copy, and the deletion once the server has it
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { copyId, movedId, sealItem } from '@wirelock/core';
import {
	bookmark,
	closePages,
	folder,
	type NewItem,
	type Page,
} from '../test/pages';
import { idOf, type OrgServer, type Person } from '../test/orgServer';
import {
	closeVault,
	confirm,
	onPage,
	setRight,
	share,
	team,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';
import type { ReadableItem } from '../types/items';
import { openVaults } from '../utils/open';
import { readRecords } from '../utils/records';
import { readPending, serverArea } from '../utils/serverArea';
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

	it('makes the next copy if the entry was left, and is moved again', async () => {
		await onPage(ann, async (page) => {
			const { store } = page;
			const own = ownOf(page);
			const to = { vaultId: own, parentId: null };
			await store.moveItem(N, to);
			const entry = store.items.value.find((i) => i.id === N);
			await store.save({ ...entry, title: 'Newer' } as ReadableItem);
			await runSync();
			const first = await movedId(N, own);
			expect(await store.moveItem(N, to)).toBe(copyId(first, 1));
			await runSync();
			await store.load();
			expect(titles(page, own)).toEqual(['In Team', 'Newer']);
			expect(titles(page, id)).toEqual([]);
		});
	});

	it('goes on by itself if the page is closed before the sync', async () => {
		await onPage(ann, (page) =>
			page.store.moveItem(N, { vaultId: ownOf(page), parentId: null })
		);
		expect(org.items.get(N)!.k).not.toBeNull();
		// Locked, in the background
		await ann.on(() => runSync());
		await onPage(ann, async (page) => {
			expect(titles(page, ownOf(page))).toEqual(['In Team']);
			expect(titles(page, id)).toEqual([]);
		});
		expect(org.items.get(N)!.k).toBeNull();
	});

	it('leaves the entry if the server claims a right, but refuses', async () => {
		const wrap = org.wrap.bind(org);
		org.wrap = (...args) => {
			const found = wrap(...args);
			return { ...found, shared: { ...found.shared, right: 'manage' } };
		};
		org.touch();
		await onPage(ben, async (page) => {
			await runSync();
			await page.store.load();
			const own = ownOf(page);
			await page.store.moveItem(N, { vaultId: own, parentId: null });
			await runSync();
			await runSync();
			await page.store.load();
			expect(titles(page, own)).toEqual(['In Team']);
			expect(titles(page, id)).toEqual(['In Team']);
			const { undone = [], unmoved = [] } = await statusItem.getValue();
			expect([...undone, ...unmoved.map(({ key }) => key)]).toEqual([
				`wl1:item:${N}`,
			]);
			expect(await readPending()).toEqual({});
		});
		expect(org.items.get(N)!.k).not.toBeNull();
	});

	it('is told once if the sync has failed after the refusal', async () => {
		const wrap = org.wrap.bind(org);
		org.wrap = (...args) => {
			const found = wrap(...args);
			return { ...found, shared: { ...found.shared, right: 'manage' } };
		};
		org.touch();
		await onPage(ben, async (page) => {
			await runSync();
			await page.store.load();
			await page.store.moveItem(N, {
				vaultId: ownOf(page),
				parentId: null,
			});
			// Another entry is saved meanwhile, and the request with it gets lost
			const { fetch } = globalThis;
			let isLost = false;
			vi.stubGlobal(
				'fetch',
				async (...args: Parameters<typeof fetch>) => {
					if (isLost) throw new TypeError('lost');
					const answer = await fetch(...args);
					if ((await answer.clone().text()).includes('A-NATR')) {
						isLost = true;
						await page.store.save({
							...bookmark(A),
							vaultId: ownOf(page),
						});
					}
					return answer;
				}
			);
			await expect(runSync()).rejects.toThrow();
			vi.stubGlobal('fetch', fetch);
			await runSync();
			const { undone = [], unmoved = [] } = await statusItem.getValue();
			expect(undone).toEqual([]);
			expect(unmoved).toHaveLength(1);
		});
	});

	it('is followed by a form which another window has overtaken', async () => {
		await onPage(ann, async (page) => {
			const { store } = page;
			const own = ownOf(page);
			const entry = store.items.value.find(
				(i) => i.id === N
			) as ReadableItem;
			await store.moveItem(N, { vaultId: own, parentId: null });
			await runSync();
			const typed = { ...entry, title: 'Typed' } as ReadableItem;
			const saved = await store.save(typed, [], [], entry);
			expect(saved).toMatchObject({
				id: await movedId(N, own),
				vaultId: own,
			});
			await runSync();
			await store.load();
			expect(titles(page, own)).toEqual(['Typed']);
			expect(titles(page, id)).toEqual([]);
		});
	});

	// Ann, who works with the server, puts one of the same kind into the team under `as`
	async function plant(as: string) {
		const record = await ann.on(async () => {
			const vaults = await openVaults(
				await readRecords(serverArea),
				ann.opened
			);
			const content = {
				...{ type: 'note' as const, title: 'Private', content: '' },
				...{ parentId: null, createdAt: 1 },
			};
			return sealItem(id, vaults.get(id)!.key, as, content);
		});
		org.items.set(as, { ...org.items.get(N)!, ...record, id: as, seq: 99 });
		org.touch();
	}
	it.each([
		['the id of a copy', (entry: string) => movedId(entry, id)],
		['its own id', (entry: string) => Promise.resolve(entry)],
	])(
		'is none of a private entry whose place somebody took under %s',
		async (_, idFor) => {
			let as = '';
			const entry = await onPage(ben, async (page) => {
				const { store } = page;
				const own = ownOf(page);
				as = await idFor(A);
				const saved = await store.save({
					...{ id: A, type: 'note', title: 'Private' },
					...{ content: '', createdAt: 1 },
					...{ vaultId: own, parentId: null },
				});
				await runSync();
				// The server says that it is deleted
				await store.moveToTrash(A);
				await store.emptyTrash([A]);
				await runSync();
				// Not named again together with the one of Ann
				await runSync();
				return saved;
			});
			await plant(as);
			await onPage(ben, async (page) => {
				const { store } = page;
				const own = ownOf(page);
				const { usePlace } = await import('./usePlace');
				const form = usePlace();
				form.begin(A, entry);
				await runSync();
				await store.load();
				expect(titles(page, id)).toEqual(['In Team', 'Private']);

				const typed = () =>
					({
						...entry,
						...form.chosen(),
						content: 'my secret',
					}) as ReadableItem;
				const known = () => ({ ...entry, ...form.start.value });
				const before = JSON.stringify(await serverArea.get(null));
				const error: unknown = await store
					.save(typed(), [], [], known())
					.catch((e: unknown) => e);
				expect(error).toMatchObject({ code: 'movedShared' });
				expect(JSON.stringify(await serverArea.get(null))).toBe(before);
				expect(await readPending()).toEqual({});

				// Where the user wants it, as a new one
				expect(await form.refused(error)).toBe(error);
				expect(form.chosen().vaultId).toBe(own);
				const saved = await store.save(typed(), [], [], known());
				expect(saved).toMatchObject({
					vaultId: own,
					content: 'my secret',
				});
				form.place.value = { vaultId: id, parentId: null };
				const shared = await store.save(typed(), [], [], known());
				expect(shared.id).not.toBe(as);
				expect(shared.vaultId).toBe(id);
				await store.load();
				expect(titles(page, id)).toEqual([
					...['In Team', 'Private', 'Private'],
				]);

				// Only the folder was changed: the one of the team is not touched
				const elsewhere = { ...typed(), vaultId: own, parentId: F };
				const { id: last } = await store.save(elsewhere, [], [], entry);
				expect(last).not.toBe(as);
				await runSync();
				expect(org.items.get(as)!.k).not.toBeNull();
			});
		}
	);

	it('from one team to another is not followed by a form', async () => {
		const other = await share('Other', ann, {
			'member:ann': 'manage',
			'member:ben': 'write',
		});
		await work(ann);
		await confirm(ann);
		await work(ben);
		const entryOf = ({ store }: Page) =>
			store.items.value.find((i) => i.id === N) as ReadableItem;
		const entry = await onPage(ben, (page) =>
			Promise.resolve(entryOf(page))
		);
		await onPage(ann, async ({ store }) => {
			await store.moveItem(N, { vaultId: other, parentId: null });
			await runSync();
		});
		await onPage(ben, async (page) => {
			const { store } = page;
			const { usePlace } = await import('./usePlace');
			const form = usePlace();
			form.begin(N, entry);
			await runSync();
			await store.load();
			expect(titles(page, other)).toEqual(['In Other', 'In Team']);
			const typed = { ...entry, content: 'my text' } as ReadableItem;
			const before = JSON.stringify(await serverArea.get(null));
			const error: unknown = await store
				.save(typed, [], [], entry)
				.catch((e: unknown) => e);
			expect(error).toMatchObject({ code: 'movedShared' });
			expect(JSON.stringify(await serverArea.get(null))).toBe(before);
			expect(await readPending()).toEqual({});

			await form.refused(error);
			expect(form.chosen()).toEqual({
				vaultId: ownOf(page),
				parentId: null,
			});
		});
	});

	it('is none out of a vault which does not open: the entry stays for the others', async () => {
		await onPage(ann, async (page) => {
			const { store } = page;
			const own = ownOf(page);
			const entry = store.items.value.find(
				(i) => i.id === N
			) as ReadableItem;
			const { usePlace } = await import('./usePlace');
			const form = usePlace();
			form.begin(N, entry);
			closeVault(org, id, 'ann');
			await runSync();
			const typed = { ...entry, title: 'Typed' } as ReadableItem;
			const error: unknown = await store
				.save(typed, [], [], entry)
				.catch((e: unknown) => e);
			expect(error).toMatchObject({ code: 'noVault' });
			// Not that the access is gone
			expect(await form.refused(error)).toMatchObject({ code: 'closed' });
			expect(form.chosen().vaultId).toBe(own);
			// It counts as shared all the same
			expect(store.vaults.value).toHaveLength(1);
			expect(store.sharedCount.value).toBe(1);

			const saved = await store.save(
				{ ...typed, ...form.chosen() },
				[],
				[],
				entry
			);
			expect(saved.vaultId).toBe(own);
			await runSync();
			await runSync();
			await store.load();
			expect(titles(page, own)).toEqual(['Typed']);
		});
		expect(org.items.get(N)!.k).not.toBeNull();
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
