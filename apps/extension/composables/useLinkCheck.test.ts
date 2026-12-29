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

	// `a` answers, `s` is silent: two silences are longer than a step
	const B = 'https://b.example/';
	const Z = 'https://z.example/';
	const A2 = 'https://a.example/2';
	const T1 = 'https://t.example/1';
	const SILENT = {
		a: TWO.a,
		s1: 'https://s.example/1',
		s2: 'https://s.example/2',
	};
	const S3 = 'https://s.example/3';
	const timesOf = (url: string) => asked().filter((i) => i === url).length;
	const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
	const fail = () => {
		throw new TypeError();
	};
	type Host = (
		time: number,
		signal: AbortSignal
	) => Response | Promise<Response>;
	const once: Host = (time) => (time === 1 ? new Response() : fail());
	// What is not in `hosts` is silent, once the others have had their first turn
	function answer(hosts: Record<string, Host>) {
		let begun: Promise<unknown> | undefined;
		ask.mockImplementation(async (url, { signal }) => {
			begun ??= wait(10);
			if (hosts[url]) return hosts[url](timesOf(url), signal!);
			await begun;
			vi.setSystemTime(Date.now() + 6_000);
			return fail();
		});
	}
	const statesOf = async () =>
		Object.fromEntries(
			Object.entries(await stored()).map(([id, i]) => [
				id,
				(i as { state: string }).state,
			])
		);

	it('keeps the results of a silent host when a run is cut off there', async () => {
		const { check } = await open({ ...SILENT, s3: S3 });
		await check.turnOn();
		answer({
			[TWO.a]: () => new Response(),
			[S3]: (_, signal) => hang(signal),
		});
		const run = check.run();
		await vi.waitFor(async () =>
			expect(await statesOf()).toEqual({
				a: 'ok',
				s1: 'silent',
				s2: 'silent',
			})
		);
		await vi.waitFor(() => expect(asked()).toContain(S3));
		// Only in the step with nothing but silence
		expect(timesOf(TWO.a)).toBe(2);
		check.stop();
		await run;
		expect(check.outcome.value).toBe('stopped');
		expect(Object.keys(await stored()).sort()).toEqual(['a', 's1', 's2']);
	});

	it('never stores the silence before a failed question, also if all answers later', async () => {
		const { check } = await open({ ...SILENT, s3: S3 });
		await check.turnOn();
		// Gone for the first question, which is HEAD and GET
		answer({
			[TWO.a]: (time) =>
				time === 2 || time === 3 ? fail() : new Response(),
		});
		await check.run();
		expect(timesOf(TWO.a)).toBe(4);
		expect(check.outcome.value).toBe('lost');
		expect(await statesOf()).toEqual({ a: 'ok', s3: 'silent' });
	});

	it('loses no silence before anything has answered', async () => {
		const { check } = await open({ ...SILENT, s3: S3 });
		await check.turnOn();
		const later = Promise.withResolvers<void>();
		answer({
			[TWO.a]: () => later.promise.then(() => new Response()),
			[S3]: () => {
				later.resolve();
				return fail();
			},
		});
		await check.run();
		expect(check.outcome.value).toBe('done');
		expect(Object.keys(await stored())).toHaveLength(4);
	});

	it('leaves the older result of an address whose silence proves nothing', async () => {
		const { check } = await open(SILENT);
		const old = { state: 'ok', status: 200, at: 1 };
		await browser.storage.local.set({ links: { s1: old, s2: old } });
		await vi.waitFor(() => expect(check.results.value).toHaveLength(2));
		await check.turnOn();
		answer({ [TWO.a]: once });
		await check.run();
		expect(check.outcome.value).toBe('lost');
		expect(await stored()).toMatchObject({
			a: { state: 'ok' },
			s1: old,
			s2: old,
		});
	});

	it('stores none of those asked in an outage, but the silence after it', async () => {
		const others = [2, 3, 4, 5, 6].map((i) => `https://s${i}.example/`);
		const { check } = await open({
			...{ a: TWO.a, s1: 'https://s1.example/' },
			...Object.fromEntries(others.map((url, i) => [`s${i + 2}`, url])),
			// Asked only after the question, as it is the same host
			a2: A2,
		});
		await check.turnOn();
		answer({
			[TWO.a]: async (time) => {
				// A step of its own, so that `s1` ends one with silence only
				if (time === 1) vi.setSystemTime(Date.now() + 11_000);
				if (time !== 2 && time !== 3) return new Response();
				await wait(50);
				return fail();
			},
			// They end during the question which `s1` starts
			...Object.fromEntries(
				others.map((url) => [url, () => wait(20).then(fail)])
			),
		});
		await check.run();
		expect(timesOf(TWO.a)).toBe(4);
		expect(check.outcome.value).toBe('lost');
		expect(await statesOf()).toEqual({ a: 'ok', a2: 'silent' });
	});

	it.each(['during', 'after'])(
		'stores no silence which was asked before a failed question and ends %s it',
		async (when) => {
			const { check } = await open({ ...SILENT, t1: T1, z: Z });
			await check.turnOn();
			const [question, silence, back] = [1, 2, 3].map(() =>
				Promise.withResolvers<void>()
			);
			answer({
				[TWO.a]: async (time) => {
					if (time === 2) await question.promise;
					return once(time, undefined as never);
				},
				[T1]: () => silence.promise.then(fail),
				[Z]: () => back.promise.then(() => new Response()),
			});
			const run = check.run();
			await vi.waitFor(() => expect(timesOf(TWO.a)).toBe(2));
			const end = async () => {
				silence.resolve();
				await vi.waitFor(() =>
					expect(check.progress.value?.done).toBe(4)
				);
			};
			if (when === 'during') await end();
			question.resolve();
			await vi.waitFor(() => expect(timesOf(TWO.a)).toBe(3));
			await wait(10);
			if (when === 'after') await end();
			back.resolve();
			await run;
			expect(check.outcome.value).toBe('lost');
			// `z` was asked before it too, but has answered
			expect(await statesOf()).toEqual({ a: 'ok', z: 'ok' });
		}
	);

	// Answers after the others, so that it is asked first
	const last =
		(host: Host): Host =>
		async (time, signal) => {
			if (time === 1) await wait(3);
			return host(time, signal);
		};

	it('asks a second host when the last one has closed itself', async () => {
		const { check } = await open({ ...SILENT, b: B });
		await check.turnOn();
		answer({ [TWO.a]: last(once), [B]: () => new Response() });
		await check.run();
		expect(timesOf(TWO.a)).toBe(3);
		expect(timesOf(B)).toBe(2);
		expect(check.outcome.value).toBe('done');
		expect(await statesOf()).toEqual({
			a: 'ok',
			b: 'ok',
			s1: 'silent',
			s2: 'silent',
		});
	});

	it.each([
		['the only host', {}, 0],
		['the first of two hosts, and leaves out the second', { b: B }, 1],
	])(
		'decides nothing once another one has answered: %s',
		async (_, more, times) => {
			const { check } = await open({ ...SILENT, ...more, z: Z });
			await check.turnOn();
			const [question, back] = [1, 2].map(() =>
				Promise.withResolvers<void>()
			);
			answer({
				[TWO.a]: last(async (time) => {
					if (time === 2) await question.promise;
					return time === 1 ? new Response() : fail();
				}),
				[B]: () => new Response(),
				[Z]: () => back.promise.then(() => new Response()),
			});
			const run = check.run();
			await vi.waitFor(() => expect(timesOf(TWO.a)).toBe(2));
			back.resolve();
			await vi.waitFor(async () =>
				expect(await statesOf()).toHaveProperty('s2', 'silent')
			);
			question.resolve();
			await run;
			expect(timesOf(B)).toBe(times);
			expect(check.outcome.value).toBe('done');
		}
	);

	it('decides nothing while one of the two hosts is busy', async () => {
		const b2 = 'https://b.example/2';
		const { check } = await open({ ...SILENT, s3: S3, b: B, b2 });
		await check.turnOn();
		const later = Promise.withResolvers<void>();
		answer({
			[TWO.a]: last(once),
			[B]: () => new Response(),
			[b2]: () => later.promise.then(() => new Response()),
			[S3]: (_, signal) => hang(signal),
		});
		const run = check.run();
		await vi.waitFor(() => expect(asked()).toContain(S3));
		expect(timesOf(TWO.a)).toBe(3);
		expect(timesOf(B)).toBe(1);
		expect(await statesOf()).toEqual({ a: 'ok', b: 'ok' });
		vi.setSystemTime(Date.now() + 10_000);
		later.resolve();
		await vi.waitFor(async () =>
			expect(await statesOf()).toEqual({
				...{ a: 'ok', b: 'ok', b2: 'ok' },
				...{ s1: 'silent', s2: 'silent' },
			})
		);
		check.stop();
		await run;
	});

	it('asks as soon as the host is free, not a step later', async () => {
		const { check } = await open({ ...SILENT, s3: S3, a2: A2 });
		await check.turnOn();
		const later = Promise.withResolvers<void>();
		answer({
			[TWO.a]: () => new Response(),
			[A2]: () => later.promise.then(fail),
			[S3]: (_, signal) => hang(signal),
		});
		const run = check.run();
		await vi.waitFor(() => expect(asked()).toContain(S3));
		// It would have been a second request there
		expect(timesOf(TWO.a)).toBe(1);
		later.resolve();
		await vi.waitFor(async () =>
			expect(await statesOf()).toEqual({
				...{ a: 'ok', a2: 'silent' },
				...{ s1: 'silent', s2: 'silent' },
			})
		);
		expect(timesOf(TWO.a)).toBe(2);
		check.stop();
		await run;
	});

	it('asks one question at a time, and goes on with the others meanwhile', async () => {
		const { check } = await open({
			...{ ...SILENT, b: B, t1: T1 },
			t2: 'https://t.example/2',
			t3: 'https://t.example/3',
			t4: 'https://t.example/4',
		});
		await check.turnOn();
		answer({
			[TWO.a]: last((time, signal) =>
				time === 1 ? new Response() : hang(signal)
			),
			[B]: () => new Response(),
		});
		const run = check.run();
		await vi.waitFor(() => expect(check.progress.value?.done).toBe(8));
		await wait(20);
		expect(timesOf(TWO.a)).toBe(2);
		expect(timesOf(B)).toBe(1);
		check.stop();
		await run;
		expect(check.outcome.value).toBe('stopped');
		expect(await statesOf()).toEqual({ a: 'ok', b: 'ok' });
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
