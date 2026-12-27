import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	createSharedVault,
	openMembershipKey,
	sealItem,
	wrapVaultKey,
} from '@wirelock/core';
import {
	PASSWORD,
	bookmark,
	closePages,
	openPage,
	state,
	vaultData,
	type Page,
} from '../test/pages';
import { OrgServer, Person, idOf } from '../test/orgServer';
import { keepNull } from '../test/storage';
import { placeIn } from '../utils/items';
import { defaultPlace } from '../utils/quickSave';

const OWN = idOf('own');
let org: OrgServer;
let ann: Person;
let id: string;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	org = new OrgServer();
	ann = await Person.create('ann', org, PASSWORD);
	org.join('ann', 'owner');
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

// With an entry, a tag and something in the trash
async function share() {
	const { key } = org.members.get('ann')!;
	const me = await openMembershipKey(
		...(['user-ann', org.id, key!, ann.opened.userKey] as const)
	);
	const vault = await createSharedVault('A shared one');
	({ id } = vault);
	const wrap = await wrapVaultKey(id, 1, vault.raw, me, me.publicKey);
	const grant = { right: 'manage' as const, from: me.publicKey, wrap };
	org.vaults.set(id, {
		...{ id, org: org.id, name: vault.name, revision: 1, seq: 1 },
		...{ epoch: idOf('epoch'), version: 1, stale: false },
		grants: new Map([['member:ann', grant]]),
	});
	const add = async (name: string, content: object, t: number | null) =>
		org.items.set(idOf(name), {
			...(await sealItem(id, vault.key, idOf(name), content as never)),
			...{ id: idOf(name), t, revision: 1, kv: 1, editedAt: 1, seq: 1 },
		} as never);
	await add('shared', { ...bookmark(), id: undefined }, null);
	await add('gone', { ...bookmark(), id: undefined }, 5);
	await add(
		'tag',
		{ type: 'tag', name: 'x', color: 'red', parentId: null, createdAt: 1 },
		null
	);
}

// The page of Ann, open and with the vault in it
async function open(): Promise<Page> {
	await ann.begin();
	const { runSync } = await import('../utils/syncRunner');
	await runSync();
	const page = await openPage();
	expect(await page.auth.unlock(PASSWORD)).toBe(true);
	await state(page, 'open');
	await startSync();
	await vi.waitFor(() => expect(org.orgKey).not.toBeNull());
	await share();
	await runAgain();
	await vi.waitFor(() =>
		expect(page.store.vaults.value.map(({ name }) => name)).toEqual([
			...['Of ann', 'A shared one'],
		])
	);
	return page;
}
const startSync = async () => {
	const { useSync } = await import('./useSync');
	await useSync().start();
};
const runAgain = async () => {
	const { useSync } = await import('./useSync');
	await useSync().syncNow();
};
const shared = (page: Page) =>
	page.store.items.value.find((i) => i.vaultId === id)!;
const sent = () =>
	ann.server.calls.filter(({ path }) => path === '/api/v1/changes');

