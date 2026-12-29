import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	canCheck,
	checkUrl,
	dropResults,
	isPublic,
	linksItem,
} from './linkCheck';

const URL = 'https://example.com/page';
const answer = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const calls = () => answer.mock.calls.map(([, { method }]) => method);
const status = (value: number) =>
	Promise.resolve(new Response(null, { status: value }));
const nothing = () => Promise.reject(new TypeError('Failed to fetch'));
const check = (url = URL) => checkUrl(url, new AbortController().signal);

beforeEach(() => {
	fakeBrowser.reset();
	answer.mockReset();
	vi.stubGlobal('fetch', answer);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it.each([
	'https://example.com',
	'http://example.com:8443/a?b#c',
	'https://user:secret@example.com',
	'https://localhost.example.com',
	'https://8.8.8.8',
	'https://100.128.0.1',
	'https://172.32.0.1',
	'https://[2606:4700::1111]/',
	'https://notfritz.box',
	'https://plan.example',
])('is public: %s', (url) => expect(isPublic(url)).toBe(true));

it.each([
	'http://localhost:3000',
	'http://LOCALHOST.',
	'http://app.localhost',
	'http://router/',
	'http://printer.local',
	'http://printer.local./',
	'http://wiki.internal',
	'http://nas.home.arpa',
	'http://nas.lan',
	'http://fritz.box',
	'http://nas.fritz.box./',
	'http://127.0.0.1',
	'http://127.1',
	'http://0x7f.1',
	'http://2130706433',
	'http://0.0.0.0',
	'http://10.0.0.1',
	'http://100.64.0.1',
	'http://169.254.1.1',
	'http://172.16.0.1',
	'http://172.31.255.255',
	'http://192.168.178.1',
	'http://255.255.255.255',
	'http://[::]',
	'http://[::1]',
	'http://[fd00::1]',
	'http://[fe80::1]',
	'http://[::ffff:192.168.0.1]',
	'ftp://example.com',
	'file:///etc/hosts',
	'chrome://settings',
	'no address',
])('is not public: %s', (url) => expect(isPublic(url)).toBe(false));

describe('what the browser closes to extensions is not checked', () => {
	const CHROME = [
		'https://chromewebstore.google.com/detail/abc',
		'https://chrome.google.com/webstore/detail/abc',
		'https://www.chrome.google.com./',
	];
	const FIREFOX = [
		'accounts-static.cdn.mozilla.net',
		'accounts.firefox.com',
		'addons.cdn.mozilla.net',
		'addons.mozilla.org',
		'api.accounts.firefox.com',
		'content.cdn.mozilla.net',
		'discovery.addons.mozilla.org',
		'oauth.accounts.firefox.com',
		'profile.accounts.firefox.com',
		'support.mozilla.org',
		'sync.services.mozilla.com',
	].map((host) => `https://${host}/page`);
	const OTHERS = [
		'https://www.google.com/chrome',
		'https://notchrome.google.com',
		'https://chrome.google.com.example.org',
		'https://www.mozilla.org',
		'https://new.addons.mozilla.org',
	];
	it.each([
		['Chrome', 'true', CHROME, FIREFOX],
		['Firefox', '', FIREFOX, CHROME],
	])('in %s', (_, isChrome, closed, open) => {
		vi.stubEnv('CHROME', isChrome);
		expect(closed.filter(canCheck)).toEqual([]);
		for (const url of [...open, ...OTHERS]) expect(url).toSatisfy(canCheck);
		expect(canCheck('http://router/')).toBe(false);
	});
});

describe('checkUrl', () => {
	it('asks for the head only, with nothing which names the user', async () => {
		answer.mockImplementation(() => status(200));
		expect(
			await check('https://user:secret@example.com/page#part')
		).toEqual({ state: 'ok', status: 200 });
		expect(answer).toHaveBeenCalledExactlyOnceWith(
			URL,
			expect.objectContaining({
				method: 'HEAD',
				mode: 'same-origin',
				credentials: 'omit',
				referrerPolicy: 'no-referrer',
				cache: 'no-store',
				redirect: 'follow',
			})
		);
	});

	it.each([401, 403, 429, 500, 503])('%i is an answer', async (code) => {
		answer.mockImplementation(() => status(code));
		expect(await check()).toEqual({ state: 'ok', status: code });
		expect(calls()).toEqual(['HEAD']);
	});

	it.each([404, 410])('%i is gone, once GET says so too', async (code) => {
		answer.mockImplementation(() => status(code));
		expect(await check()).toEqual({ state: 'gone', status: code });
		expect(calls()).toEqual(['HEAD', 'GET']);
	});

	it.each([404, 405, 410, 501])(
		'asks again with GET after %i',
		async (code) => {
			answer.mockImplementationOnce(() => status(code));
			answer.mockImplementationOnce(() => status(200));
			expect(await check()).toEqual({ state: 'ok', status: 200 });
			expect(calls()).toEqual(['HEAD', 'GET']);
		}
	);

	it('is silent only after two tries', async () => {
		answer.mockImplementation(nothing);
		expect(await check()).toEqual({ state: 'silent' });
		expect(calls()).toEqual(['HEAD', 'GET']);
		answer.mockImplementationOnce(nothing);
		answer.mockImplementationOnce(() => status(200));
		expect(await check()).toEqual({ state: 'ok', status: 200 });
	});

	it('ends an endless answer without reading it', async () => {
		const pull = vi.fn();
		let signal: AbortSignal | undefined;
		answer.mockImplementationOnce(() => status(405));
		answer.mockImplementationOnce(async (_, init) => {
			signal = init.signal!;
			// Without a queue `pull` is called for a reader only
			return new Response(
				new ReadableStream({ pull }, { highWaterMark: 0 })
			);
		});
		expect(await check()).toEqual({ state: 'ok', status: 200 });
		expect(signal!.aborted).toBe(true);
		expect(pull).not.toHaveBeenCalled();
	});

	it('waits 15 seconds for each request', async () => {
		const timeout = vi
			.spyOn(AbortSignal, 'timeout')
			.mockImplementation(() => AbortSignal.abort());
		answer.mockImplementation(async (_, { signal }) => {
			signal!.throwIfAborted();
			return new Response();
		});
		expect(await check()).toEqual({ state: 'silent' });
		expect(timeout.mock.calls).toEqual([[15_000], [15_000]]);
	});

	it('gives up when it is stopped, without a second try', async () => {
		const stop = new AbortController();
		answer.mockImplementation(async () => {
			stop.abort();
			return nothing();
		});
		await expect(checkUrl(URL, stop.signal)).rejects.toThrow();
		expect(calls()).toEqual(['HEAD']);
	});
});

describe('dropResults', () => {
	const at = 1;
	const record = (d: string, t?: number) => ({ v: 'v', k: 'k', d, t });

	beforeEach(() =>
		linksItem.setValue({
			a: { state: 'ok', status: 200, at },
			b: { state: 'gone', status: 404, at },
		})
	);
	const left = async () => Object.keys(await linksItem.getValue());

	it.each(['wl1:item:a', 'srv:wl1:item:a'])(
		'drops that of a changed or deleted entry: %s',
		async (key) => {
			await dropResults({
				[key]: { oldValue: record('1'), newValue: record('2') },
			});
			expect(await left()).toEqual(['b']);
			// The server area writes `null` first
			const gone = key.replace(/a$/, 'b');
			await dropResults({
				[gone]: { oldValue: record('1'), newValue: null },
			});
			expect(await left()).toEqual([]);
		}
	);

	it('keeps it while only the time of the trash is another one', async () => {
		await dropResults({
			'wl1:item:a': { oldValue: record('1'), newValue: record('1', 5) },
			'srv:mark:wl1:item:b': { oldValue: { base: null } },
			'wl1:vault:b': { oldValue: { name: '1' }, newValue: { name: '2' } },
		});
		expect(await left()).toEqual(['a', 'b']);
	});
});
