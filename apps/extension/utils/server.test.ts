import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { closePages } from '../test/pages';
import { CODE, LOGIN, ORIGIN, TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';
import {
	changeLoginPassword,
	createInvite,
	listInvites,
	readUser,
	removeInvite,
	startTwoFactor,
	stopTwoFactor,
	verifyTwoFactor,
} from './account';
import { loginItem, normalizeAddress, request } from './server';

let server: TestServer;
let asked: string[][];
let removed: string[][];
beforeEach(() => {
	fakeBrowser.reset();
	keepNull();
	server = new TestServer();
	vi.stubGlobal('window', new EventTarget());
	[asked, removed] = [[], []];
	Object.assign(fakeBrowser.permissions, {
		request: async ({ origins }: { origins: string[] }) => {
			asked.push(origins);
			return true;
		},
		remove: async ({ origins }: { origins: string[] }) => {
			removed.push(origins);
			return true;
		},
	});
	vi.resetModules();
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const page = async () => (await import('../composables/useServer')).useServer();
const calls = () => server.calls;
const code = (value: string) => ({ code: value });

describe('an address', () => {
	it.each([
		['lock.example.com', 'https://lock.example.com'],
		['  Lock.Example.com/ ', 'https://lock.example.com'],
		['https://lock.example.com:8443', 'https://lock.example.com:8443'],
		['https://lock.example.com:443', 'https://lock.example.com'],
		['lock.example.com:8443', 'https://lock.example.com:8443'],
		['http://localhost:8100', 'http://localhost:8100'],
		['HTTP://127.0.0.1:8100/', 'http://127.0.0.1:8100'],
		['localhost:8100', 'https://localhost:8100'],
	])('%s', (input, origin) => {
		expect(normalizeAddress(input)).toBe(origin);
	});

	it.each([
		['', 'address'],
		['lock example', 'address'],
		['https://lock.example.com/login', 'address'],
		['https://lock.example.com/?a', 'address'],
		['https://lock.example.com/#a', 'address'],
		['https://me:secret@lock.example.com', 'address'],
		// All sites
		['*', 'address'],
		['https://*.com', 'address'],
		['ftp://lock.example.com', 'address'],
		['javascript:alert(1)', 'address'],
		['file:///etc/passwd', 'address'],
		['http://lock.example.com', 'insecure'],
		['http://localhost.example.com', 'insecure'],
		['http://127.0.0.2', 'insecure'],
	])('refuses %s', (input, expected) => {
		expect(() => normalizeAddress(input)).toThrow(
			expect.objectContaining(code(expected)) as Error
		);
	});
});

describe('connect', () => {
	it('asks first thing, for this host only, and keeps the address', async () => {
		const { connect } = await page();
		const connected = connect('lock.example.com');
		// Still in the click
		expect(asked).toEqual([['https://lock.example.com/*']]);
		expect(server.calls).toEqual([]);
		await expect(connected).resolves.toMatchObject({
			registration: 'invite',
			mail: false,
		});
		expect(await loginItem.getValue()).toEqual({
			origin: ORIGIN,
			token: null,
		});
		expect(removed).toEqual([]);
	});

	it('does nothing without the permission', async () => {
		Object.assign(fakeBrowser.permissions, { request: async () => false });
		const { connect } = await page();
		await expect(connect(ORIGIN)).rejects.toMatchObject(code('denied'));
		expect(server.calls).toEqual([]);
		expect(await loginItem.getValue()).toBeNull();
	});

	it.each([
		['another service', () => Response.json({ name: 'x' }), 'foreign'],
		['a page', () => new Response('<!doctype html>'), 'foreign'],
		['no such page', () => new Response('', { status: 404 }), 'foreign'],
		[
			'another mode',
			() => Response.json({ wirelock: 'server', authMode: 'x' }),
			'foreign',
		],
		[
			'an error',
			() => Response.json({ code: 'IE' }, { status: 500 }),
			'unreachable',
		],
		['a proxy', () => new Response('', { status: 502 }), 'unreachable'],
		// `redirect: 'error'` makes the browser fail
		[
			'a redirect',
			() => {
				throw new TypeError('Failed to fetch');
			},
			'unreachable',
		],
	])('gives the permission back: %s', async (_, answer, expected) => {
		server.intercept = answer;
		const init = vi.spyOn(globalThis, 'fetch');
		const { connect } = await page();
		await expect(connect(ORIGIN)).rejects.toMatchObject(code(expected));
		expect(init.mock.calls[0][1]).toMatchObject({
			credentials: 'omit',
			redirect: 'error',
		});
		expect(removed).toEqual([[`${ORIGIN}/*`]]);
		expect(await loginItem.getValue()).toBeNull();
	});

	it.each<[string, object, boolean]>([
		['with an app', { wirecloudUrl: 'https://cloud.example.com' }, true],
		['without one', {}, true],
		['on this device', { wirecloudUrl: 'http://localhost:8106' }, true],
		['by http', { wirecloudUrl: 'http://cloud.example.com' }, false],
		['by a script', { wirecloudUrl: 'javascript:alert(1)' }, false],
		['with a name', { wirecloudUrl: 'https://a:b@example.com' }, false],
		['with no address', { wirecloudUrl: 1 }, false],
		['open to all', { registration: 'open' }, false],
		['local and closed', { authMode: 'local' }, false],
	])('knows a server with WireCloud: %s', async (_, over, isKnown) => {
		const instance = {
			wirelock: 'server',
			version: '0.3.0',
			authMode: 'wirecloud',
			registration: 'closed',
			mail: false,
			...over,
		};
		server.intercept = () => Response.json(instance);
		const { connect } = await page();
		if (isKnown) await expect(connect(ORIGIN)).resolves.toEqual(instance);
		else
			await expect(connect(ORIGIN)).rejects.toMatchObject(
				code('foreign')
			);
	});

	it('never takes the token along to another address', async () => {
		await signIn(server);
		const { connect } = await page();
		await connect(ORIGIN);
		expect(await loginItem.getValue()).toMatchObject({
			email: LOGIN.email,
			token: 'token1',
		});
		await connect('other.example.com');
		expect(await loginItem.getValue()).toEqual({
			origin: 'https://other.example.com',
			token: null,
		});
		// Ends the session which it leaves, on the old server only
		await vi.waitFor(() => expect(removed).toEqual([[`${ORIGIN}/*`]]));
		expect(
			server.calls
				.filter(({ headers }) => headers.has('authorization'))
				.map(({ origin, path }) => origin + path)
		).toEqual([`${ORIGIN}/api/auth/sign-out`]);
	});

	it('does not mind if the old server is gone', async () => {
		await signIn(server);
		const log = vi.spyOn(console, 'error').mockReturnValue();
		server.after = ({ path }) => {
			if (path.endsWith('sign-out')) throw new TypeError('lost');
		};
		const { connect } = await page();
		await expect(connect('other.example.com')).resolves.toBeDefined();
		await vi.waitFor(() => expect(removed).toEqual([[`${ORIGIN}/*`]]));
		expect(log).toHaveBeenCalledTimes(1);
	});
});

describe('signing in', () => {
	it('keeps the token and the address of the login', async () => {
		const { connect, signIn, start, state } = await page();
		await start();
		expect(state.value).toBe('signedOut');
		await connect(ORIGIN);
		await expect(
			signIn(ORIGIN, LOGIN.email, 'wrong')
		).rejects.toMatchObject(code('INVALID_EMAIL_OR_PASSWORD'));
		expect(state.value).toBe('signedOut');
		await expect(
			signIn(ORIGIN, ` ${LOGIN.email.toUpperCase()}`, LOGIN.password)
		).resolves.toBe('signedIn');
		expect(await loginItem.getValue()).toEqual({
			origin: ORIGIN,
			email: LOGIN.email,
			token: 'token1',
		});
		await vi.waitFor(() => expect(state.value).toBe('connected'));
	});

	it('sends the second step without the old token', async () => {
		await signIn(server);
		server.needsCode = true;
		const { signIn: enter, verifyTotp } = await page();
		await expect(verifyTotp(CODE)).rejects.toThrow('Not signing in');
		await expect(enter(ORIGIN, LOGIN.email, LOGIN.password)).resolves.toBe(
			'code'
		);
		await expect(verifyTotp('000000')).rejects.toMatchObject(
			code('INVALID_CODE')
		);
		await verifyTotp('123 456');
		const last = server.calls.findLast(({ path }) =>
			path.endsWith('two-factor/verify-totp')
		)!;
		expect(last.headers.has('authorization')).toBe(false);
		expect((await loginItem.getValue())?.token).toBe('token2');
		await expect(verifyTotp(CODE)).rejects.toThrow('Not signing in');
	});

	it('sends nothing if another window has connected elsewhere', async () => {
		const server = await page();
		await server.connect('https://other.example.com');
		const { email, password } = LOGIN;
		const { length } = calls();
		for (const attempt of [
			server.signIn(ORIGIN, email, password),
			server.signUp(ORIGIN, email, password),
			server.sendCode(ORIGIN, email),
			server.verifyEmail(ORIGIN, email, CODE),
			server.requestReset(ORIGIN, email),
			server.resetPassword(ORIGIN, email, CODE, password),
		])
			await expect(attempt).rejects.toThrow('Not connected');
		expect(calls()).toHaveLength(length);
	});

	it.each([false, true])(
		'ends the session it replaces, without an answer: %s',
		async (isLost) => {
			await signIn(server);
			server.after = ({ path }) => {
				if (isLost && path.endsWith('sign-out'))
					throw new TypeError('lost');
			};
			const log = vi.spyOn(console, 'error').mockReturnValue();
			const { signIn: enter } = await page();
			await expect(
				enter(ORIGIN, LOGIN.email, LOGIN.password)
			).resolves.toBe('signedIn');
			expect((await loginItem.getValue())?.token).toBe('token2');
			await vi.waitFor(() =>
				expect(
					calls()
						.filter(({ path }) => path.endsWith('sign-out'))
						.map(({ headers }) => headers.get('authorization'))
				).toEqual(['Bearer token1'])
			);
			await vi.waitFor(() =>
				expect(log).toHaveBeenCalledTimes(isLost ? 1 : 0)
			);
		}
	);

	it('keeps the code at the server it was meant for', async () => {
		server.needsCode = true;
		const mine = await page();
		await mine.connect(ORIGIN);
		await mine.signIn(ORIGIN, LOGIN.email, LOGIN.password);
		// Another window
		const elsewhere = { origin: 'https://other.example.com', token: null };
		await loginItem.setValue(elsewhere);
		calls().length = 0;
		await expect(mine.verifyTotp(CODE)).rejects.toThrow('Not connected');
		expect(await loginItem.getValue()).toEqual(elsewhere);
		expect(calls().map(({ origin }) => origin)).not.toContain(
			elsewhere.origin
		);
		// The session it has got is not left behind
		expect(calls().at(-1)!.path).toBe('/api/auth/sign-out');
	});

	it('takes what is no code of an app for a backup code', async () => {
		server.needsCode = true;
		const { connect, signIn, verifyTotp } = await page();
		await connect(ORIGIN);
		await signIn(ORIGIN, LOGIN.email, LOGIN.password);
		await verifyTotp('abcde-fghij').catch(() => {});
		expect(server.calls.at(-1)).toMatchObject({
			path: '/api/auth/two-factor/verify-backup-code',
			body: { code: 'abcde-fghij' },
		});
	});
});

describe('a fresh session', () => {
	it('replaces the token and ends the old one', async () => {
		await signIn(server);
		const { confirmFresh } = await page();
		await expect(confirmFresh(ORIGIN, 'wrong')).rejects.toMatchObject(
			code('INVALID_EMAIL_OR_PASSWORD')
		);
		expect((await loginItem.getValue())?.token).toBe('token1');
		await expect(confirmFresh(ORIGIN, LOGIN.password)).resolves.toBe(
			'done'
		);
		expect((await loginItem.getValue())?.token).toBe('token2');
		const last = server.calls.findLast(({ path }) =>
			path.endsWith('sign-out')
		)!;
		expect(last.headers.get('authorization')).toBe('Bearer token1');
	});

	it('asks for the code and changes nothing until then', async () => {
		await signIn(server);
		server.needsCode = true;
		const { confirmFresh } = await page();
		await expect(confirmFresh(ORIGIN, LOGIN.password)).resolves.toBe(
			'code'
		);
		expect((await loginItem.getValue())?.token).toBe('token1');
		await expect(confirmFresh(ORIGIN, LOGIN.password, CODE)).resolves.toBe(
			'done'
		);
		expect((await loginItem.getValue())?.token).toBe('token2');
	});
});

describe('what is meant for one server', () => {
	const elsewhere = {
		origin: 'https://other.example.com',
		email: LOGIN.email,
		token: 'other',
	};

	it('is not sent to another one', async () => {
		await loginItem.setValue(elsewhere);
		const { confirmFresh } = await page();
		for (const attempt of [
			confirmFresh(ORIGIN, LOGIN.password),
			changeLoginPassword(ORIGIN, LOGIN.password, 'a new password'),
			startTwoFactor(ORIGIN, LOGIN.password),
			verifyTwoFactor(ORIGIN, CODE),
			stopTwoFactor(ORIGIN, LOGIN.password),
			listInvites(ORIGIN),
			createInvite(ORIGIN),
			removeInvite(ORIGIN, 'id'),
		])
			await expect(attempt).rejects.toMatchObject(code('changed'));
		expect(calls()).toEqual([]);
	});

	it('leaves no session behind if the server changes meanwhile', async () => {
		await signIn(server);
		const { confirmFresh } = await page();
		server.after = ({ path }) => {
			if (path.endsWith('sign-in/email'))
				void loginItem.setValue(elsewhere);
		};
		await expect(
			confirmFresh(ORIGIN, LOGIN.password)
		).rejects.toMatchObject(code('changed'));
		expect(await loginItem.getValue()).toEqual(elsewhere);
		const last = calls().at(-1)!;
		expect(last.origin + last.path).toBe(`${ORIGIN}/api/auth/sign-out`);
		expect(last.headers.get('authorization')).toBe('Bearer token2');
	});
});

describe('the user', () => {
	it('is read with role and second factor', async () => {
		await signIn(server);
		server.intercept = () =>
			Response.json({ user: { role: 'admin', twoFactorEnabled: true } });
		await expect(readUser()).resolves.toEqual({
			isAdmin: true,
			hasTwoFactor: true,
		});
		server.intercept = () =>
			Response.json({ user: { role: null, twoFactorEnabled: null } });
		await expect(readUser()).resolves.toEqual({
			isAdmin: false,
			hasTwoFactor: false,
		});
	});

	it('is signed out if the server knows no session', async () => {
		await signIn(server);
		server.intercept = () => Response.json(null);
		await expect(readUser()).rejects.toMatchObject(code('A-UA'));
		expect((await loginItem.getValue())?.token).toBeNull();
	});
});

describe('the token', () => {
	it('is replaced by the one an answer brings', async () => {
		await signIn(server);
		server.intercept = () =>
			Response.json({}, { headers: { 'set-auth-token': 'next' } });
		await request('POST', '/api/auth/change-password', {});
		expect((await loginItem.getValue())?.token).toBe('next');
	});

	it('is replaced also if the address has changed in WireCloud', async () => {
		const login = {
			origin: ORIGIN,
			id: 'person-1',
			email: LOGIN.email,
			cloud: true,
		} as const;
		await loginItem.setValue({ ...login, token: server.token() });
		server.intercept = () =>
			Response.json({}, { headers: { 'set-auth-token': 'next' } });
		server.after = () =>
			loginItem.setValue({
				...login,
				email: 'new@example.com',
				token: 'x',
			});
		await request('GET', '/api/v1/keys/me');
		expect((await loginItem.getValue())?.token).toBe('next');
	});

	it('goes once the server refuses it, but not a newer one', async () => {
		await signIn(server);
		server.expire();
		// Another window has signed in meanwhile
		server.after = () =>
			void loginItem.setValue({
				origin: ORIGIN,
				email: LOGIN.email,
				token: 'newer',
			});
		await expect(request('GET', '/api/v1/invites')).rejects.toMatchObject(
			code('A-UA')
		);
		expect((await loginItem.getValue())?.token).toBe('newer');
		server.after = () => {};
		await expect(request('GET', '/api/v1/invites')).rejects.toMatchObject(
			code('A-UA')
		);
		expect((await loginItem.getValue())?.token).toBeNull();
	});
});
