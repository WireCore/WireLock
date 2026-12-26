import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import packageJson from '../package.json' with { type: 'json' };
import { env, readEnv } from '../src/lib/env.js';
import { buildApp } from '../src/server.js';
import { bearerOf, signUp, userOf } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { inject } from './helpers/http.js';

const ISSUER = 'https://cloud.example.com';
const required = {
	WIRECLOUD_ISSUER: `${ISSUER}/api/auth`,
	WIRECLOUD_CLIENT_ID: 'client',
	WIRECLOUD_CLIENT_SECRET: 'hunter2',
	WIRECLOUD_TOOL_ISSUER: ISSUER,
};
const cloud = { AUTH_MODE: 'wirecloud', ...required };

describe('settings', () => {
	const base = {
		PUBLIC_URL: 'https://lock.example.com',
		DATABASE_URL: 'mysql://user:password@db:3306/wirelock',
		BETTER_AUTH_SECRET: 's'.repeat(32),
	};
	const read = (over: NodeJS.ProcessEnv) =>
		readEnv({ ...base, ...cloud, ...over });

	it('reads them, the issuers exactly as typed', () => {
		expect(
			read({
				WIRECLOUD_ISSUER: `${ISSUER}/api/auth/`,
				WIRECLOUD_TOOL_ISSUER: `${ISSUER}/`,
				WIRECLOUD_APP_URL: 'https://app.example.com/',
				EXTENSION_REDIRECT_URIS:
					'https://a.example.com/wirecloud, https://b.example.com/',
			})
		).toMatchObject({
			...cloud,
			WIRECLOUD_ISSUER: `${ISSUER}/api/auth/`,
			WIRECLOUD_TOOL_ISSUER: `${ISSUER}/`,
			WIRECLOUD_APP_URL: 'https://app.example.com',
			// Compared as they are
			EXTENSION_REDIRECT_URIS: [
				'https://a.example.com/wirecloud',
				'https://b.example.com/',
			],
		});
		expect(read({})).toMatchObject({ EXTENSION_REDIRECT_URIS: [] });
	});

	it.each([
		...Object.keys(required).map((name) => [name, undefined]),
		['AUTH_MODE', 'hunter2'],
		...[
			'PUBLIC_URL',
			'WIRECLOUD_ISSUER',
			'WIRECLOUD_APP_URL',
			'EXTENSION_REDIRECT_URIS',
		].flatMap((name) => [
			[name, 'http://hunter2.example.com'],
			[name, 'http://localhost.example.com'],
			[name, 'ftp://localhost'],
			[name, 'hunter2'],
		]),
		['WIRECLOUD_ISSUER', 'https://user:hunter2@cloud.example.com'],
		['WIRECLOUD_ISSUER', 'https://cloud.example.com/?hunter2'],
		['WIRECLOUD_TOOL_ISSUER', 'hunter2'],
		['WIRECLOUD_TOOL_ISSUER', 'ftp://localhost'],
		['WIRECLOUD_JWKS_URL', 'hunter2'],
		['WIRECLOUD_CLIENT_ID', ' \t'],
		['WIRECLOUD_CLIENT_SECRET', ' '],
		['WIRECLOUD_CLIENT_SECRET', undefined, '/dev/null'],
		['EXTENSION_REDIRECT_URIS', 'https://a.example.com/,http://b.example'],
	])('refuses %s=%s and names only the variable', (name, value, file) => {
		let message = '';
		try {
			read({ [name!]: value, [`${name}_FILE`]: file });
		} catch (error) {
			message = String(error);
		}
		expect(message).toBe(`Error: missing or invalid: ${name}`);
	});

	it.each(['http://localhost:8106', 'http://127.0.0.1:8106'])(
		'takes %s on this device',
		(url) => {
			const local = {
				NODE_ENV: 'production',
				PUBLIC_URL: url,
				WIRECLOUD_ISSUER: url,
				WIRECLOUD_TOOL_ISSUER: url,
				WIRECLOUD_JWKS_URL: `${url}/jwks`,
			};
			expect(read(local)).toMatchObject(local);
		}
	);

	it.each(['WIRECLOUD_JWKS_URL', 'WIRECLOUD_TOOL_ISSUER'])(
		'takes %s by http from another host only in development',
		(name) => {
			const other = { [name]: 'http://cloud:3000' };
			expect(read(other)).toMatchObject(other);
			let message = '';
			try {
				read({ ...other, NODE_ENV: 'production' });
			} catch (error) {
				message = String(error);
			}
			expect(message).toBe(`Error: missing or invalid: ${name}`);
		}
	);

	it('takes a PUBLIC_URL by http on another host in the mode local', () => {
		const PUBLIC_URL = 'http://lock.example.com';
		expect(readEnv({ ...base, PUBLIC_URL }).PUBLIC_URL).toBe(PUBLIC_URL);
	});

	it.each([undefined, 'local'])('ignores them with AUTH_MODE=%s', (mode) => {
		const local = readEnv({
			...base,
			AUTH_MODE: mode,
			WIRECLOUD_ISSUER: 'x',
			WIRECLOUD_JWKS_URL: 'x',
			WIRECLOUD_CLIENT_SECRET_FILE: '/missing',
			EXTENSION_REDIRECT_URIS: 'x',
		});
		expect(local).toEqual({
			...readEnv(base),
			...(mode && { AUTH_MODE: mode }),
		});
	});

	it('names the file of the client secret it cannot read', () => {
		expect(() =>
			read({ WIRECLOUD_CLIENT_SECRET_FILE: '/missing' })
		).toThrow(/^missing or invalid: WIRECLOUD_CLIENT_SECRET_FILE$/);
	});
});

