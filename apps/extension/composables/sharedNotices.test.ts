// What the user is told about shared vaults, and what waits there
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { bookmark, closePages, type Page } from '../test/pages';
import { idOf, type OrgServer, type Person } from '../test/orgServer';
import { onPage, setRight, share, team, work } from '../test/orgSteps';
import { keepNull } from '../test/storage';
import type { ReadableItem } from '../types/items';
import { hiddenChanges, readPending } from '../utils/serverArea';
import { runSync, statusItem, updateStatus } from '../utils/syncRunner';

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

it.each(['never arrived', 'arrived'])(
	'gives up a change whose answer was lost, if it %s',
	async (how) => {
		await onPage(ben, async (page) => {
			const entry = page.store.items.value[0] as ReadableItem;
			await page.store.save({ ...entry, title: 'Mine' } as ReadableItem);
			const { server } = ben;
			const { intercept } = server;
			const isLost = ({ path }: { path: string }) =>
				path.endsWith('/changes');
			if (how === 'arrived')
				server.after = (call) => {
					if (isLost(call)) throw new TypeError('lost');
				};
			else
				server.intercept = (call) => {
					if (isLost(call)) throw new TypeError('lost');
					return intercept(call);
				};
			await expect(runSync()).rejects.toThrow();
			server.after = () => {};
			server.intercept = intercept;
			const { sent } = Object.values(await readPending())[0];
			expect(sent).toBeDefined();
			setRight(org, id, 'ben', 'read');
			if (how === 'arrived') {
				// Before the next sync can tell that it did
				const { discardChanges } = await import('../utils/serverArea');
				const key = `srv:wl1:vault:${id}`;
				const { [key]: vault } = await browser.storage.local.get(key);
				await browser.storage.local.set({
					[key]: { ...(vault as object), right: 'read' },
				});
				await discardChanges([`wl1:item:${N}`]);
			} else {
				await runSync();
				const { notice, giveUp } = await notices();
				await vi.waitFor(() => expect(notice.value).toBe('noRight'));
				await giveUp();
				await vi.waitFor(() => expect(notice.value).toBeUndefined());
			}
			expect(await readPending()).toEqual({});
			await runSync();
			await page.store.load();
			const title = how === 'arrived' ? 'Mine' : 'In Team';
			expect(page.store.items.value).toMatchObject([{ title }]);
			expect(await knownLosses()).toBeUndefined();
		});
	}
);

it('is not up to date while hidden changes wait, and tells of new ones', async () => {
	await share('Other', ann, {
		'member:ann': 'manage',
		'member:ben': 'write',
	});
	await work(ben);
	await onPage(ben, async (page) => {
		const other = page.store.vaults.value.find((v) => v.name === 'Other')!;
		await add(page, A);
		await page.store.save({ ...bookmark(idOf('o')), vaultId: other.id });
		setRight(org, id, 'ben');
		await runSync();
		const { notice, seen, isInSync, waiting } = await notices();
		await vi.waitFor(() => expect(notice.value).toBe('lostAccess'));
		await seen();
		await vi.waitFor(() => expect(notice.value).toBeUndefined());
		expect(isInSync.value).toBe(false);
		// Another one, put off apart from it
		const there = page.store.items.value.find(
			(i) => i.vaultId === other.id && i.type === 'note'
		);
		await page.store.save({ ...there, title: 'Late' } as ReadableItem);
		setRight(org, other.id, 'ben', 'read');
		await runSync();
		await vi.waitFor(() => expect(notice.value).toBe('noRight'));
		expect(waiting.value).toHaveLength(1);
		await seen();
		await vi.waitFor(() => expect(notice.value).toBeUndefined());
		// And that one lost too: more than what was put off
		setRight(org, other.id, 'ben');
		await runSync();
		await vi.waitFor(() => expect(waiting.value).toHaveLength(2));
		expect(notice.value).toBe('lostAccess');
	});
});

it('gives no single reason for moves which stayed for several', async () => {
	await onPage(ann, async () => {
		const { unmovedText } = await notices();
		const tell = (...reasons: ('changed' | 'lost' | 'A-NATR')[]) =>
			updateStatus((now) => ({
				...now,
				unmoved: reasons.map((reason, i) => ({ key: `${i}`, reason })),
			}));
		for (const [reasons, text] of [
			[['changed'], 'sync.unmovedText'],
			[['A-NATR'], 'sync.unmovedRight'],
			[['lost'], 'sync.unmovedLost'],
			[['lost', 'changed'], 'sync.unmovedMixed'],
		] as const) {
			await tell(...reasons);
			await vi.waitFor(() => expect(unmovedText.value).toBe(text));
		}
	});
});

