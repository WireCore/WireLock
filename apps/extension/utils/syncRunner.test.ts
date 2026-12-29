import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { randomId } from '@wirelock/core';
import {
	PASSWORD,
	bookmark,
	closePages,
	onOtherDevice,
	openPage,
	openVault,
	session,
} from '../test/pages';
import { LOGIN, ORIGIN, TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';
import { loginItem } from './server';
import { readPending, removeCopy } from './serverArea';
import { runSync, startSyncing, statusItem, syncInUse } from './syncRunner';
import { areaOf, savingMethodItem } from './vault';

let server: TestServer;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	server = new TestServer();
	await signIn(server);
});
afterEach(() => {
	closePages();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const all = () => browser.storage.local.get<Record<string, unknown>>(null);
const copy = async () =>
	Object.keys(await all()).filter((key) => key.startsWith('srv:wl1:'));
const syncs = () =>
	server.paths().filter((path) => path === '/api/v1/sync').length;
const limited = (seconds: number) => () =>
	Response.json(
		{ code: 'RL' },
		{ status: 429, headers: { 'retry-after': String(seconds) } }
	);

describe('a sync', () => {
	it('sends what waits, and leaves nothing in the queue', async () => {
		const page = await openVault('server');
		const id = randomId();
		await page.add(bookmark(id));
		expect(Object.keys(await readPending())).toEqual([`wl1:item:${id}`]);
		await expect(runSync()).resolves.toMatchObject({ pushed: 1 });
		expect(await readPending()).toEqual({});
		expect(server.data.data.items.has(id)).toBe(true);
		expect(await statusItem.getValue()).toMatchObject({
			owner: `${LOGIN.email} ${ORIGIN}`,
			syncedAt: expect.any(Number) as number,
		});
	});

	it('stops when the login changes under way', async () => {
		const page = await openVault('server');
		await page.add(bookmark(randomId()));
		const token = server.token();
		server.calls.length = 0;
		let change: Promise<void> | undefined;
		server.after = () => {
			change ??= loginItem.setValue({
				origin: ORIGIN,
				email: 'other@example.com',
				token,
			});
		};
		await expect(runSync()).rejects.toThrow('another login');
		expect(server.paths()).toEqual(['/api/v1/sync']);
		expect(server.data.data.items.size).toBe(0);
		expect(await loginItem.getValue()).toMatchObject({ token });
		expect(Object.keys(await readPending())).toHaveLength(1);
	});

	it('reads the whole storage once, not for every request', async () => {
		const page = await openVault('server');
		await page.store.load();
		const vaultId = page.store.vaults.value[0].id;
		await page.store.addAll(
			Array.from({ length: 1000 }, () => ({
				...bookmark(randomId()),
				vaultId,
			})),
			[]
		);
		await page.store.load();
		// The spy is there already
		const get = vi.spyOn(browser.storage.local, 'get').mockClear();
		await expect(runSync()).resolves.toMatchObject({ pushed: 1000 });
		const whole = get.mock.calls.filter(([keys]) => keys === null);
		expect(whole).toHaveLength(1);
	});

	it('sees what is changed while a request is under way', async () => {
		const page = await openVault('server');
		const [a, b] = [randomId(), randomId()];
		await page.add(bookmark(a));
		let added: Promise<unknown> | undefined;
		server.after = ({ path }) => {
			if (path.endsWith('/changes')) added ??= page.add(bookmark(b));
		};
		await runSync();
		await added;
		await runSync();
		expect([...server.data.data.items.keys()].sort()).toEqual(
			[a, b].sort()
		);
		expect(await readPending()).toEqual({});
	});

	it('continues where a failed one has stopped', async () => {
		const page = await openVault('server');
		await page.add(bookmark(randomId()));
		// Taken by the server, but the answer is lost
		server.after = ({ path }) => {
			if (path.endsWith('/changes')) throw new TypeError('lost');
		};
		await expect(runSync()).rejects.toThrow('unreachable');
		const [mark] = Object.values(await readPending());
		expect(mark.sent).toBeDefined();
		server.after = () => {};
		await expect(runSync()).resolves.toMatchObject({ toMerge: [] });
		expect(await readPending()).toEqual({});
	});

	it('keeps the copy when the session is over', async () => {
		await openVault('server');
		const before = await copy();
		server.expire();
		await expect(runSync()).rejects.toMatchObject({ code: 'A-UA' });
		expect(await loginItem.getValue()).toEqual({
			origin: ORIGIN,
			email: LOGIN.email,
			token: null,
		});
		expect(await copy()).toEqual(before);
		// Asks nothing until somebody signs in
		const { length } = server.calls;
		await expect(runSync()).resolves.toBeNull();
		expect(server.calls).toHaveLength(length);
	});

	it('keeps the copy when the server has nothing, without a reset', async () => {
		const page = await openVault('server');
		await page.auth.lock();
		const before = await copy();
		server.data.data.keys = null;
		server.data.data.vaults.clear();
		await expect(runSync()).resolves.toMatchObject({ keys: 'missing' });
		expect(await copy()).toEqual(before);
	});

	it('locks and removes the copy after a reset, but not the login', async () => {
		const page = await openVault('server');
		await page.add(bookmark(randomId()));
		await runSync();
		const { keys, resets } = server.data.data;
		resets.add(keys!.accountId);
		server.data.data.keys = null;
		await expect(runSync()).resolves.toMatchObject({ reset: true });
		await vi.waitFor(() => expect(page.app.state.value).toBe('setup'));
		expect(await session()).toEqual({});
		expect(
			Object.keys(await all()).filter((key) => key.startsWith('srv:'))
		).toEqual(['srv:session', 'srv:status']);
		// Until there is an account again
		await runSync();
		expect((await statusItem.getValue()).reset).toBe(true);
	});

	it('keeps a copy with something unsent after a reset, and asks no more', async () => {
		const page = await openVault('server');
		await page.add(bookmark(randomId()));
		await runSync();
		await page.add(bookmark(randomId()));
		const before = await copy();
		const { keys, resets } = server.data.data;
		resets.add(keys!.accountId);
		server.data.data.keys = null;

		await expect(runSync()).resolves.toMatchObject({ reset: true });
		expect(await copy()).toEqual(before);
		expect(page.app.state.value).toBe('open');
		expect((await statusItem.getValue()).stopped).toBe(true);

		// A second one, also after the unsent one is gone
		const { length } = server.calls;
		await expect(runSync()).resolves.toMatchObject({ reset: true });
		await page.store.load();
		for (const { id } of page.store.items.value)
			await page.store.remove(id);
		await expect(runSync()).resolves.toMatchObject({ reset: true });
		expect(server.calls).toHaveLength(length);
		expect(page.app.state.value).toBe('open');
	});

	it('forgets that it has stopped once there is no copy', async () => {
		await openVault('server');
		await removeCopy();
		await statusItem.setValue({ stopped: true });
		await expect(runSync()).resolves.toMatchObject({ reset: false });
		expect((await statusItem.getValue()).stopped).toBeUndefined();
		expect(await copy()).not.toEqual([]);
	});

	it('says why the copy is gone, also if the removal was cut off', async () => {
		await openVault('server');
		const { keys, resets } = server.data.data;
		resets.add(keys!.accountId);
		server.data.data.keys = null;
		const remove = vi
			.spyOn(
				browser.storage.local as {
					remove(keys: string[]): Promise<void>;
				},
				'remove'
			)
			.mockRejectedValue(new Error('ended'));
		await expect(runSync()).rejects.toThrow('ended');
		remove.mockRestore();
		expect((await statusItem.getValue()).reset).toBe(true);
	});

	it('sends no token to another address', async () => {
		await openVault('server');
		server.intercept = () => {
			void loginItem.setValue({
				origin: 'https://other.example.com',
				token: 'other',
			});
		};
		const vault = await areaOf('server').get(null);
		const key = Object.keys(vault).find((k) => k.includes('vault'))!;
		await areaOf('server').set({ [key]: Reflect.get(vault, key) });
		await runSync().catch(() => {});
		expect(
			server.calls.map(({ headers }) => headers.get('authorization'))
		).not.toContain('Bearer other');
	});
});

describe('a pause after a failure', () => {
	const now = new Date('2026-12-25T12:00:00Z').getTime();
	const at = async (seconds: number) => {
		vi.setSystemTime(now + seconds * 1000);
		await runSync(false).catch(() => {});
	};
	beforeEach(async () => {
		await openVault('server');
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(now);
		server.calls.length = 0;
	});

	it('grows from 30 seconds to 15 minutes', async () => {
		const tried: number[] = [];
		vi.stubGlobal('fetch', async () => {
			tried.push((Date.now() - now) / 1000);
			throw new TypeError('Failed to fetch');
		});
		for (let second = 0; second <= 4000; second += 10) await at(second);
		expect(tried).toEqual([0, 30, 90, 210, 450, 930, 1830, 2730, 3630]);
		const status = await statusItem.getValue();
		expect(status.offlineSince).toBe(now);
		vi.unstubAllGlobals();
		vi.stubGlobal('fetch', server.fetch);
		// Online again, or the user asks
		await runSync();
		expect(syncs()).toBe(1);
		expect(await statusItem.getValue()).not.toHaveProperty('offlineSince');
	});

	it('ends with an alarm', async () => {
		server.isDown = true;
		await at(0);
		expect(await browser.alarms.get('sync-retry')).toMatchObject({
			scheduledTime: now + 30_000,
		});
		server.isDown = false;
		await at(30);
		expect(await browser.alarms.get('sync-retry')).toBeUndefined();
	});

	it('is as long as the server says, whoever asks', async () => {
		server.intercept = limited(600);
		await at(0);
		expect(syncs()).toBe(1);
		vi.setSystemTime(now + 599_000);
		await expect(runSync()).rejects.toMatchObject({
			code: 'RL',
			retryAfter: 1,
		});
		expect(syncs()).toBe(1);
		server.intercept = () => {};
		await at(600);
		expect(syncs()).toBe(2);
	});

	it('does not outlast a clock which was set back', async () => {
		server.intercept = limited(600);
		await at(0);
		server.intercept = () => {};
		await at(-86_400);
		expect(syncs()).toBe(2);
	});
});

describe('the background', () => {
	const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
	const fakeTimers = () =>
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

	it('syncs 2 seconds after the last change, and once', async () => {
		const page = await openVault('server');
		startSyncing();
		fakeTimers();
		server.calls.length = 0;
		await page.add(bookmark(randomId()));
		await wait(1500);
		await page.add(bookmark(randomId()));
		await wait(1900);
		expect(syncs()).toBe(0);
		await wait(200);
		vi.useRealTimers();
		await vi.waitFor(async () => expect(await readPending()).toEqual({}));
		const { length } = server.calls;
		// Its own writes are no change
		await new Promise((resolve) => setTimeout(resolve, 2300));
		expect(server.calls).toHaveLength(length);
	});

	it('does not try again at once what the server refuses', async () => {
		const page = await openVault('server');
		server.data.maxItems = 0;
		startSyncing();
		await page.add(bookmark(randomId()));
		await vi.waitFor(
			async () =>
				expect(
					Object.values((await statusItem.getValue()).refused ?? {})
				).toEqual(['S-FL']),
			4000
		);
		const { length } = server.calls;
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(server.calls).toHaveLength(length);
	});

	it('does not follow on what a sync has brought', async () => {
		await openVault('server');
		await onOtherDevice(async () => {
			await signIn(server);
			const other = await openPage();
			await other.app.openServer();
			await other.auth.unlock(PASSWORD);
			await other.add(bookmark(randomId()));
			await runSync();
		});
		startSyncing();
		await runSync();
		expect(await copy()).toHaveLength(3);
		const { length } = server.calls;
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(server.calls).toHaveLength(length);
	});

	it('syncs when the browser starts', async () => {
		await openVault('server');
		server.calls.length = 0;
		startSyncing();
		await fakeBrowser.runtime.onStartup.trigger();
		await vi.waitFor(() => expect(syncs()).toBe(1));
	});

	it('syncs on the alarm, only with a server', async () => {
		await openVault('server');
		startSyncing();
		await vi.waitFor(async () =>
			expect(await browser.alarms.get('sync')).toMatchObject({
				periodInMinutes: 5,
			})
		);
		server.calls.length = 0;
		await fakeBrowser.alarms.onAlarm.trigger({
			name: 'sync',
			scheduledTime: 0,
			persistAcrossSessions: true,
		});
		await vi.waitFor(() => expect(syncs()).toBe(1));
		await savingMethodItem.setValue('local');
		await vi.waitFor(async () =>
			expect(await browser.alarms.get('sync')).toBeUndefined()
		);
		await fakeBrowser.alarms.onAlarm.trigger({
			name: 'sync',
			scheduledTime: 0,
			persistAcrossSessions: true,
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(syncs()).toBe(1);
	});

	it('runs one sync at a time, and one more for all that ask meanwhile', async () => {
		await openVault('server');
		server.calls.length = 0;
		let running = 0;
		let most = 0;
		const { fetch } = server;
		vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
			most = Math.max(most, ++running);
			await new Promise((resolve) => setTimeout(resolve, 20));
			return fetch(url, init).finally(() => running--);
		});
		startSyncing();
		const alarm = () =>
			fakeBrowser.alarms.onAlarm.trigger({
				name: 'sync',
				scheduledTime: 0,
				persistAcrossSessions: true,
			});
		await alarm();
		await vi.waitFor(() => expect(running).toBe(1), { interval: 5 });
		await Promise.all([alarm(), alarm(), alarm()]);
		await vi.waitFor(() => expect(syncs()).toBe(2));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect([syncs(), most]).toEqual([2, 1]);
	});
});

it('fetches nothing once the vaults are elsewhere', async () => {
	await openVault('server');
	server.calls.length = 0;
	let waiting!: Promise<unknown>;
	// A move away holds the lock
	await navigator.locks.request('wirelock-sync', async () => {
		waiting = syncInUse();
		await savingMethodItem.setValue('local');
	});
	await expect(waiting).resolves.toBeNull();
	expect(server.calls).toEqual([]);
});

it('brings a second page what the sync has fetched', async () => {
	const page = await openVault('server');
	const other = await openPage();
	expect(other.app.state.value).toBe('open');
	const id = randomId();
	await page.add(bookmark(id));
	await runSync();
	const item = server.data.data.items.get(id)!;
	server.data.handle('changes', {
		epochs: Object.fromEntries(
			[...server.data.data.vaults].map(([v, { epoch }]) => [v, epoch])
		),
		changes: [{ kind: 'deleteItem', id, revision: item.revision }],
	});
	await runSync();
	await vi.waitFor(() => expect(other.store.items.value).toEqual([]));
	await other.auth.lock();
	server.isDown = true;
	await expect(other.auth.unlock(PASSWORD)).resolves.toBe(true);
});
