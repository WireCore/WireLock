import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { bookmark, closePages, openVault, state } from '../test/pages';
import { keepNull } from '../test/storage';

const EVERYWHERE = ['http://*/*', 'https://*/*'];
const SERVER = 'https://lock.example.com';
let granted: Set<string>;
let removed: () => unknown;
const contains = ({ origins = [] }: { origins?: string[] }) =>
	Promise.resolve(
		origins.every(
			(origin) =>
				granted.has(origin) || EVERYWHERE.every((i) => granted.has(i))
		)
	);
const request = vi.fn();
const ask = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const asked = () => ask.mock.calls.map(([url]) => url);

beforeEach(() => {
	fakeBrowser.reset();
	keepNull();
	granted = new Set();
	request
		.mockReset()
		.mockImplementation(async ({ origins }: { origins: string[] }) => {
			for (const origin of origins) granted.add(origin);
			return true;
		});
	Object.assign(fakeBrowser.permissions, {
		contains,
		request,
		// As Chromium does: what lies in it goes too
		remove: vi.fn(async ({ origins }: { origins: string[] }) => {
			if (origins.length === EVERYWHERE.length) granted.clear();
			for (const origin of origins) granted.delete(origin);
			return true;
		}),
		onAdded: { addListener: () => {} },
		onRemoved: { addListener: (call: () => unknown) => (removed = call) },
	});
	ask.mockReset().mockImplementation(async () => new Response());
	vi.stubGlobal('fetch', ask);
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function open(urls: Record<string, string> = {}) {
	const page = await openVault();
	for (const [id, url] of Object.entries(urls))
		await page.add({ ...bookmark(id), url } as never);
	const check = (await import('./useLinkCheck')).useLinkCheck();
	await check.start();
	const { isServerCut, allowServer } = (
		await import('./useServer')
	).useServer();
	return { ...page, check, isServerCut, allowServer };
}
const stored = async () =>
	(
		await browser.storage.local.get<{ links?: Record<string, object> }>(
			'links'
		)
	).links ?? {};
const TWO = { a: 'https://a.example/', b: 'https://b.example/' };

describe('the switch', () => {
	it('is off at first, and nothing is asked then', async () => {
		const { check } = await open(TWO);
		expect(check.isOn.value).toBe(false);
		await check.run();
		expect(ask).not.toHaveBeenCalled();
		expect(await stored()).toEqual({});
	});

	it('asks for all sites at once, and starts nothing by itself', async () => {
		const { check } = await open(TWO);
		void check.turnOn();
		// Before anything is awaited
		expect(request).toHaveBeenCalledExactlyOnceWith({
			origins: EVERYWHERE,
		});
		await vi.waitFor(() => expect(check.isOn.value).toBe(true));
		expect(ask).not.toHaveBeenCalled();
	});

	it('stays off when access is refused', async () => {
		const { check } = await open(TWO);
		request.mockResolvedValue(false);
		await check.turnOn();
		expect(check.isOn.value).toBe(false);
	});

	it('goes off when the browser takes the access back, and stops the run', async () => {
		const { check } = await open(TWO);
		await check.turnOn();
		ask.mockImplementation(
			(_, { signal }) =>
				new Promise((_, fail) =>
					signal!.addEventListener('abort', () => fail(new Error()))
				)
		);
		const run = check.run();
		await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
		granted.clear();
		removed();
		await run;
		expect(check.isOn.value).toBe(false);
		expect(check.progress.value).toBeNull();
		expect(ask).toHaveBeenCalledTimes(2);
		expect(await stored()).toEqual({});
	});

	it('gives all sites back, and asks for the server in the same click', async () => {
		await browser.storage.local.set({
			'srv:session': { origin: SERVER, token: null },
		});
		const { check, isServerCut } = await open();
		await check.turnOn();
		request.mockClear();
		void check.turnOff();
		expect(request).toHaveBeenCalledExactlyOnceWith({
			origins: [`${SERVER}/*`],
		});
		await vi.waitFor(() => expect(check.isOn.value).toBe(false));
		expect([...granted]).toEqual([`${SERVER}/*`]);
		expect(isServerCut.value).toBe(false);
	});

	it('says so if the server is out of reach then', async () => {
		await browser.storage.local.set({
			'srv:session': { origin: SERVER, token: null },
		});
		const { check, isServerCut, allowServer } = await open();
		await check.turnOn();
		request.mockResolvedValueOnce(false);
		await check.turnOff();
		expect(isServerCut.value).toBe(true);
		await allowServer();
		expect(isServerCut.value).toBe(false);
	});
});

describe('a run', () => {
	it('asks each address once and keeps the state by entry, without its address', async () => {
		const { check } = await open({
			...TWO,
			again: 'https://a.example/#part',
			home: 'http://192.168.0.1/reboot',
		});
		ask.mockImplementation(async (url) =>
			url.includes('b.')
				? new Response(null, { status: 404 })
				: new Response()
		);
		await check.turnOn();
		await check.run();
		// The second one of b is the GET
		expect(asked().sort()).toEqual([TWO.a, TWO.b, TWO.b]);
		expect(check.outcome.value).toBe('done');
		expect(check.skipped.value).toBe(1);
		expect(
			check.results.value
				.map(({ item, state }) => [item.id, state])
				.sort()
		).toEqual([
			['a', 'ok'],
			['again', 'ok'],
			['b', 'gone'],
		]);
		const at = check.checkedAt.value;
		expect(at).toEqual(expect.any(Number));
		expect(await stored()).toEqual({
			a: { state: 'ok', status: 200, at },
			again: { state: 'ok', status: 200, at },
			b: { state: 'gone', status: 404, at },
		});
	});

	it('has at most six under way, and one per host', async () => {
		const { check } = await open(
			Object.fromEntries(
				Array.from({ length: 20 }, (_, i) => [
					`i${i}`,
					`https://h${i % 10}.example/${i}`,
				])
			)
		);
		const now: string[] = [];
		let most = 0;
		ask.mockImplementation(async (url) => {
			const { hostname } = new URL(url);
			expect(now).not.toContain(hostname);
			now.push(hostname);
			most = Math.max(most, now.length);
			await new Promise((done) => setTimeout(done, 2));
			now.splice(now.indexOf(hostname), 1);
			return new Response();
		});
		await check.turnOn();
		await check.run();
		expect(most).toBe(6);
		expect(check.results.value).toHaveLength(20);
	});

	it('stores nothing when nothing answers or the browser is offline', async () => {
		const { check } = await open(TWO);
		await check.turnOn();
		await check.run();
		const before = await stored();
		ask.mockRejectedValue(new TypeError());
		await check.run();
		expect(check.outcome.value).toBe('unanswered');
		expect(await stored()).toEqual(before);

		// Lost after the first answer
		const { locks } = navigator;
		ask.mockImplementation(async () => {
			vi.stubGlobal('navigator', { onLine: false, locks });
			return new Response();
		});
		await check.run();
		expect(check.outcome.value).toBe('offline');
		expect(await stored()).toEqual(before);

		ask.mockClear();
		await check.run();
		expect(check.outcome.value).toBe('offline');
		expect(ask).not.toHaveBeenCalled();
	});

	it('stops when asked, and when the page locks', async () => {
		const { check, auth, app } = await open(TWO);
		await check.turnOn();
		for (const stop of [check.stop, () => auth.lock()]) {
			ask.mockReset().mockImplementation(
				(_, { signal }) =>
					new Promise((_, fail) =>
						signal!.addEventListener('abort', () =>
							fail(new Error())
						)
					)
			);
			const run = check.run();
			await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
			void stop();
			await run;
			expect(check.progress.value).toBeNull();
			expect(ask).toHaveBeenCalledTimes(2);
		}
		await state({ app } as never, 'locked');
		expect(check.results.value).toEqual([]);
		expect(await stored()).toEqual({});
	});

	it('stores nothing when it is stopped just before', async () => {
		const { check } = await open(TWO);
		await check.turnOn();
		const { linksItem } = await import('../utils/linkCheck');
		const read = linksItem.getValue.bind(linksItem);
		vi.spyOn(linksItem, 'getValue').mockImplementation(async () => {
			const value = await read();
			check.stop();
			return value;
		});
		await check.run();
		expect(check.outcome.value).toBe('stopped');
		expect(check.results.value).toEqual([]);
		expect(await stored()).toEqual({});
	});

	it('leaves out the trash, and keeps nothing for an address changed meanwhile', async () => {
		const { check, store, add } = await open({
			...TWO,
			c: 'https://c.example/',
		});
		await store.moveToTrash('c');
		await store.load();
		await check.turnOn();
		const held = Promise.withResolvers<void>();
		ask.mockImplementation(async () => {
			await held.promise;
			return new Response();
		});
		const run = check.run();
		await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
		await add({ ...bookmark('b'), url: 'https://new.example/' } as never);
		held.resolve();
		await run;
		expect(asked().sort()).toEqual([TWO.a, TWO.b]);
		expect(Object.keys(await stored())).toEqual(['a']);
		expect(check.unchecked.value).toBe(1);
	});

	it('holds no entries while it asks', async () => {
		const { check } = await open(TWO);
		await check.turnOn();
		const held: (string | undefined)[] = [];
		ask.mockImplementation(async () => {
			const { held: now = [] } = await navigator.locks.query();
			held.push(...now.map(({ name }) => name));
			return new Response();
		});
		await check.run();
		expect(held).not.toContain('wirelock-items');
		expect(held).toContain('wirelock-linkrun');
	});

	it('runs in one page only', async () => {
		const { check } = await open(TWO);
		await check.turnOn();
		await navigator.locks.request('wirelock-linkrun', () => check.run());
		expect(check.outcome.value).toBe('elsewhere');
		expect(ask).not.toHaveBeenCalled();
	});
});
