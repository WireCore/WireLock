import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	PASSWORD,
	bookmark,
	closePages,
	openVault,
	session,
	state,
} from '../test/pages';
import { keepNull } from '../test/storage';
import { dropResults } from '../utils/linkCheck';
import { onSessionAlarm } from '../utils/session';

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
	vi.useRealTimers();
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

	it('stays on when a new server does not answer, and all is as before', async () => {
		const login = { origin: SERVER, token: null };
		await browser.storage.local.set({ 'srv:session': login });
		granted.add(`${SERVER}/*`);
		const { check, isServerCut } = await open();
		await check.turnOn();
		const before = [...granted];
		ask.mockRejectedValue(new TypeError());
		const { useServer } = await import('./useServer');
		await expect(
			useServer().connect('https://new.example.com')
		).rejects.toThrow();
		await check.start();
		expect(check.isOn.value).toBe(true);
		expect(isServerCut.value).toBe(false);
		expect([...granted]).toEqual(before);
		expect(await browser.storage.local.get('srv:session')).toMatchObject({
			'srv:session': login,
		});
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

describe('a long run', () => {
	const ids = Array.from({ length: 14 }, (_, i) => `i${i + 10}`);
	const urlOf = (id: string) => `https://${id}.example/`;
	const idsAsked = () =>
		asked().map((url) => new URL(url).hostname.slice(0, 3));
	const MANY = Object.fromEntries(ids.map((id) => [id, urlOf(id)]));
	const hang = (signal?: AbortSignal | null) =>
		new Promise<never>((_, fail) =>
			signal!.addEventListener('abort', () => fail(new Error()))
		);
	// Six are asked at once, so the first answers already end a step
	const slowly = () => vi.setSystemTime(Date.now() + 2_000);

	beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }));

	it('keeps what it has when the time of the session is up, and goes on there', async () => {
		const { check, auth, app, store } = await open(MANY);
		await check.turnOn();
		const { 'session:expiresAt': expiresAt } = await session();
		ask.mockImplementation(async (_, { signal }) => {
			if (ask.mock.calls.length > 8) return hang(signal);
			slowly();
			return new Response();
		});
		const run = check.run();
		await vi.waitFor(async () =>
			expect(Object.keys(await stored()).length).toBeGreaterThan(0)
		);
		// The run is no input of the user
		expect((await session())['session:expiresAt']).toBe(expiresAt);
		vi.setSystemTime((expiresAt as number) + 1);
		await onSessionAlarm();
		await state({ app } as never, 'locked');
		await run;
		expect(check.outcome.value).toBe('stopped');
		const kept = Object.keys(await stored());
		expect(kept.length).toBeLessThan(ids.length);
		await new Promise((done) => setTimeout(done, 20));
		expect(Object.keys(await stored())).toEqual(kept);

		await auth.unlock(PASSWORD);
		await state({ app } as never, 'open');
		await store.load();
		await vi.waitFor(() =>
			expect(check.results.value).toHaveLength(kept.length)
		);
		expect(check.unchecked.value).toBe(ids.length - kept.length);
		ask.mockReset().mockImplementation(async () => new Response());
		await check.run();
		expect(check.outcome.value).toBe('done');
		const order = idsAsked();
		expect(order).toHaveLength(ids.length);
		expect(order.slice(-kept.length).sort()).toEqual(kept.sort());
		expect(check.unchecked.value).toBe(0);
	});

	it('writes nothing once the time is up, also before anybody has noticed', async () => {
		const { check } = await open(MANY);
		await check.turnOn();
		const { 'session:expiresAt': expiresAt } = await session();
		ask.mockImplementation(async () => {
			vi.setSystemTime((expiresAt as number) + 1);
			return new Response();
		});
		await check.run();
		expect(check.outcome.value).toBe('stopped');
		expect(await stored()).toEqual({});
	});

	it('takes silence for an answer only while others do answer', async () => {
		const { check } = await open(MANY);
		await check.turnOn();
		const isLost = () => ask.mock.calls.length > 8;
		ask.mockImplementation(async (url) => {
			slowly();
			if (isLost() || url === urlOf(ids[1])) throw new TypeError();
			return new Response();
		});
		await check.run();
		expect(check.outcome.value).toBe('lost');
		const results = Object.entries(await stored());
		expect(results.length).toBeGreaterThan(3);
		expect(results.length).toBeLessThan(9);
		// The one which was silent before the others answered
		expect(results).toContainEqual([
			ids[1],
			{ state: 'silent', at: expect.any(Number) as number },
		]);
		expect(
			results.filter(
				([, i]) => (i as { state: string }).state === 'silent'
			)
		).toHaveLength(1);
	});

	it('asks once more at the end whether the last silence was that of the page', async () => {
		const { check } = await open(TWO);
		await check.turnOn();
		const tries = { a: 0, b: 0 };
		const later = Promise.withResolvers<void>();
		ask.mockImplementation(async (url) => {
			if (url === TWO.b) {
				if (++tries.b === 1) setTimeout(later.resolve);
				return new Response();
			}
			tries.a++;
			await later.promise;
			throw new TypeError();
		});
		await check.run();
		expect(tries).toEqual({ a: 2, b: 2 });
		expect(check.outcome.value).toBe('done');
		expect(await stored()).toMatchObject({
			a: { state: 'silent' },
			b: { state: 'ok' },
		});
	});

	// One which answers, and more at hosts which stay silent
	const SILENT = {
		a: TWO.a,
		s1: 'https://s.example/1',
		s2: 'https://s.example/2',
		s3: 'https://s.example/3',
	};
	// `a` answers first, then `proof` instead. Two silences are longer than a step.
	function silence(
		proof: (signal: AbortSignal) => Promise<Response>,
		last = SILENT.s3
	) {
		const first = Promise.withResolvers<void>();
		ask.mockImplementation(async (url, { signal }) => {
			if (url === SILENT.a) {
				if (asked().filter((i) => i === url).length > 1)
					return proof(signal!);
				setTimeout(first.resolve);
				return new Response();
			}
			await first.promise;
			if (url === last) return hang(signal);
			vi.setSystemTime(Date.now() + 6_000);
			throw new TypeError();
		});
	}
	const timesOf = (url: string) => asked().filter((i) => i === url).length;

	it('keeps the results of a silent host when a run is cut off there', async () => {
		const { check } = await open(SILENT);
		await check.turnOn();
		silence(async () => new Response());
		const run = check.run();
		await vi.waitFor(async () =>
			expect(await stored()).toMatchObject({
				a: { state: 'ok' },
				s1: { state: 'silent' },
				s2: { state: 'silent' },
			})
		);
		await vi.waitFor(() => expect(asked()).toContain(SILENT.s3));
		// Only in the step with nothing but silence
		expect(timesOf(SILENT.a)).toBe(2);
		check.stop();
		await run;
		expect(check.outcome.value).toBe('stopped');
		expect(Object.keys(await stored()).sort()).toEqual(['a', 's1', 's2']);
	});

	it('keeps no silence while the one which has answered is silent too', async () => {
		const { check } = await open(SILENT);
		await check.turnOn();
		silence(async () => {
			throw new TypeError();
		});
		const run = check.run();
		await vi.waitFor(() => expect(asked()).toContain(SILENT.s3));
		// The question is one address, asked by HEAD and GET
		expect(timesOf(SILENT.a)).toBe(3);
		check.stop();
		await run;
		expect(await stored()).toEqual({
			a: expect.objectContaining({ state: 'ok' }) as object,
		});
	});

	it('does not call an address silent which has answered before', async () => {
		const { check } = await open({ ...SILENT, z: 'https://z.example/' });
		await check.turnOn();
		const later = Promise.withResolvers<void>();
		silence(async () => {
			setTimeout(later.resolve);
			throw new TypeError();
		}, '');
		const others = ask.getMockImplementation()!;
		ask.mockImplementation(async (url, init) => {
			if (url !== 'https://z.example/') return others(url, init);
			await later.promise;
			return new Response();
		});
		await check.run();
		expect(await stored()).toMatchObject({
			a: { state: 'ok' },
			s1: { state: 'silent' },
			z: { state: 'ok' },
		});
	});

	it.each([
		['once at a time, and goes on meanwhile', {}, 2],
		// It would be a second request there
		['not at a host which is busy', { a2: 'https://a.example/2' }, 1],
	])('asks for the connection %s', async (_, more, times) => {
		const { check } = await open({
			...SILENT,
			t1: 'https://t.example/1',
			t2: 'https://t.example/2',
			t3: 'https://t.example/3',
			...more,
		});
		await check.turnOn();
		silence(hang, 'https://a.example/2');
		const run = check.run();
		await vi.waitFor(() => {
			expect(timesOf('https://t.example/3')).toBe(2);
			expect(timesOf(SILENT.a)).toBe(times);
		});
		await new Promise((done) => setTimeout(done, 20));
		expect(timesOf(SILENT.a)).toBe(times);
		check.stop();
		await run;
		expect(check.outcome.value).toBe('stopped');
		expect(Object.keys(await stored())).toEqual(['a']);
	});

	it('does not bring a result back which a change has dropped between two steps', async () => {
		const { check, add } = await open(MANY);
		browser.storage.onChanged.addListener(
			(changes) => void dropResults(changes)
		);
		await check.turnOn();
		const held = Promise.withResolvers<void>();
		ask.mockImplementation(async () => {
			if (ask.mock.calls.length > 8) await held.promise;
			slowly();
			return new Response();
		});
		const run = check.run();
		await vi.waitFor(async () =>
			expect(Object.keys(await stored()).length).toBeGreaterThan(0)
		);
		const [first] = Object.keys(await stored());
		await add({ ...bookmark(first), url: 'https://new.example/' } as never);
		await vi.waitFor(async () =>
			expect(await stored()).not.toHaveProperty(first)
		);
		held.resolve();
		await run;
		expect(check.outcome.value).toBe('done');
		expect(Object.keys(await stored()).sort()).toEqual(
			ids.filter((id) => id !== first)
		);
		expect(check.unchecked.value).toBe(1);
	});

	it('asks what is unchecked first, then the oldest, whatever its host', async () => {
		const { check } = await open({
			new1: 'https://same.example/1',
			old2: 'https://same.example/2',
			old1: 'https://other.example/1',
			new2: 'https://other.example/2',
		});
		await browser.storage.local.set({
			links: {
				old1: { state: 'ok', status: 200, at: 1 },
				old2: { state: 'ok', status: 200, at: 2 },
			},
		});
		await vi.waitFor(() => expect(check.results.value).toHaveLength(2));
		expect(check.oldestAt.value).toBe(1);
		expect(check.checkedAt.value).toBe(2);
		await check.turnOn();
		await check.run();
		expect(asked().slice(0, 2).sort()).toEqual([
			'https://other.example/2',
			'https://same.example/1',
		]);
	});
});
