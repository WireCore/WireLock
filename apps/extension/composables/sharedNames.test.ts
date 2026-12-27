// Vaults of an organisation get another name, or go: from here, for everybody
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { bookmark, closePages, type Page } from '../test/pages';
import { idOf, type OrgServer, type Person } from '../test/orgServer';
import { onPage, setRight, share, shown, team, work } from '../test/orgSteps';
import { keepNull } from '../test/storage';
import { closeMerge, finishSync, openMerge } from '../utils/afterSync';
import { syncOrgKeys } from '../utils/orgKeys';
import { createReplicaStore, readPending } from '../utils/serverArea';
import { runSync } from '../utils/syncRunner';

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

const KEY = () => `wl1:vault:${id}`;
const nameHere = async ({ store }: Page) => {
	await store.load();
	return store.vaults.value.find((v) => v.id === id)?.name;
};
const stored = () => browser.storage.local.get(null);
const markStale = () => {
	org.vaults.get(id)!.stale = true;
	org.touch();
};

describe('another name', () => {
	it('is sealed with the key of the vault, and comes to all', async () => {
		await onPage(ann, async (page) => {
			await page.store.renameVault(id, ' New ', 'Team');
			expect(await nameHere(page)).toBe('New');
			await runSync();
			expect(await readPending()).toEqual({});
		});
		await work(ben);
		expect(await shown(ben)).toEqual([['New', 'In Team']]);
	});

	it('is only for who manages the vault', async () => {
		await onPage(ben, async ({ store }) => {
			const before = await stored();
			await expect(store.renameVault(id, 'New')).rejects.toMatchObject({
				code: 'right',
			});
			expect(await stored()).toEqual(before);
		});
	});

	it('closes nothing while the vault gets another key elsewhere', async () => {
		setRight(org, id, 'ben', 'manage');
		await work(ben);
		await onPage(ben, async (page) => {
			await page.store.renameVault(id, 'New');
			expect(await nameHere(page)).toBe('New');
		});
		markStale();
		await work(ann);
		expect(org.vaults.get(id)!.version).toBe(2);
		// Before a pass seals it anew
		await ben.on(() => runSync());
		expect(await shown(ben)).toEqual([['New', 'In Team']]);
		await work(ben);
		await work(ann);
		expect(await shown(ann)).toEqual([['New', 'In Team']]);
	});

	it('is a question if somebody else gave one too, also with another key', async () => {
		setRight(org, id, 'ben', 'manage');
		await work(ben);
		for (const isRenewed of [false, true]) {
			const [hers, his] = [`Hers ${isRenewed}`, `His ${isRenewed}`];
			await onPage(ben, (page) => page.store.renameVault(id, his));
			await onPage(ann, (page) => page.store.renameVault(id, hers));
			if (isRenewed) markStale();
			await work(ann);
			await work(ben);
			await onPage(ben, async (page) => {
				await finishSync(ben.opened);
				const store = createReplicaStore();
				const merge = (await openMerge(
					...([await store.read(), KEY(), ben.opened] as const)
				))!;
				expect(merge).toMatchObject({ mine: his, theirs: hers });
				const close = closeMerge(store, merge, 'mine', ben.opened);
				expect(await close).toBe(true);
				expect(await nameHere(page)).toBe(his);
			});
			await work(ben);
			await work(ann);
			expect(await shown(ann)).toEqual([[his, 'In Team']]);
		}
		expect(org.vaults.get(id)!.version).toBe(2);
	});

	it('can only be that of the others once the right is gone', async () => {
		setRight(org, id, 'ben', 'manage');
		await work(ben);
		await onPage(ben, (page) => page.store.renameVault(id, 'His'));
		await onPage(ann, (page) => page.store.renameVault(id, 'Hers'));
		await work(ann);
		setRight(org, id, 'ben', 'write');
		await work(ben);
		await onPage(ben, async (page) => {
			const store = createReplicaStore();
			const merge = (await openMerge(
				...([await store.read(), KEY(), ben.opened] as const)
			))!;
			expect(merge).toMatchObject({ denied: true });
			await expect(
				closeMerge(store, merge, 'mine', ben.opened)
			).rejects.toMatchObject({ code: 'right' });
			await closeMerge(store, merge, 'theirs', ben.opened);
			expect(await nameHere(page)).toBe('Hers');
		});
	});
});