describe('a shared vault', () => {
	it('comes to an open page by itself, and goes with the lock', async () => {
		const page = await open();
		await vi.waitFor(() =>
			expect(shared(page)).toMatchObject({ title: 'Title of b1' })
		);
		expect(page.store.vaults.value).toMatchObject([{}, { shared: true }]);
		expect(page.store.trash.value).toEqual([]);
		await page.auth.lock();
		expect(page.store.vaults.value).toEqual([]);
		expect(page.store.items.value).toEqual([]);
		const calls = org.writes.length;
		const { syncNow } = (await import('./useSync')).useSync();
		await syncNow();
		expect(org.writes).toHaveLength(calls);
	});

	it('goes from an open page with the key', async () => {
		const page = await open();
		await browser.storage.local.set({ 'srv:orgKeys': {} });
		await vi.waitFor(() =>
			expect(page.store.vaults.value).toMatchObject([{ name: 'Of ann' }])
		);
	});

	it('is not sent with the own keys which the server has lost', async () => {
		const page = await open();
		const { statusItem } = await import('../utils/syncRunner');
		const { sendMissingKeys } = await import('../utils/afterSync');
		const { createReplicaStore } = await import('../utils/serverArea');
		await statusItem.setValue({
			...(await statusItem.getValue()),
			keys: 'missing',
		});
		const { calls } = ann.server;
		const before = calls.length;
		await sendMissingKeys(createReplicaStore(), ann.opened).catch(() => {});
		const bodies = JSON.stringify(calls.slice(before));
		expect(bodies).toContain(page.store.vaults.value[0].id);
		expect(bodies).not.toContain(id);
	});

	it('takes no change', async () => {
		const page = await open();
		await vi.waitFor(() =>
			expect(shared(page)).toMatchObject({ title: 'Title of b1' })
		);
		const { store } = page;
		await page.add(bookmark(OWN));
		const own = store.vaults.value[0].id;
		const entry = shared(page) as ReturnType<typeof bookmark> & {
			vaultId: string;
		};
		const before = await browser.storage.local.get(null);
		const isRefused = async (task: Promise<unknown>) =>
			expect(task).rejects.toMatchObject({ code: 'shared' });
		await isRefused(store.save({ ...entry, title: 'x' } as never));
		await isRefused(store.save({ ...bookmark('new'), vaultId: id }));
		await isRefused(store.save({ ...entry, vaultId: own }));
		await isRefused(
			store.moveItem(entry.id, { vaultId: own, parentId: null })
		);
		await isRefused(store.moveItem(OWN, { vaultId: id, parentId: null }));
		await isRefused(store.moveToTrash(entry.id));
		await isRefused(store.remove(entry.id));
		await isRefused(store.restore(idOf('gone')));
		await isRefused(store.emptyTrash([idOf('gone')]));
		await isRefused(store.removeTag(idOf('tag')));
		await isRefused(
			store.saveTag({ vaultId: id, name: 'New', color: 'red' })
		);
		await isRefused(store.renameVault(id, 'Other'));
		await isRefused(
			store.addAll([{ ...bookmark('new'), vaultId: id }], [])
		);
		await isRefused(store.mergeDuplicates(OWN, [entry.id]));
		await isRefused(store.keepDuplicates([OWN, entry.id]));
		expect(await browser.storage.local.get(null)).toEqual(before);
	});

	it('is offered nowhere where something is written', async () => {
		const page = await open();
		await page.add(bookmark(OWN));
		await vi.waitFor(() =>
			expect(shared(page)).toMatchObject({ title: 'Title of b1' })
		);
		const { store } = page;
		const [own] = store.vaults.value;
		expect(store.ownVaults.value).toEqual([own]);
		expect(store.ownItems.value.map((i) => i.id)).toEqual([OWN]);
		const folder = { id: 'f', vaultId: id } as never;
		const first = { vaultId: own.id, parentId: null };
		const [, theirs] = store.vaults.value;
		expect(placeIn(store.ownVaults.value, folder, theirs)).toEqual(first);
		expect(placeIn(store.ownVaults.value, undefined, theirs)).toEqual(
			first
		);
		// A folder of it as the standard one, from before
		expect(
			defaultPlace(
				store.ownVaults.value,
				[{ ...bookmark('f'), type: 'folder', vaultId: id } as never],
				{ vaultId: id, parentId: 'f' }
			)
		).toEqual(first);
	});

	it('gets a new key while merges go on, and "renew" waits for it', async () => {
		await open();
		const { useSync } = await import('./useSync');
		const { finish, renewNow, renewing, stale } = useSync();
		const vault = org.vaults.get(id)!;
		let go = () => {};
		const held = new Promise<void>((done) => (go = done));
		const { fetch } = ann.server;
		vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
			if (init.method === 'POST' && url.endsWith(`${id}/renew`))
				await held;
			return fetch(url, init);
		});
		vault.stale = true;
		vault.seq++;
		vault.revision++;
		let isDone = false;
		const done = renewNow(org.id).then(() => (isDone = true));
		await vi.waitFor(() =>
			expect(renewing.value).toMatchObject({ vault: id, all: 3 })
		);
		await finish();
		expect(renewing.value).toBeDefined();
		expect([isDone, vault.version]).toEqual([false, 1]);
		go();
		await done;
		expect(vault).toMatchObject({ version: 2, stale: false });
		expect([renewing.value, stale.value]).toEqual([undefined, []]);
	});

	it('is neither deleted nor the last own one', async () => {
		const page = await open();
		const { store } = page;
		const [own] = store.vaults.value;
		await expect(store.deleteVault(id)).rejects.toMatchObject({
			code: 'shared',
		});
		await expect(store.deleteVault(own.id)).rejects.toMatchObject({
			code: 'inUse',
		});
		expect(org.vaults.has(id)).toBe(true);
	});

	it('is in no backup, and restoring one leaves it alone', async () => {
		const page = await open();
		const { store } = page;
		await page.add(bookmark(OWN));
		await store.emptyTrash();
		const { content, unreadable } = await store.backupContent();
		expect(unreadable).toBe(0);
		expect(content.vaults.map(({ name }) => name)).toEqual(['Of ann']);
		content.vaults[0].name = 'A shared one';
		content.vaults[0].id = idOf('another');
		content.vaults[0].items[0].id = idOf('other');
		await store.restoreBackup(content, 'keep');
		await store.load();
		expect(store.vaults.value.map(({ name }) => name).sort()).toEqual([
			...['A shared one', 'A shared one', 'Of ann'],
		]);
	});

	it('stays on the server when the own ones leave it', async () => {
		const page = await open();
		await page.add(bookmark(OWN));
		await page.move.fromServer('local');
		const data = await vaultData('local');
		expect(JSON.stringify(data)).not.toContain(id);
		expect(Object.keys(data)).toHaveLength(3);
		const erased = ann.server.calls.find((c) => c.method === 'DELETE');
		expect(
			Object.keys((erased!.body as { vaults: object }).vaults)
		).toEqual([page.store.vaults.value[0].id]);
		expect(
			sent().flatMap(({ body }) => JSON.stringify(body))
		).not.toContain(id);
	});
});
