import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { randomId, type AccountRecord } from '@wirelock/core';
import {
	NEW_PASSWORD,
	PASSWORD,
	bookmark,
	closePages,
	folder,
	openPage,
	openVault,
} from '../test/pages';
import { TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';
import type { SavingMethod } from '../types/items';
import { writeRecords } from './records';
import {
	conflictKey,
	createReplicaStore,
	markKey,
	readPending,
	removeCopy,
	revisionKey,
} from './serverArea';
import { purgeExpired } from './trash';
import {
	accountIdItem,
	areaOf,
	savingMethodItem,
	watchArea,
	withItemsLock,
	withVaultLock,
} from './vault';

const X = 'wl1:item:x';
const [A, B, C] = ['a', 'b', 'c'].map((d) => ({ v: 'v', k: 'k', d }));
const area = areaOf('server');
const local = () => browser.storage.local;
// Without the stamp, which is another one after each write
const all = async () => {
	const stored = await local().get<Record<string, unknown>>(null);
	delete stored['srv:stamp'];
	return stored;
};
const pending = readPending;
// As a finished sync leaves it
const synced = (key: string, record: unknown, revision: number) =>
	local().set({ [`srv:${key}`]: record, [revisionKey(key)]: revision });

let set: ReturnType<typeof keepNull>['set'];
beforeEach(() => {
	fakeBrowser.reset();
	({ set } = keepNull());
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('the server area', () => {
	it('writes a new record and its mark in one step', async () => {
		await area.set({ [X]: A });
		expect(set).toHaveBeenCalledOnce();
		expect(await all()).toEqual({
			[`srv:${X}`]: A,
			[markKey(X)]: { revision: 0, base: null },
		});
	});

	it('writes nothing of the marks of other records', async () => {
		await area.set({ [X]: A });
		set.mockClear();
		await area.set({ 'wl1:item:y': B });
		expect(Object.keys(set.mock.calls[0][0]).sort()).toEqual([
			markKey('wl1:item:y'),
			'srv:stamp',
			'srv:wl1:item:y',
		]);
	});

	it('keeps what was synced last as the base, however often it changes', async () => {
		await synced(X, A, 7);
		set.mockClear();
		await area.set({ [X]: B });
		expect(set).toHaveBeenCalledOnce();
		expect(await pending()).toEqual({ [X]: { revision: 7, base: A } });
		await area.set({ [X]: C });
		await area.remove([X]);
		await area.set({ [X]: B });
		expect(await pending()).toEqual({ [X]: { revision: 7, base: A } });
		expect(await area.get(X)).toEqual({ [X]: B });
	});

	it('removes in one step and keeps the key until the sync', async () => {
		await synced(X, A, 7);
		await synced('wl1:item:y', B, 8);
		set.mockClear();
		await area.remove([X]);
		expect(set).toHaveBeenCalledOnce();
		expect(await all()).toMatchObject({
			[`srv:${X}`]: null,
			[markKey(X)]: { revision: 7, base: A },
		});
		expect(await area.get(X)).toEqual({});
		expect(await area.get([X, 'wl1:item:y'])).toEqual({ 'wl1:item:y': B });
		expect(await area.get(null)).toEqual({ 'wl1:item:y': B });
	});

	it('leaves nothing of what was never sent', async () => {
		await area.set({ [X]: A, 'wl1:item:y': B });
		await area.set({ [X]: C });
		await area.remove([X]);
		expect(await all()).toEqual({
			'srv:wl1:item:y': B,
			[markKey('wl1:item:y')]: { revision: 0, base: null },
		});
	});

	it('marks the removal of a new one which may have been sent', async () => {
		await area.set({ [X]: A });
		// As the sync does before it sends it
		const mark = { revision: 0, base: null, sent: A };
		await local().set({ [markKey(X)]: mark });
		await area.remove([X]);
		expect(await all()).toEqual({
			[`srv:${X}`]: null,
			[markKey(X)]: mark,
		});
	});

	it('marks the removal of a new one with a version of the server', async () => {
		await area.set({ [X]: A });
		const server = { record: C, revision: 9 };
		const mark = {
			revision: 0,
			base: null,
			theirs: { record: B, revision: 5, server },
		};
		await local().set({ [markKey(X)]: mark });
		await area.remove([X]);
		expect(await all()).toEqual({
			[`srv:${X}`]: null,
			[markKey(X)]: mark,
		});
	});

	it('takes no account: that changes on the server first', async () => {
		await expect(area.set({ 'wl1:account:a': A })).rejects.toThrow();
		expect(await all()).toEqual({});
	});

	it('refuses an entry which the server would not take', async () => {
		const large = { ...A, d: 'd'.repeat(1024 * 1024 + 1) };
		await expect(
			writeRecords('server', { [X]: large, 'wl1:item:y': B })
		).rejects.toMatchObject({ code: 'tooLarge' });
		expect(await all()).toEqual({});
		await writeRecords('server', {
			[X]: { ...A, d: 'd'.repeat(1024 * 1024) },
		});
	});

	it.each([
		['a record', { ...A, t: 5 }],
		['a removal', null],
	])('keeps what was sent, whatever follows: %s', async (_, sent) => {
		await synced(X, A, 7);
		await area.set({ [X]: { ...A, t: 5 } });
		const mark = { revision: 7, base: A, sent };
		await local().set({ [markKey(X)]: mark });
		// Edited, removed, and back as it was synced last
		for (const next of [B, null, A]) {
			await (next ? area.set({ [X]: next }) : area.remove([X]));
			expect(await all()).toMatchObject({
				[`srv:${X}`]: next,
				[markKey(X)]: mark,
			});
		}
	});

	it('writes nothing for what is not there', async () => {
		await synced(X, A, 7);
		await area.remove([X]);
		const before = await all();
		set.mockClear();
		await area.remove([X, 'wl1:item:gone']);
		await area.remove([]);
		expect(set).not.toHaveBeenCalled();
		expect(await all()).toEqual(before);
	});

	it('changes neither record nor mark if there is no room', async () => {
		await synced(X, A, 7);
		const before = await all();
		set.mockRejectedValue(new Error('QUOTA_BYTES quota exceeded'));
		const full = { code: 'deviceFull' };
		await expect(writeRecords('server', { [X]: B })).rejects.toMatchObject(
			full
		);
		await expect(writeRecords('server', {}, [X])).rejects.toMatchObject(
			full
		);
		expect(await all()).toEqual(before);
	});

	it('shows nothing but the records of the copy', async () => {
		await local().set({
			savingMethod: 'server',
			[X]: C,
			'srv:token': 'secret',
			'srv:wl1:item:y': B,
			[revisionKey('wl1:item:y')]: 3,
		});
		expect(await area.get(null)).toEqual({ 'wl1:item:y': B });
		expect(await area.get(X)).toEqual({});
	});
});

describe('the store of the sync', () => {
	it('takes a null without a mark for nothing, and clears it away', async () => {
		await synced('wl1:item:y', B, 3);
		const y = await all();
		await local().set({
			// As a removal leaves it when it is cut off
			[`srv:${X}`]: null,
			[revisionKey(X)]: null,
			[conflictKey(X)]: { key: X, at: 1 },
		});
		const store = createReplicaStore();
		const { records, revisions } = await store.read();
		expect([...records.keys()]).toEqual(['wl1:item:y']);
		expect([...revisions.keys()]).toEqual(['wl1:item:y']);
		await store.apply(() => ({}));
		expect(await all()).toEqual(y);
	});

	it('keeps what it knows of organisations until the copy goes', async () => {
		const org = {
			...{ id: 'o', name: 'Org', role: 'member' as const },
			...{ memberId: 'm', resting: true },
		};
		const kept = { epoch: 'e', grants: [], lost: 1 };
		const old = { keyId: 1, record: {} as AccountRecord };
		const unmoved = [{ key: 'wl1:item:x', reason: 'changed' as const }];
		const store = createReplicaStore();
		expect(await store.read()).toMatchObject({
			...{ orgs: [], sealed: [], unmoved: [] },
		});
		await store.apply(() => ({
			orgs: [org],
			kept: new Map([
				['v', kept],
				['w', kept],
			]),
			...{ sealed: [old], unmoved },
		}));
		// What a patch does not name stays, for this store and for a new one
		await store.apply(() => ({ kept: new Map([['w', undefined]]) }));
		for (const one of [store, createReplicaStore()])
			expect(await one.read()).toMatchObject({
				orgs: [org],
				kept: new Map([['v', kept]]),
				...{ sealed: [old], unmoved },
			});
		await removeCopy();
		expect(await all()).toEqual({});
	});

	it('writes only while no page changes the vault', async () => {
		let release = () => {};
		const held = withVaultLock(
			() => new Promise<void>((resolve) => (release = resolve))
		);
		const written = createReplicaStore().apply(() => ({
			records: new Map([[X, A]]),
		}));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(await all()).toEqual({});
		release();
		await Promise.all([held, written]);
		expect(await all()).toEqual({ [`srv:${X}`]: A });
	});
});

describe('watchArea', () => {
	const seen = vi.fn();
	let method: SavingMethod | null;
	beforeEach(() => {
		seen.mockClear();
		method = 'server';
		watchArea(() => method, seen);
	});

	it('tells the keys of the records, not of the queue', async () => {
		await synced(X, A, 7);
		expect(seen.mock.calls).toEqual([[[X]]]);
		await area.remove([X]);
		expect(seen.mock.calls).toEqual([[[X]], [[X]]]);
		// What only the sync changes: the queue, and what is gone already
		await local().set({ [markKey(X)]: null, [revisionKey(X)]: 8 });
		await local().remove(`srv:${X}`);
		await local().set({ [X]: A, savingMethod: 'server' });
		await browser.storage.sync.set({ [X]: A });
		expect(seen).toHaveBeenCalledTimes(2);
	});

	it('tells once of a new record which goes before it was sent', async () => {
		await area.set({ [X]: A });
		seen.mockClear();
		await area.remove([X]);
		expect(seen.mock.calls).toEqual([[[X]]]);
	});

	it('follows the method, and has the local area without one', async () => {
		for (const [now, key] of [
			['local', 'a'],
			[null, 'b'],
			['browsercloud', 'c'],
		] as const) {
			method = now;
			seen.mockClear();
			await browser.storage.sync.set({ [`${key}sync`]: 1 });
			await local().set({ [`${key}local`]: 1 });
			expect(seen.mock.calls).toEqual([
				[[key + (now === 'browsercloud' ? 'sync' : 'local')]],
			]);
		}
	});
});

describe('pages with a copy of the server', () => {
	beforeEach(() => signIn(new TestServer()));
	const marked = async () => Object.keys(await pending()).sort();

	it('work as with the vault on this device', async () => {
		const first = await openVault('server');
		const second = await openPage();
		expect(second.app.state.value).toBe('open');
		await first.add(folder('F'));
		await first.add(bookmark('a', 'F'));
		await vi.waitFor(() =>
			expect(second.store.items.value).toHaveLength(2)
		);
		await second.store.moveToTrash('F');
		await vi.waitFor(() => expect(first.store.trash.value).toHaveLength(2));
		await first.store.restore('F');
		await first.store.remove('F');
		await vi.waitFor(() => expect(second.store.items.value).toEqual([]));
		// The server has the account and its vault already
		expect(await marked()).toEqual([]);
		const keys = Object.keys(await all());
		expect(keys.filter((key) => key.startsWith('wl1:'))).toEqual([]);

		await first.auth.lock();
		await expect(second.auth.unlock(PASSWORD)).resolves.toBe(true);
	});

	it('write an account only once the items lock is free', async () => {
		const page = await openPage();
		const writes = [
			() => page.app.completeSetup('server', PASSWORD, 'Private'),
			() => page.auth.changePassword(PASSWORD, NEW_PASSWORD),
		];
		for (const write of writes) {
			let release = () => {};
			const held = withItemsLock(
				() => new Promise<void>((resolve) => (release = resolve))
			);
			set.mockClear();
			const written = write();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(set).not.toHaveBeenCalled();
			release();
			await Promise.all([held, written]);
			expect(set).toHaveBeenCalled();
		}
	});

	it('lose no mark when they write at the same time', async () => {
		const first = await openVault('server');
		const second = await openPage();
		// Nothing is waiting to be sent
		await local().remove(Object.keys(await pending()).map(markKey));
		await Promise.all([
			first.add(bookmark('a')),
			second.auth.changePassword(PASSWORD, NEW_PASSWORD),
			second.add(bookmark('b')),
			first.store.createVault('Work'),
			first.add(bookmark('c')),
		]);
		expect(await marked()).toEqual([
			'wl1:item:a',
			'wl1:item:b',
			'wl1:item:c',
			expect.stringMatching(/^wl1:vault:/),
		]);
	});
});

it('restores what looks expired: the server counts the days', async () => {
	await signIn(new TestServer());
	const page = await openVault('server');
	await page.store.load();
	const [{ id, name }] = page.store.vaults.value;
	const old = randomId();
	const content = {
		vaults: [
			{
				id,
				name,
				items: [
					{
						id: old,
						t: 5,
						content: {
							type: 'note' as const,
							content: 'Old',
							parentId: null,
							createdAt: 1,
						},
					},
				],
			},
		],
	};
	await expect(
		page.store.restoreBackup(content, 'keep')
	).resolves.toMatchObject({ added: 1, skipped: 0 });
	await page.store.load();
	expect(page.store.trash.value).toMatchObject([{ id: old, deletedAt: 5 }]);
});

it('leaves what has expired to the server', async () => {
	await savingMethodItem.setValue('server');
	await accountIdItem.setValue('me');
	await synced('wl1:vault:v', { account: 'me', key: 'k', name: 'n' }, 1);
	await synced(X, { ...A, t: 5 }, 1);
	const get = vi.spyOn(area, 'get');
	await purgeExpired();
	// Not even read
	expect(get).not.toHaveBeenCalled();
	expect(await area.get(X)).toEqual({ [X]: { ...A, t: 5 } });
	expect(await pending()).toEqual({});
});