it('one which was a private vault until now gets no other name, nor goes', async () => {
	await onPage(ben, async ({ store }) => {
		const own = store.ownVaults.value[0].id;
		await store.createVault('Later');
		await store.deleteVault(own);
		await runSync();
		const grants = { 'member:ann': 'manage', 'member:ben': 'manage' };
		await share('Planted', ann, grants as never, undefined, own);
		org.touch();
		await runSync();
		await syncOrgKeys(ben.opened, () => true);
		await store.load();
		const planted = store.vaults.value.find((v) => v.id === own);
		expect(planted).toMatchObject({ name: 'Planted', right: 'read' });
		for (const change of [
			() => store.renameVault(own, 'New'),
			() => store.deleteVault(own),
		])
			await expect(change()).rejects.toMatchObject({ code: 'right' });
	});
});

describe('deleting', () => {
	const A = idOf('a');

	it('takes the vault from all, and is only for who manages it', async () => {
		await onPage(ben, async ({ store }) => {
			const before = await stored();
			await expect(store.deleteVault(id)).rejects.toMatchObject({
				code: 'right',
			});
			expect(Object.keys(await stored())).toEqual(Object.keys(before));
		});
		await onPage(ann, async (page) => {
			await page.store.deleteVault(id);
			expect(await nameHere(page)).toBeUndefined();
			await runSync();
		});
		await work(ben);
		expect(await shown(ben)).toEqual([]);
	});

	const ENTRY = `wl1:item:${A}`;
	const isHere = async () =>
		!!Reflect.get(await stored(), `srv:${ENTRY}`) &&
		!!Reflect.get(await stored(), `srv:${KEY()}`);
	// An entry which is too large for the server
	const addUnsent = async ({ store }: Page) => {
		await store.save({ ...bookmark(A), vaultId: id });
		const key = `srv:${ENTRY}`;
		const record = Reflect.get(await stored(), key) as object;
		await browser.storage.local.set({
			[key]: { ...record, d: 'x'.repeat(2_000_000) },
		});
	};

	it('keeps all of it if somebody has changed an entry meanwhile', async () => {
		await onPage(ann, async (page) => {
			await addUnsent(page);
			await expect(page.store.deleteVault(id)).rejects.toThrow();
			const other = idOf('item-Team');
			const item = org.items.get(other)!;
			const revision = item.revision + 1;
			org.items.set(other, { ...item, revision, t: 5, seq: 50 });
			org.vaults.get(id)!.seq = 60;
			org.touch();
			await expect(
				page.store.deleteVault(id, [ENTRY])
			).rejects.toMatchObject({ code: 'changed' });
			expect(await isHere()).toBe(true);
		});
	});

	it('keeps all of it while a conflict is open there', async () => {
		await onPage(ann, async (page) => {
			await addUnsent(page);
			await runSync();
			const other = `wl1:item:${idOf('item-Team')}`;
			const record = Reflect.get(
				await stored(),
				`srv:${other}`
			) as object;
			const theirs = { record: { ...record, d: 'theirs' }, revision: 1 };
			await browser.storage.local.set({
				[`srv:${other}`]: { ...record, d: 'mine' },
				[`srv:mark:${other}`]: { revision: 1, base: record, theirs },
			});
			await expect(
				page.store.deleteVault(id, [ENTRY, other])
			).rejects.toMatchObject({ code: 'unmerged' });
			expect(await isHere()).toBe(true);
		});
	});

	it.each([
		['refuses it', 'changed', 'S-CF'],
		['does not answer', 'unreachable', undefined],
	])('keeps all of it if the server %s', async (_, message, refusal) => {
		await onPage(ann, async (page) => {
			await addUnsent(page);
			const { intercept } = ann.server;
			ann.server.intercept = (call) => {
				if (!JSON.stringify(call.body ?? '').includes('deleteVault'))
					return intercept(call);
				if (!refusal) throw new TypeError('Failed to fetch');
				const answer = { id, ok: false, code: refusal };
				return new Response(JSON.stringify({ results: [answer] }));
			};
			await expect(page.store.deleteVault(id, [ENTRY])).rejects.toThrow(
				message
			);
			await runSync().catch(() => {});
			expect(await isHere()).toBe(true);
		});
	});

	it('asks about what the server lacks, and gives up only that', async () => {
		await onPage(ann, async (page) => {
			const { store } = page;
			await addUnsent(page);
			const { LossError } = await import('./useServer');
			const asked = await store.deleteVault(id).then(
				() => undefined,
				(error: unknown) => error
			);
			expect(asked).toBeInstanceOf(LossError);
			const { losses } = asked as InstanceType<typeof LossError>;
			expect([...losses]).toEqual([['unsent', [ENTRY]]]);
			expect(await nameHere(page)).toBe('Team');
			await store.deleteVault(id, [ENTRY]);
			await runSync();
			expect(await readPending()).toEqual({});
			expect(await nameHere(page)).toBeUndefined();
		});
		await work(ben);
		expect(await shown(ben)).toEqual([]);
	});
});
