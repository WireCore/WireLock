// What two people have changed in a shared vault at the same time
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { bookmark, closePages, folder, type Page } from '../test/pages';
import { idOf, type OrgServer, type Person } from '../test/orgServer';
import { onPage, setRight, team, work } from '../test/orgSteps';
import { keepNull } from '../test/storage';
import type { ReadableItem } from '../types/items';
import { fieldsOf } from '../composables/useConflicts';
import { closeMerge, finishSync, openMerge } from './afterSync';
import { createReplicaStore } from './serverArea';
import { runSync, updateStatus } from './syncRunner';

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
const KEY = `wl1:item:${A}`;
const edit = async ({ store }: Page, change: object, item = A) => {
	const entry = store.items.value.find((i) => i.id === item);
	await store.save({ ...entry, ...change } as ReadableItem);
};
const find = async ({ store }: Page) => {
	await store.load();
	return store.items.value.find((i) => i.id === A);
};

// Ben has made the entry; both change it, Ann first
async function both(hers: object, his: object, then: () => void = () => {}) {
	await onPage(ben, async ({ store }) => {
		await store.save({ ...bookmark(A), vaultId: id });
		await runSync();
	});
	await work(ann);
	await onPage(ann, async (page) => {
		await edit(page, hers);
		await runSync();
	});
	await onPage(ben, async (page) => {
		await edit(page, his);
		then();
		await runSync();
		await finishSync(ben.opened);
	});
}

it('is merged without a question, sealed for the vault', async () => {
	await both({ title: 'Hers' }, { note: 'His' });
	await onPage(ben, async (page) => {
		await runSync();
		await vi.waitFor(async () =>
			expect(await find(page)).toMatchObject({
				...{ title: 'Hers', note: 'His' },
			})
		);
	});
	await work(ann);
	await onPage(ann, async (page) =>
		expect(await find(page)).toMatchObject({ title: 'Hers', note: 'His' })
	);
	expect(org.items.get(A)!.kv).toBe(1);
});

it('is chosen by the user if both changed the same', async () => {
	await both({ title: 'Hers' }, { title: 'His' });
	await onPage(ben, async (page) => {
		const store = createReplicaStore();
		const merge = await openMerge(await store.read(), KEY, ben.opened);
		expect(merge).toMatchObject({
			conflicts: ['title'],
			mine: { content: { title: 'His' } },
			theirs: { content: { title: 'Hers' } },
		});
		expect(await closeMerge(store, merge!, 'both', ben.opened)).toBe(true);
		await runSync();
		await page.store.load();
		expect(page.store.items.value).toHaveLength(3);
	});
	for (const { kv } of org.items.values()) expect(kv).toBe(1);
});

it('waits for the user if the right is gone, who can take only hers', async () => {
	await both({ title: 'Hers' }, { note: 'His' }, () =>
		setRight(org, id, 'ben', 'read')
	);
	await onPage(ben, async (page) => {
		expect(
			await browser.storage.local.get(`srv:conflict:${A}`)
		).not.toEqual({});
		const store = createReplicaStore();
		const merge = (await openMerge(await store.read(), KEY, ben.opened))!;
		await expect(
			closeMerge(store, merge, 'mine', ben.opened)
		).rejects.toMatchObject({ code: 'right' });
		expect(await closeMerge(store, merge, 'theirs', ben.opened)).toBe(true);
		expect(await find(page)).toMatchObject({ title: 'Hers' });
		expect((await store.read()).marks.size).toBe(0);
	});
});

it('gets another id if somebody else has it, sealed for the vault', async () => {
	await onPage(ben, async ({ store }) => {
		const F = idOf('f');
		await store.save({ ...folder(F), vaultId: id });
		const entry = { ...bookmark(A), vaultId: id, parentId: F };
		await store.save(entry);
		// What the server says if the id is one of a private vault
		await updateStatus((now) => ({ ...now, refused: { [KEY]: 'EX' } }));
		await finishSync(ben.opened);
		await runSync();
		await store.load();
		const inside = store.items.value.filter(
			(i) => i.type !== 'unreadable' && i.parentId === F
		);
		expect(inside).toMatchObject([{ url: 'https://example.com' }]);
		expect(inside[0].id).not.toBe(A);
		expect(org.items.get(inside[0].id)).toMatchObject({ kv: 1 });
	});
});

it('is shown as a whole if the right is gone, and hers clears everything', async () => {
	await both({ title: 'Hers' }, { note: 'His' }, () =>
		setRight(org, id, 'ben', 'read')
	);
	await onPage(ben, async (page) => {
		const { useConflicts } = await import('../composables/useConflicts');
		const view = useConflicts();
		await view.refresh();
		const [merge] = view.merges.value!;
		expect(merge).toMatchObject({
			denied: true,
			mine: { content: { note: 'His' } },
			theirs: { content: { title: 'Hers' } },
		});
		expect(fieldsOf(merge).map(({ name }) => name)).toEqual(['whole']);
		expect(view.canKeepBoth(merge)).toBe(false);
		expect(await view.settle(merge, { whole: 'theirs' })).toBe(true);
		expect(view.merges.value).toHaveLength(1);
		await view.refresh();
		expect(view.merges.value).toEqual([]);
		expect(await find(page)).toMatchObject({ title: 'Hers' });
		expect(await browser.storage.local.get(`srv:conflict:${A}`)).toEqual(
			{}
		);
		// Nothing is in the way of moving away any more
		const { knownLosses } = await import('../composables/useServer');
		expect([...(await knownLosses())]).toEqual([]);
	});
});

it('goes on without a question once the right is back', async () => {
	await both({ title: 'Hers' }, { note: 'His' }, () =>
		setRight(org, id, 'ben', 'read')
	);
	setRight(org, id, 'ben', 'write');
	await onPage(ben, async (page) => {
		await runSync();
		await finishSync(ben.opened);
		await runSync();
		expect(await find(page)).toMatchObject({ title: 'Hers', note: 'His' });
	});
});