const AUTH_ROUTES = [
	'sign-up/email',
	'sign-in/email',
	'change-password',
	'two-factor/enable',
	'two-factor/disable',
	'two-factor/verify-totp',
	'two-factor/verify-backup-code',
	'email-otp/send-verification-otp',
	'email-otp/verify-email',
	'email-otp/request-password-reset',
	'email-otp/reset-password',
];

describe('without a database', () => {
	afterEach(() => vi.unstubAllEnvs());

	/// Any query would end in 500.
	async function start(over: Record<string, string> = {}) {
		vi.resetModules();
		const closed = 'mysql://nobody:nothing@127.0.0.1:1/x_test';
		const all = { ...cloud, ...over, DATABASE_URL: closed };
		for (const [name, value] of Object.entries(all)) {
			vi.stubEnv(name, value);
		}
		return (await import('../src/server.js')).buildApp();
	}

	it('says how to sign in', async () => {
		const answer = {
			wirelock: 'server',
			version: packageJson.version,
			authMode: 'wirecloud',
			registration: 'closed',
			mail: false,
		};
		const get = async (over?: Record<string, string>) =>
			(
				await (await start(over)).inject('/api/v1/instance')
			).json<unknown>();
		expect(await get()).toEqual(answer);
		expect(
			await get({
				WIRECLOUD_APP_URL: 'https://app.example.com',
				SMTP_HOST: 'mail.example.com',
				SMTP_FROM: 'a@example.com',
			})
		).toEqual({ ...answer, wirecloudUrl: 'https://app.example.com' });
	});

	it('has no accounts and invitations of its own', async () => {
		const app = await start();
		const routes = [
			...AUTH_ROUTES.map((path) => ['POST', `/api/auth/${path}`]),
			['GET', '/api/v1/invites'],
			['POST', '/api/v1/invites'],
			['DELETE', '/api/v1/invites/x'],
		] as const;
		for (const [method, url] of routes) {
			const res = await app.inject({
				method: method as 'GET',
				url,
				headers: { authorization: 'Bearer x.y' },
				...(method === 'POST' && { payload: {} }),
			});
			expect([url, res.statusCode, res.json()]).toEqual([
				url,
				404,
				{ code: 'NF' },
			]);
		}
	});

	it('describes itself to WireCloud', async () => {
		const get = async (over?: Record<string, string>) =>
			(await (await start(over)).inject(DESCRIPTION)).json<unknown>();
		const description = {
			contract_version: 1,
			tool: 'wirelock',
			audience: 'http://localhost:8100',
			role_keys: ['owner', 'admin', 'member'],
			capabilities: { teams: true, events: true, limits: false },
			project_shares: 'tool',
			admin_api: '/wc/v1',
			events: [
				'membership.revoked',
				'membership.role_changed',
				'team.deleted',
				'account.suspended',
				'account.deleted',
				'org.deleted',
				'membership.snapshot',
				'team.member_added',
				'team.member_removed',
				'org.suspended',
				'org.resumed',
			],
			wirecloud_url: null,
		};
		expect(await get()).toEqual(description);
		expect(
			await get({ WIRECLOUD_APP_URL: 'https://app.example.com' })
		).toEqual({ ...description, wirecloud_url: 'https://app.example.com' });
	});
});

const DESCRIPTION = '/.well-known/wirecloud-tool.json';

describe('with a session', () => {
	const original = { ...env };
	let headers: { authorization: string };
	beforeAll(async () => {
		await resetDb();
		headers = bearerOf(await signUp());
	});
	afterEach(() => Object.assign(env, original));

	it('is unchanged in the mode local', async () => {
		expect((await inject({ url: DESCRIPTION })).json()).toEqual({
			code: 'NF',
		});
		const events = await inject({ method: 'POST', url: '/wc/v1/events' });
		expect(events.statusCode).toBe(404);
		const invites = await inject({ url: '/api/v1/invites', headers });
		expect(invites.statusCode).toBe(200);
		for (const path of AUTH_ROUTES) {
			const url = `/api/auth/${path}`;
			const res = await inject({ method: 'POST', url, payload: {} });
			expect([path, res.statusCode]).not.toEqual([path, 404]);
		}
	});

	it('tells who is signed in, and signs out', async () => {
		Object.assign(env, cloud);
		const app = await buildApp();
		const get = async () =>
			(await app.inject({ url: '/api/auth/get-session', headers })).json<{
				user: { email: string };
			} | null>();
		expect((await get())?.user.email).toBe('a@example.com');
		const out = await app.inject({
			method: 'POST',
			url: '/api/auth/sign-out',
			headers,
		});
		expect(out.statusCode).toBe(200);
		expect(await get()).toBeNull();
		expect(await userOf(headers)).toBeUndefined();
	});
});