it('keeps nothing of a shared vault in this browser before the user knows', async () => {
	await share('Other', ann, {
		'member:ann': 'manage',
		'member:ben': 'write',
	});
	await work(ben);
	await onPage(ben, async (page) => {
		const { store, move } = page;
		const other = store.vaults.value.find((v) => v.name === 'Other')!;
		const own = store.vaults.value.find((v) => !v.shared)!;
		await add(page, A);
		await store.save({ ...bookmark(idOf('o')), vaultId: other.id });
		await store.save({ ...bookmark(idOf('p')), vaultId: own.id });
		// One of them is hidden, and what is private counts as nothing lost
		setRight(org, id, 'ben');
		ben.server.data.maxItems = 0;
		org.vaults.get(other.id)!.grants.get('member:ben')!.right = 'read';
		await runSync();
		await updateStatus((now) => ({ ...now, stopped: true }));
		const { LossError } = await import('./useServer');
		const before = await browser.storage.local.get(null);
		const error: unknown = await move.keepHere().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(LossError);
		const { losses } = error as InstanceType<typeof LossError>;
		expect([...losses.keys()]).toEqual(['unsent']);
		expect([...losses.get('unsent')!].sort()).toEqual(
			[A, idOf('o')].map((i) => `wl1:item:${i}`)
		);
		expect(await browser.storage.local.get(null)).toEqual(before);
		// Less than what is lost is not enough
		const one = new Map([['unsent', losses.get('unsent')!.slice(1)]]);
		await expect(
			move.keepHere(undefined, one as typeof losses)
		).rejects.toBeInstanceOf(LossError);
		await move.keepHere(undefined, losses);
		await store.load();
		expect(store.items.value.map((i) => i.id)).toEqual([idOf('p')]);
	});
});

it('tells of an undone deletion although the sync fails afterwards', async () => {
	setRight(org, id, 'ben', 'manage');
	await work(ben);
	await onPage(ben, async (page) => {
		const { store } = page;
		const own = store.vaults.value.find((v) => !v.shared)!;
		await store.moveToTrash(N);
		await store.emptyTrash([N]);
		await store.save({ ...bookmark(A), vaultId: own.id });
		setRight(org, id, 'ben', 'write');
		ben.server.after = ({ path }) => {
			if (path.endsWith('/changes')) throw new TypeError('lost');
		};
		await expect(runSync()).rejects.toThrow();
		ben.server.after = () => {};
		await runSync();
		expect((await statusItem.getValue()).undone).toEqual([`wl1:item:${N}`]);
	});
});

it('tells of a changed key before a conflict, and until the user has seen it', async () => {
	const { orgReportItem } = await import('../utils/orgKeys');
	const key = { keyId: 1, publicKey: 'k' };
	const about = (reason: 'changed' | 'confirm', publicKey = 'k') => ({
		...{ org: org.id, member: org.memberId('ben'), reason },
		key: { ...key, publicKey },
	});
	const set = async (...warnings: ReturnType<typeof about>[]) =>
		orgReportItem.setValue({
			...(await orgReportItem.getValue())!,
			warnings,
		});
	await onPage(ann, async () => {
		const { notice, toCheck, seen } = await notices();
		expect(notice.value).toBeUndefined();
		await set(about('confirm'));
		await vi.waitFor(() => expect(notice.value).toBe('compare'));
		await set(about('confirm'), about('changed'));
		await vi.waitFor(() => expect(notice.value).toBe('keys'));
		expect(toCheck.value.keys).toHaveLength(1);
		await seen();
		expect(notice.value).toBe('compare');
		await seen();
		expect(notice.value).toBeUndefined();
		// Another key for the same person is another warning
		await set(about('confirm'), about('changed', 'other'));
		await vi.waitFor(() => expect(notice.value).toBe('keys'));
	});
	// And the next page asks again
	await onPage(ann, async () => {
		const { notice } = await notices();
		await vi.waitFor(() => expect(notice.value).toBe('keys'));
	});
});
