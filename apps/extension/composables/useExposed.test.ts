// What to look at after somebody has lost the access to a vault
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { ItemContent } from '@wirelock/core';
import { closePages, type Page } from '../test/pages';
import { Person, idOf, type OrgServer } from '../test/orgServer';
import {
	addTeam,
	onPage,
	plant,
	setRight,
	share as plantVault,
	team,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';

let org: OrgServer;
let ann: Person;
let ben: Person;
let id: string;
const T = 1_000;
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

const note = (title: string): ItemContent => ({
	...{ type: 'note', title, content: '', parentId: null, createdAt: 1 },
});
async function put(title: string, editedAt?: number, more: object = {}) {
	const as = idOf(title);
	(await plant(ann, id, as, note(title)))();
	Object.assign(org.items.get(as)!, { editedAt, ...more });
	return as;
}
const vaultOf = (which = id) => org.vaults.get(which)!;
function expose(at: number | undefined, which = id) {
	vaultOf(which).exposedAt = at;
	org.touch();
}
const view = async () => {
	const { useSync } = await import('./useSync');
	const { useOrg } = await import('./useOrg');
	const { useExposed } = await import('./useExposed');
	await useSync().start();
	await useOrg().start();
	const own = useExposed();
	await own.start();
	return own;
};
type View = Awaited<ReturnType<typeof view>>;
const refresh = async ({ store }: Page) => {
	const { useSync } = await import('./useSync');
	await useSync().refresh();
	await store.load();
};
const listed = ({ vaults }: View, which = id) =>
	vaults.value
		.find((vault) => vault.id === which)
		?.entries.map(({ item, state }) => [
			item.type === 'note' ? item.title : item.type,
			state,
		])
		.sort();

describe('the entries after an exit', () => {
	it('are those which have the same content since, also in the trash', async () => {
		await put('Old', T);
		await put('Same time', T + 5);
		await put('New', T + 6);
		await put('No time');
		await put('Trashed', T, { t: Date.now() });
		await put('Gone', T, { k: null, d: null });
		const folder = idOf('Folder');
		(
			await plant(ann, id, folder, {
				...{ type: 'folder', name: 'F', parentId: null, createdAt: 1 },
			})
		)();
		await put('Closed', T);
		org.items.get(idOf('Closed'))!.k = org.items.get(idOf('Old'))!.k;
		expose(T + 5);
		await work(ann);
		await onPage(ann, async () => {
			const own = await view();
			expect(listed(own)).toEqual([
				...[
					['In Team', 'open'],
					['No time', 'open'],
				],
				...[
					['Old', 'open'],
					['Same time', 'open'],
					['Trashed', 'open'],
				],
			]);
			const [vault] = own.vaults.value;
			expect(vault).toMatchObject({ name: 'Team', at: T + 5, closed: 1 });
			expect(vault.open).toBe(6);
			expect(
				vault.entries.filter(({ isTrashed }) => isTrashed)
			).toHaveLength(1);
		});
	});

	it('show only to who manages the vault, and only while it counts', async () => {
		await work(ben);
		await onPage(ben, async () => {
			expect((await view()).vaults.value).toEqual([]);
		});
		expose(T);
		await work(ben);
		await onPage(ben, async () => {
			expect((await view()).vaults.value).toEqual([]);
		});
		setRight(org, id, 'ben', 'manage');
		await work(ben);
		await onPage(ben, async (page) => {
			const own = await view();
			expect(own.vaults.value).toHaveLength(1);
			expose(undefined);
			await refresh(page);
			expect(own.vaults.value).toEqual([]);
			await page.auth.lock();
			expect(own.vaults.value).toEqual([]);
			await page.auth.unlock('correct horse');
		});
	});

	it('come with a real exit, over a team as well', async () => {
		await addTeam('T', ann, [ben]);
		await work(ann);
		const other = await plantVault('Of T', ann, {
			...{ 'member:ann': 'manage', 'team:T': 'read' },
		});
		await work(ann);
		await onPage(ann, async (page) => {
			const own = await view();
			const { useOrg } = await import('./useOrg');
			const removed = [org.memberId('ben')];
			const { error } = await useOrg().saveTeam(
				org.id,
				'T'
			)({
				...{ isIn: true, added: [], removed },
			});
			expect(error).toBeUndefined();
			await page.store.load();
			expect(own.vaults.value.map((vault) => vault.id)).toEqual([other]);
			expect(listed(own, other)).toEqual([['In Of T', 'open']]);
		});
	});

	it('count as done while a change here was not sent, and are gone afterwards', async () => {
		await put('Old', T);
		expose(T + 5);
		await work(ann);
		await onPage(ann, async (page) => {
			const own = await view();
			const { intercept } = ann.server;
			ann.server.intercept = () => new Response(null, { status: 503 });
			const item = page.store.items.value.find(
				(one) => one.id === idOf('Old')
			)!;
			await page.store.save({ ...item, title: 'Newer' } as never);
			// And one which is new altogether
			await page.store.save({
				...item,
				...{ id: idOf('Brand new'), title: 'Brand new' },
			} as never);
			await page.store.load();
			expect(listed(own)).toEqual([
				['In Team', 'open'],
				['Newer', 'here'],
			]);
			ann.server.intercept = intercept;
			// Its clock
			ann.server.data.seconds = 10;
			await refresh(page);
			expect(listed(own)).toEqual([['In Team', 'open']]);
		});
	});

	it('cannot be made to break anything by strange times', async () => {
		await put('Zero', 0);
		expose(Number.MAX_SAFE_INTEGER);
		await work(ann);
		await onPage(ann, async (page) => {
			const own = await view();
			expect(own.vaults.value[0]).toMatchObject({ at: undefined });
			expect(listed(own)).toHaveLength(2);
			// Before everything: the vault still shows, with what has no time
			expose(0);
			await refresh(page);
			expect(listed(own)).toEqual([['Zero', 'open']]);
			// One which is no time at all is not taken
			expose(-1);
			await refresh(page).catch(() => {});
			expect(own.vaults.value).toHaveLength(1);
		});
	});
});

describe('"done"', () => {
	const isTicked = ({ vaults }: View) =>
		vaults.value[0]?.entries
			.filter(({ state }) => state === 'done')
			.map(({ item }) => item.id);

	it('stays on the device, sealed, and only for this exit', async () => {
		const old = await put('Old', T);
		expose(T + 5);
		await work(ann);
		await onPage(ann, async (page) => {
			const own = await view();
			await own.tick(id, old, true);
			await vi.waitFor(() => expect(isTicked(own)).toEqual([old]));
			expect(own.vaults.value[0].open).toBe(1);
			const { 'srv:ticked': sealed } =
				await browser.storage.local.get('srv:ticked');
			expect(sealed).toMatch(/^wl1\.x25519a/);
			expect(sealed).not.toContain(old);
			expect(page.store.items.value).not.toHaveLength(0);
		});
		await onPage(ann, async (page) => {
			const own = await view();
			await vi.waitFor(() => expect(isTicked(own)).toEqual([old]));
			await own.tick(id, old, false);
			await vi.waitFor(() => expect(isTicked(own)).toEqual([]));
			await own.tick(id, old, true);
			expose(T + 6);
			await refresh(page);
			expect(isTicked(own)).toEqual([]);
			// Dropped with the exit it belongs to
			await own.start();
			expose(T + 5);
			await refresh(page);
			expect(isTicked(own)).toEqual([]);
		});
		expect(
			ann.server.calls.some(({ path }) => path.includes('exposure'))
		).toBe(false);
	});

	it('is shown for nobody after the page was locked', async () => {
		const old = await put('Old', T);
		expose(T + 5);
		await work(ann);
		await onPage(ann, async (page) => {
			const own = await view();
			await own.tick(id, old, true);
			await page.auth.lock();
			await expect(own.tick(id, old, true)).rejects.toMatchObject({
				code: 'locked',
			});
			await page.auth.unlock('correct horse');
		});
	});

	it('for all is done although the answer was lost', async () => {
		await put('Old', T);
		expose(T + 5);
		await work(ann);
		await onPage(ann, async () => {
			const own = await view();
			const [{ clear }] = own.vaults.value;
			const { intercept } = ann.server;
			ann.server.intercept = (call) => {
				const answer = intercept(call);
				return call.path.endsWith('/exposure')
					? new Response(null, { status: 503 })
					: answer;
			};
			await expect(clear()).rejects.toThrow('unreachable');
			ann.server.intercept = intercept;
			expect(vaultOf().exposedAt).toBeUndefined();
			await clear();
			// Somebody has gone since: that one is still to look at
			const { useSync } = await import('./useSync');
			expose(T + 9);
			await useSync().refresh();
			await expect(clear()).rejects.toMatchObject({ code: 'S-CF' });
		});
	});

	it('for all needs the exit which was shown', async () => {
		await put('Old', T);
		expose(T + 5);
		await work(ann);
		await onPage(ann, async (page) => {
			const own = await view();
			const [{ clear }] = own.vaults.value;
			// Somebody else has gone meanwhile
			expose(T + 9);
			await expect(clear()).rejects.toMatchObject({ code: 'S-CF' });
			expect(vaultOf().exposedAt).toBe(T + 9);
			await page.store.load();
			expect(own.vaults.value[0].at).toBe(T + 9);
			await own.vaults.value[0].clear();
			expect(vaultOf().exposedAt).toBeUndefined();
			await page.store.load();
			expect(own.vaults.value).toEqual([]);
			const sent = ann.server.calls.filter(
				({ method, path }) =>
					method === 'DELETE' && path.endsWith('/exposure')
			);
			expect(sent.map(({ body }) => body)).toEqual([
				{ exposedAt: T + 5 },
				{ exposedAt: T + 9 },
			]);
		});
	});
});
