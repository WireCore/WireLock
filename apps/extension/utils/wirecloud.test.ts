import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { randomId } from '@wirelock/core';
import { bookmark, closePages, openVault } from '../test/pages';
import {
	CloudWindow,
	LOGIN,
	ORIGIN,
	REDIRECT,
	TestServer,
	backWith,
	signIn,
} from '../test/server';
import { keepNull } from '../test/storage';
import { expireToken, loginItem, type Login } from './server';
import { copyAccountId } from './serverArea';
import { statusItem, syncInUse } from './syncRunner';
import { signInWithCloud, startRenewing } from './wirecloud';

let server: TestServer;
let cloud: CloudWindow;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	server = new TestServer();
	cloud = new CloudWindow(server);
	vi.stubGlobal('window', new EventTarget());
	await loginItem.setValue({ origin: ORIGIN, token: null });
});
afterEach(() => {
	closePages();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const local = () => browser.storage.local.get<Record<string, unknown>>(null);
const copy = async () =>
	Object.entries(await local()).filter(([key]) => key.startsWith('srv:wl1:'));
const ended = () =>
	server.calls
		.filter(({ path }) => path === '/api/auth/sign-out')
		.map(({ headers }) => headers.get('authorization'));
const redeemed = () =>
	server.calls.filter(({ path }) => path.endsWith('/wirecloud/token'));
const code = (value: string) => ({ code: value });
// A copy of the account on this device, signed in through WireCloud
async function openCloudVault() {
	await signIn(server);
	const page = await openVault('server');
	const login = (await loginItem.getValue())!;
	await loginItem.setValue({ ...login, cloud: true });
	return page;
}

describe('the window', () => {
	it('brings a session, and nothing else is kept of it', async () => {
		const stored: string[] = [];
		const keep = async () =>
			stored.push(
				JSON.stringify([
					await local(),
					await browser.storage.session.get(null),
				])
			);
		browser.storage.onChanged.addListener(() => void keep());
		cloud.during = keep;
		await signInWithCloud(ORIGIN);
		await keep();
		expect(await loginItem.getValue()).toEqual({
			origin: ORIGIN,
			email: LOGIN.email,
			token: 'token1',
			cloud: true,
		});
		const [{ query, interactive }] = cloud.opened;
		expect(interactive).toBe(true);
		expect([...query.keys()].sort()).toEqual([
			'challenge',
			'redirect_uri',
			'state',
		]);
		expect(query.get('redirect_uri')).toBe(REDIRECT);
		expect(query.get('challenge')).toMatch(/^[\w-]{43}$/);
		expect(query.get('state')).toMatch(/^[\w-]{43}$/);
		const { verifier } = redeemed()[0].body as { verifier: string };
		expect(verifier).toMatch(/^[\w-]{43,128}$/);
		expect(query.toString()).not.toContain(verifier);
		expect(stored.join()).not.toContain(verifier);
		expect(await browser.storage.session.get(null)).toEqual({});
	});

	it('takes new secrets each time', async () => {
		await signInWithCloud(ORIGIN);
		await signInWithCloud(ORIGIN);
		const values = [
			...cloud.opened.flatMap(({ query }) => [
				query.get('state'),
				query.get('challenge'),
			]),
		];
		expect(new Set(values).size).toBe(4);
		await vi.waitFor(() => expect(ended()).toEqual(['Bearer token1']));
	});

	it.each<[string, (query: URLSearchParams) => string]>([
		[
			'another state',
			(query) =>
				cloud.signIn(query).replace(/state=.*/, 'state=another-state'),
		],
		['no state', (query) => cloud.signIn(query).replace(/&state=.*/, '')],
		[
			'another address',
			(query) =>
				cloud.signIn(query).replace(REDIRECT, 'https://evil.example/'),
		],
		[
			'another path',
			(query) => cloud.signIn(query).replace(REDIRECT, `${REDIRECT}x`),
		],
		[
			'an address which only begins like it',
			(query) =>
				cloud
					.signIn(query)
					.replace(REDIRECT, 'https://extension.example.org.evil/'),
		],
		['no code', (query) => backWith(query, {})],
		[
			'a code beside an error',
			(query) => `${cloud.signIn(query)}&error=failed`,
		],
		['nothing', () => undefined as never],
	])('sends no code on after %s', async (_, answer) => {
		cloud.answer = answer;
		await expect(signInWithCloud(ORIGIN)).rejects.toMatchObject({
			name: 'CloudError',
			code: 'failed',
		});
		expect(server.calls).toEqual([]);
		expect((await loginItem.getValue())?.token).toBeNull();
	});

	it.each([
		['no_grant', 'no_grant'],
		['app_not_available', 'app_not_available'],
		['subscription_required', 'subscription_required'],
		['mfa_required', 'mfa_required'],
		['account_suspended', 'account_suspended'],
		['unknown_audience', 'unknown_audience'],
		['email_conflict', 'email_conflict'],
		['access_denied', 'access_denied'],
		['failed', 'failed'],
		['<b>Call 0800</b>', 'failed'],
		['', 'failed'],
		// Not one of the server
		['cancelled', 'failed'],
	])('says why it was refused: %s', async (error, expected) => {
		cloud.answer = (query) => backWith(query, { error });
		await expect(signInWithCloud(ORIGIN)).rejects.toMatchObject({
			code: expected,
			message: expected,
		});
		expect(server.calls).toEqual([]);
	});

	it.each([
		['The user did not approve access.', 'cancelled'],
		['User cancelled or denied access.', 'cancelled'],
		['Authorization page could not be loaded.', 'failed'],
	])('ends without an answer: %s', async (message, expected) => {
		cloud.during = () => Promise.reject(new Error(message));
		await expect(signInWithCloud(ORIGIN)).rejects.toMatchObject(
			code(expected)
		);
		expect(server.calls).toEqual([]);
		expect(await browser.storage.session.get(null)).toEqual({});
	});

	it('fails with a code which does not count any more', async () => {
		cloud.answer = (query) => backWith(query, { code: 'used' });
		await expect(signInWithCloud(ORIGIN)).rejects.toMatchObject({
			name: 'CloudError',
			code: 'failed',
		});
	});

	it('is not opened for a server which is not connected', async () => {
		await expect(
			signInWithCloud('https://other.example.com')
		).rejects.toThrow('Not connected');
		expect(cloud.opened).toEqual([]);
	});

	it.each<[string, Login | null]>([
		['connected elsewhere', { origin: 'https://other.org', token: null }],
		['signed out', null],
	])('leaves no session behind if one has %s', async (_, now) => {
		cloud.during = () => loginItem.setValue(now);
		await expect(signInWithCloud(ORIGIN)).rejects.toThrow('Not connected');
		expect(await loginItem.getValue()).toEqual(now);
		expect(ended()).toEqual(['Bearer token1']);
	});
});

describe('several attempts', () => {
	it('closes the window of the one before, which then does nothing', async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		cloud.during = () => promise;
		const first = signInWithCloud(ORIGIN).catch((error: unknown) => error);
		await vi.waitFor(() => expect(cloud.opened).toHaveLength(1));
		const second = signInWithCloud(ORIGIN);
		expect(await first).toMatchObject(code('cancelled'));
		expect(cloud.closed).toEqual([101]);
		resolve();
		await second;
		expect(redeemed()).toHaveLength(1);
		expect((await loginItem.getValue())?.token).toBe('token1');
	});

	it('ends the session of one which was overtaken in the last moment', async () => {
		let second: Promise<void> | undefined;
		server.after = async ({ path }) => {
			if (!path.endsWith('/wirecloud/token') || second) return;
			second = signInWithCloud(ORIGIN);
			await vi.waitFor(() => expect(cloud.opened).toHaveLength(2));
		};
		await expect(signInWithCloud(ORIGIN)).rejects.toMatchObject(
			code('cancelled')
		);
		await second;
		expect(ended()).toContain('Bearer token1');
		expect((await loginItem.getValue())?.token).toBe('token2');
	});

	it.each(['the window', 'the server'])(
		'does nothing once the user has cancelled: %s',
		async (place) => {
			const stop = new AbortController();
			const { promise } = Promise.withResolvers<void>();
			if (place === 'the window')
				cloud.during = () => {
					stop.abort();
					return promise;
				};
			else
				server.after = ({ path }) => {
					if (path.endsWith('/wirecloud/token')) stop.abort();
				};
			await expect(
				signInWithCloud(ORIGIN, { signal: stop.signal })
			).rejects.toMatchObject(code('cancelled'));
			expect((await loginItem.getValue())?.token).toBeNull();
			expect(ended()).toHaveLength(redeemed().length);
			expect(await browser.storage.session.get(null)).toEqual({});
		}
	);
});

describe('with a copy on this device', () => {
	it('refuses another account, leaves the copy and ends the session', async () => {
		const page = await openCloudVault();
		await page.add(bookmark(randomId()));
		await syncInUse();
		await page.add(bookmark(randomId()));
		await expireToken((await loginItem.getValue())!.token!);
		const before = [await copy(), await loginItem.getValue()];
		const { data } = server.data;
		data.keys = { ...data.keys!, accountId: randomId() };
		await expect(signInWithCloud(ORIGIN)).rejects.toMatchObject(
			code('otherAccount')
		);
		expect([await copy(), await loginItem.getValue()]).toEqual(before);
		expect(ended()).toHaveLength(1);
	});

	it('goes on with the same account under a new address', async () => {
		await openCloudVault();
		await syncInUse();
		await expireToken((await loginItem.getValue())!.token!);
		cloud.email = 'new@example.com';
		await signInWithCloud(ORIGIN);
		expect((await statusItem.getValue()).owner).toBe(
			`new@example.com ${ORIGIN}`
		);
	});

	it('does not tell by the address whose the copy is', async () => {
		await openCloudVault();
		await syncInUse();
		expect((await statusItem.getValue()).owner).toBeDefined();
		await expireToken((await loginItem.getValue())!.token!);
		server.data.data.keys = null;
		await signInWithCloud(ORIGIN);
		// Else an unlocked page would send the vaults there by itself
		expect((await statusItem.getValue()).owner).toBeUndefined();
	});

	it('works on after the session is over, and sends the rest later', async () => {
		const page = await openCloudVault();
		await syncInUse();
		server.expire();
		await page.add(bookmark(randomId()));
		await expect(syncInUse()).rejects.toMatchObject(code('A-UA'));
		expect(await loginItem.getValue()).toMatchObject({
			email: LOGIN.email,
			token: null,
			cloud: true,
		});
		expect(await page.list()).toHaveLength(1);
		expect(await copyAccountId()).toBeDefined();
		expect(server.data.data.items.size).toBe(0);
		await signInWithCloud(ORIGIN);
		await syncInUse();
		expect(server.data.data.items.size).toBe(1);
	});
});

describe('once the session is over', () => {
	const settled = () => new Promise((done) => setTimeout(done, 50));
	const expire = async () =>
		expireToken((await loginItem.getValue())!.token!);

	it('signs in again by itself, without a window', async () => {
		const page = await openCloudVault();
		startRenewing();
		cloud.remembers = true;
		server.expire();
		await page.add(bookmark(randomId()));
		await syncInUse().catch(() => {});
		await vi.waitFor(() => expect(server.data.data.items.size).toBe(1));
		expect(cloud.opened.map(({ interactive }) => interactive)).toEqual([
			false,
		]);
		expect(await loginItem.getValue()).toMatchObject({ cloud: true });
	});

	it('tries once, and never opens a window', async () => {
		await openCloudVault();
		startRenewing();
		server.expire();
		for (let i = 0; i < 3; i++) await syncInUse().catch(() => {});
		await settled();
		expect(cloud.opened.map(({ interactive }) => interactive)).toEqual([
			false,
		]);
		expect((await loginItem.getValue())?.token).toBeNull();
	});

	it.each<[string, () => Promise<unknown>]>([
		['signed out', () => loginItem.setValue(null)],
		[
			'connected again',
			() => loginItem.setValue({ origin: ORIGIN, token: null }),
		],
	])('leaves the user alone who has %s', async (_, leave) => {
		await openCloudVault();
		startRenewing();
		cloud.remembers = true;
		await leave();
		await settled();
		expect(cloud.opened).toEqual([]);

		// Also while the answer is under way
		await loginItem.setValue({
			origin: ORIGIN,
			email: LOGIN.email,
			token: server.token(),
			cloud: true,
		});
		cloud.during = leave;
		await expire();
		const login = async () => loginItem.getValue();
		await vi.waitFor(() => expect(ended().length).toBeGreaterThan(0));
		expect((await login())?.token ?? null).toBeNull();
	});

	it.each<[string, () => void]>([
		['another address', () => (cloud.email = 'b@example.com')],
		['no vaults for the copy', () => (server.data.data.keys = null)],
	])('takes no login without a click with %s', async (_, change) => {
		await openCloudVault();
		// Not the account of the copy in either case
		startRenewing();
		cloud.remembers = true;
		change();
		if (server.data.data.keys) server.data.data.keys.accountId = randomId();
		await expire();
		await vi.waitFor(() => expect(ended()).toHaveLength(1));
		expect((await loginItem.getValue())?.token).toBeNull();
	});

	it('does not disturb an open window', async () => {
		await openCloudVault();
		startRenewing();
		cloud.remembers = true;
		cloud.during = async () => {
			await expire();
			await settled();
		};
		await signInWithCloud(ORIGIN);
		expect(cloud.opened).toHaveLength(1);
	});

	it('does not try in Firefox, nor with a login by password', async () => {
		await openCloudVault();
		vi.stubEnv('BROWSER', 'firefox');
		startRenewing();
		await expire();
		vi.unstubAllEnvs();
		await signIn(server);
		startRenewing();
		await expire();
		await settled();
		expect(cloud.opened).toEqual([]);
	});
});
