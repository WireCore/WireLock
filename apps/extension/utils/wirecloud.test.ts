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
	await loginItem.setValue({ ...login, id: cloud.id, cloud: true });
	await syncInUse();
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
			id: 'person-1',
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

	it('lets the person choose the account only if they want to', async () => {
		await signInWithCloud(ORIGIN, { other: true });
		await signInWithCloud(ORIGIN);
		expect(cloud.opened.map(({ query }) => query.get('prompt'))).toEqual([
			'select_account',
			null,
		]);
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

	it('opens no second one in Chrome after the user has closed it', async () => {
		cloud.during = () => {
			// Still listed for a moment
			setTimeout(() => cloud.pages.set(101, 'https://example.com/'), 9);
			throw new Error('The user did not approve access.');
		};
		await expect(signInWithCloud(ORIGIN)).rejects.toMatchObject(
			code('cancelled')
		);
		expect(cloud.opened).toHaveLength(1);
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

	it.each([
		['no id', { id: '' }],
		['no address', { email: '' }],
		['an address with spaces', { email: 'a b@example.com' }],
		['a long address', { email: `${'a'.repeat(320)}@example.com` }],
	])('takes no session for %s', async (_, person) => {
		Object.assign(cloud, person);
		await expect(signInWithCloud(ORIGIN)).rejects.toMatchObject(
			code('invalid')
		);
		expect((await loginItem.getValue())?.token).toBeNull();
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

describe('while the page of an earlier attempt still loads', () => {
	const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
	const failure = (attempt: Promise<void>) =>
		attempt.then(
			() => 'done',
			(error: unknown) => error
		);

	it.each([0, 60])('the last one counts, after %i ms', async (ms) => {
		cloud.loads = (count) => count === 1 && pause(120);
		const first = failure(signInWithCloud(ORIGIN));
		await pause(ms);
		const second = failure(signInWithCloud(ORIGIN));
		expect(await first).toMatchObject(code('cancelled'));
		expect(await second).toBe('done');
		expect((await loginItem.getValue())?.token).toBe('token1');
		expect(redeemed()).toHaveLength(1);
		expect(await browser.storage.session.get(null)).toEqual({});
	});

	it('the last of three counts', async () => {
		cloud.loads = (count) => count === 1 && pause(80);
		const all = [1, 2, 3].map(() => failure(signInWithCloud(ORIGIN)));
		await pause(0);
		const last = failure(signInWithCloud(ORIGIN));
		for (const attempt of all)
			expect(await attempt).toMatchObject(code('cancelled'));
		expect(await last).toBe('done');
		expect(redeemed()).toHaveLength(1);
	});

	it('one after a cancelled one counts', async () => {
		cloud.loads = (count) => count === 1 && pause(80);
		const stop = new AbortController();
		const first = failure(signInWithCloud(ORIGIN, { signal: stop.signal }));
		await vi.waitFor(() => expect(cloud.opened).toHaveLength(1));
		stop.abort();
		const second = failure(signInWithCloud(ORIGIN));
		expect(await first).toMatchObject(code('cancelled'));
		expect(await second).toBe('done');
	});

	it('does not wait for ever', async () => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(50));
		const { promise, resolve } = Promise.withResolvers<void>();
		cloud.loads = () => promise;
		const first = failure(signInWithCloud(ORIGIN));
		await vi.waitFor(() => expect(cloud.opened).toHaveLength(1));
		await expect(signInWithCloud(ORIGIN)).rejects.toMatchObject(
			code('failed')
		);
		expect(await browser.storage.session.get(null)).toEqual({});
		resolve();
		expect(await first).toMatchObject(code('cancelled'));
	});

	it('waits for one whose page is gone', async () => {
		// Nobody hears of it any more, and Chrome still shows its window
		cloud.loads = (count) => count === 1 && pause(80);
		const orphan = failure(
			browser.identity.launchWebAuthFlow({
				url: `${ORIGIN}/api/v1/auth/wirecloud/start?`,
				interactive: true,
			}) as Promise<never>
		);
		cloud.during = () => cloud.opened.length === 1 && new Promise(() => {});
		await signInWithCloud(ORIGIN);
		await orphan;
		expect(cloud.closed).toEqual([101]);
		expect((await loginItem.getValue())?.token).toBe('token1');
	});

	it('goes on after a clash with one whose page is gone, in Firefox', async () => {
		vi.stubEnv('BROWSER', 'firefox');
		cloud.isFirefox = true;
		// Its window comes only after the click
		cloud.loads = (count) => pause([0, 40, 80][count] ?? 0);
		const orphan = failure(
			browser.identity.launchWebAuthFlow({
				url: `${ORIGIN}/api/v1/auth/wirecloud/start?`,
				interactive: true,
			}) as Promise<never>
		);
		cloud.during = () => cloud.opened.length < 3 && new Promise(() => {});
		await signInWithCloud(ORIGIN);
		await orphan;
		expect(cloud.closed).toEqual([101]);
		expect((await loginItem.getValue())?.token).toBe('token1');
	});

	it('a click during the silent attempt brings one session', async () => {
		await openCloudVault();
		startRenewing();
		cloud.remembers = true;
		cloud.loads = (count) => count === 1 && pause(80);
		await expireToken((await loginItem.getValue())!.token!);
		await vi.waitFor(() => expect(cloud.opened).toHaveLength(1));
		await signInWithCloud(ORIGIN);
		await pause(50);
		expect(cloud.opened.map(({ interactive }) => interactive)).toEqual([
			false,
			true,
		]);
		expect(redeemed().length - ended().length).toBe(1);
		expect((await loginItem.getValue())?.token).toEqual(expect.any(String));
	});
});

describe('other windows', () => {
	it('stay open after a sign-in', async () => {
		cloud.during = () => cloud.open(900, 'https://example.com/');
		await signInWithCloud(ORIGIN);
		expect(cloud.closed).toEqual([]);
	});

	it('of the extension stay open, and the right one is closed', async () => {
		const page = browser.runtime.getURL('/popup.html');
		cloud.loads = () => cloud.open(900, page);
		const stop = new AbortController();
		cloud.during = async () => {
			await cloud.open(901, page);
			stop.abort();
			return new Promise(() => {});
		};
		await expect(
			signInWithCloud(ORIGIN, { signal: stop.signal })
		).rejects.toMatchObject(code('cancelled'));
		expect(cloud.closed).toEqual([101]);
	});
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

	it('knows the person by the id, not by the address', async () => {
		await openCloudVault();
		const { owner } = await statusItem.getValue();
		expect(owner).toBe(`person-1 ${ORIGIN}`);
		cloud.email = 'new@example.com';
		await signInWithCloud(ORIGIN);
		await syncInUse();
		expect((await statusItem.getValue()).owner).toBe(owner);
	});

	it('sends the vaults to nobody who has got the address since', async () => {
		const page = await openCloudVault();
		server.data.data.keys = null;
		cloud.id = 'person-2';
		await signInWithCloud(ORIGIN);
		await syncInUse();
		expect((await statusItem.getValue()).keys).toBe('missing');
		const { finishSync } = await import('./afterSync');
		await finishSync({
			accountId: page.auth.accountId.value!,
			userKey: page.auth.userKey.value!,
		});
		expect(server.data.data.keys).toBeNull();
	});

	it('refuses another person who has no vaults yet', async () => {
		const page = await openCloudVault();
		await page.add(bookmark(randomId()));
		await expireToken((await loginItem.getValue())!.token!);
		const before = await local();
		server.data.data.keys = null;
		cloud.id = 'person-2';
		cloud.email = 'b@example.com';
		await expect(signInWithCloud(ORIGIN)).rejects.toMatchObject(
			code('otherAccount')
		);
		expect(await local()).toEqual(before);
		expect(ended()).toHaveLength(1);
	});

	describe('after another address', () => {
		const ELSEWHERE = 'https://other.example.com';
		const goBack = async (...before: string[]) => {
			Object.assign(fakeBrowser.permissions, {
				request: async () => true,
				remove: async () => true,
			});
			const { useServer } = await import('../composables/useServer');
			for (const address of [...before, ORIGIN])
				await useServer().connect(address);
		};

		it.each([
			['none', []],
			['one', [ELSEWHERE]],
			['two', [ELSEWHERE, `${ORIGIN}:8443`]],
		])('knows the person of the copy: %s', async (_, addresses) => {
			await openCloudVault();
			await expireToken((await loginItem.getValue())!.token!);
			const before = await loginItem.getValue();
			await goBack(...addresses);
			expect(await loginItem.getValue()).toEqual(before);
			server.data.data.keys = null;
			cloud.id = 'person-2';
			cloud.email = 'b@example.com';
			await expect(signInWithCloud(ORIGIN)).rejects.toMatchObject(
				code('otherAccount')
			);
			expect(await loginItem.getValue()).toEqual(before);
			cloud.id = 'person-1';
			await signInWithCloud(ORIGIN);
			expect(await loginItem.getValue()).toMatchObject({
				id: 'person-1',
				token: expect.any(String) as string,
			});
		});

		it('knows nobody without a copy', async () => {
			await signInWithCloud(ORIGIN);
			await goBack(ELSEWHERE);
			expect(await loginItem.getValue()).toEqual({
				origin: ORIGIN,
				token: null,
			});
		});

		it('takes a password if the server has turned to own accounts', async () => {
			await openCloudVault();
			await goBack(ELSEWHERE);
			server.authMode = 'local';
			const { useServer } = await import('../composables/useServer');
			await useServer().signIn(ORIGIN, LOGIN.email, LOGIN.password);
			expect(await loginItem.getValue()).toEqual({
				origin: ORIGIN,
				email: LOGIN.email,
				token: expect.any(String) as string,
			});
		});

		it('starts anew with a login by password', async () => {
			await signIn(server);
			await openVault('server');
			await goBack(ELSEWHERE);
			expect(await loginItem.getValue()).toEqual({
				origin: ORIGIN,
				token: null,
			});
		});
	});

	it('takes another person once the copy is gone', async () => {
		await signInWithCloud(ORIGIN);
		cloud.id = 'person-2';
		cloud.email = 'b@example.com';
		await signInWithCloud(ORIGIN);
		expect(await loginItem.getValue()).toMatchObject({ id: 'person-2' });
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
		expect(cloud.opened[0].query.has('prompt')).toBe(false);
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

	it('takes the same person under a new address', async () => {
		await openCloudVault();
		startRenewing();
		cloud.remembers = true;
		cloud.email = 'new@example.com';
		await expire();
		await vi.waitFor(async () =>
			expect(await loginItem.getValue()).toMatchObject({
				id: 'person-1',
				email: 'new@example.com',
				token: expect.any(String) as string,
			})
		);
	});

	it.each<[string, () => void]>([
		// With the address of the first
		['another person', () => (cloud.id = 'person-2')],
		[
			'another person without vaults',
			() => {
				server.data.data.keys = null;
				cloud.id = 'person-2';
				cloud.email = 'b@example.com';
			},
		],
		[
			'another account',
			() => (server.data.data.keys!.accountId = randomId()),
		],
	])('takes no login without a click of %s', async (_, change) => {
		await openCloudVault();
		startRenewing();
		cloud.remembers = true;
		change();
		await expire();
		await vi.waitFor(() => expect(ended()).toHaveLength(1));
		expect((await loginItem.getValue())?.token).toBeNull();
	});

	it.each([
		[9, 0],
		[11, 1],
	])('%i minutes after a page was closed: %i', async (minutes, count) => {
		await openCloudVault();
		startRenewing();
		const at = Date.now() - minutes * 60_000;
		await browser.storage.session.set({
			'srv:attempt': { id: 'x', at },
		});
		await expire();
		await settled();
		expect(cloud.opened).toHaveLength(count);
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
