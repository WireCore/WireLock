// What the user is told about shared vaults, and what waits there
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { bookmark, closePages, type Page } from '../test/pages';
import { idOf, type OrgServer, type Person } from '../test/orgServer';
import { onPage, setRight, share, team, work } from '../test/orgSteps';
import { keepNull } from '../test/storage';
import type { ReadableItem } from '../types/items';
import { hiddenChanges, readPending } from '../utils/serverArea';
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

const A = idOf('a');
const N = idOf('item-Team');
const add = async ({ store }: Page, item: string) =>
	store.save({ ...bookmark(item), vaultId: id });
const notices = async () => {
	const { useSync } = await import('./useSync');
	const { useSyncNotice } = await import('./useSyncNotice');
	await useSync().start();
	return { ...useSync(), ...useSyncNotice() };
};
const knownLosses = async () =>
	(await import('./useServer'))
		.knownLosses()
		.then((all) => all.get('unsent'));

it('tells how much waits in a vault without access, until it is given up', async () => {
	await onPage(ben, async (page) => {
		await add(page, A);
		// One which the server has, too
		const [there] = page.store.items.value.filter((i) => i.id === N);
		await page.store.save({ ...there, title: 'Changed' } as ReadableItem);
		setRight(org, id, 'ben');
		await runSync();
		await page.store.load();
		expect(page.store.vaults.value).toHaveLength(1);
		expect(page.store.items.value).toEqual([]);
		expect((await statusItem.getValue()).lost).toEqual([id]);
	});
	// The page was closed in between, and other syncs have told nothing of it
	await onPage(ben, async () => {
		await runSync();
		const { notice, waiting, giveUp, pendingCount } = await notices();
		await vi.waitFor(() => expect(notice.value).toBe('lostAccess'));
		expect(waiting.value).toHaveLength(2);
		expect(pendingCount.value).toBe(0);
		// Signing out would lose them
		expect(await knownLosses()).toHaveLength(2);
		await giveUp();
		await vi.waitFor(() => expect(notice.value).toBeUndefined());
		expect(await readPending()).toEqual({});
		expect(await knownLosses()).toBeUndefined();
		const all = await browser.storage.local.get(null);
		for (const item of [A, N])
			expect(JSON.stringify(all)).not.toContain(item);
	});
});

it('sends what waits once the access is back', async () => {
	const grant = org.vaults.get(id)!.grants.get('member:ben')!;
	await onPage(ben, async (page) => {
		await add(page, A);
		setRight(org, id, 'ben');
		await runSync();
		expect(await hiddenChanges()).toEqual([`wl1:item:${A}`]);
		const { seen, notice } = await notices();
		await vi.waitFor(() => expect(notice.value).toBe('lostAccess'));
		await seen();
		await vi.waitFor(() => expect(notice.value).toBeUndefined());
	});
	org.vaults.get(id)!.grants.set('member:ben', grant);
	org.touch();
	await work(ben);
	expect(org.items.has(A)).toBe(true);
	await onPage(ben, async ({ store }) => {
		expect(store.items.value.map((i) => i.id).sort()).toEqual(
			[A, N].sort()
		);
		expect((await statusItem.getValue()).lost).toEqual([]);
	});
});

it('keeps changes when the right is lowered, or takes what the server has', async () => {
	await onPage(ben, async (page) => {
		const entry = page.store.items.value[0] as ReadableItem;
		await page.store.save({ ...entry, title: 'Mine' } as ReadableItem);
		await add(page, A);
		setRight(org, id, 'ben', 'read');
		await runSync();
		const { notice, waiting, giveUp } = await notices();
		await vi.waitFor(() => expect(notice.value).toBe('noRight'));
		expect(waiting.value).toHaveLength(2);
		await page.store.load();
		expect(page.store.items.value).toHaveLength(2);
		await giveUp();
		await vi.waitFor(() => expect(notice.value).toBeUndefined());
		await page.store.load();
		expect(page.store.items.value).toMatchObject([{ title: 'In Team' }]);
		expect(await readPending()).toEqual({});
	});
});

it('tells once that a move has left the entry, also after the page was closed', async () => {
	await onPage(ann, async ({ store }) => {
		const own = store.vaults.value.find((v) => !v.shared)!.id;
		await store.moveItem(N, { vaultId: own, parentId: null });
		const entry = store.items.value.find((i) => i.id === N);
		await store.save({ ...entry, title: 'Newer' } as ReadableItem);
		await runSync();
	});
	await onPage(ann, async () => {
		await runSync();
		const { notice, unmoved, seen } = await notices();
		await vi.waitFor(() => expect(notice.value).toBe('unmoved'));
		expect(unmoved.value).toMatchObject([{ reason: 'changed' }]);
		await seen();
		await vi.waitFor(() => expect(notice.value).toBeUndefined());
		await runSync();
		expect((await statusItem.getValue()).unmoved).toEqual([]);
	});
});

it('tells that something deleted for good is back', async () => {
	await share('Other', ann, { 'member:ann': 'manage' });
	setRight(org, id, 'ben', 'manage');
	await work(ben);
	await onPage(ben, async ({ store }) => {
		await store.moveToTrash(N);
		await store.emptyTrash([N]);
		setRight(org, id, 'ben', 'write');
		await runSync();
		await runSync();
		const { notice } = await notices();
		await vi.waitFor(() => expect(notice.value).toBe('undone'));
		expect((await statusItem.getValue()).undone).toEqual([`wl1:item:${N}`]);
	});
	expect(org.items.get(N)!.k).not.toBeNull();
});
