import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import { buildApp } from '../src/server.js';
import { auth } from '../src/lib/auth.js';
import { totp } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

const original = { ...env };
afterEach(() => Object.assign(env, original));

async function withLog() {
	const lines: string[] = [];
	const app = await buildApp({ log: { write: (l) => lines.push(l) } });
	return { app, log: () => lines.join('') };
}

describe('log', () => {
	it('holds neither the address nor a token of a sign-in', async () => {
		const { app, log } = await withLog();
		const headers = {
			authorization: 'Bearer secret-1',
			'x-two-factor-token': 'secret-2',
			cookie: 'session=secret-3',
		};
		await app.inject({
			method: 'POST',
			url: '/api/auth/sign-in/email?email=a@example.com&token=secret-4',
			headers,
			payload: { email: 'a@example.com', password: 'secret-5' },
		});
		app.log.info({ headers, request: { headers } }, 'a careless line');
		expect(log()).toContain('"url":"/api/auth/sign-in/email"');
		expect(log()).toContain('a careless line');
		expect(log()).not.toMatch(/secret-|example\.com/);
	});

	it('holds no address, password, code or token of an account', async () => {
		await resetDb();
		const { app, log } = await withLog();
		// Also what bypasses the log
		const printed: unknown[] = [];
		for (const stream of [process.stdout, process.stderr]) {
			vi.spyOn(stream, 'write').mockImplementation((text) => {
				printed.push(text);
				return true;
			});
		}
		for (const name of ['log', 'info', 'warn', 'error'] as const) {
			vi.spyOn(console, name).mockImplementation((...args: unknown[]) => {
				printed.push(...args);
			});
		}
		const secrets = new Set(['example.com', 'password 1', 'password 2']);
		const post = async (
			path: string,
			payload: object,
			headers: Record<string, string> = {}
		) => {
			const res = await app.inject({
				method: 'POST',
				url: `/api/auth/${path}`,
				payload,
				headers,
			});
			for (const name of ['set-auth-token', 'set-two-factor-token']) {
				const token = res.headers[name];
				if (typeof token !== 'string') continue;
				secrets.add(token);
				secrets.add(token.split('.')[0]!);
			}
			return res;
		};
		const email = 'a@example.com';
		const password = 'login password 1';
		const bearer = (res: Awaited<ReturnType<typeof post>>) => ({
			authorization: `Bearer ${String(res.headers['set-auth-token'])}`,
		});
		const up = await post('sign-up/email', { email, password });
		await post('sign-up/email', { email, password });
		await post('sign-in/email', { email, password: 'wrong password 2' });
		await post('sign-in/email', { email: `b${email}`, password });
		const on = (
			await post('two-factor/enable', { password }, bearer(up))
		).json<{ totpURI: string; backupCodes: string[] }>();
		secrets.add(new URL(on.totpURI).searchParams.get('secret')!);
		secrets.add(on.backupCodes[0]!);
		const code = totp(on.totpURI);
		secrets.add(code);
		await post('two-factor/verify-totp', { code }, bearer(up));
		const first = await post('sign-in/email', { email, password });
		const challenge = {
			'x-two-factor-token': String(first.headers['set-two-factor-token']),
		};
		await post('two-factor/verify-totp', { code: '000000' }, challenge);
		await post(
			'two-factor/verify-backup-code',
			{ code: on.backupCodes[0] },
			challenge
		);
		await post('email-otp/request-password-reset', { email });
		const otp = await auth.api.createVerificationOTP({
			body: { email, type: 'forget-password' },
		});
		secrets.add(otp);
		const reset = { email, password: 'login password 2' };
		await post('email-otp/reset-password', { ...reset, otp: 'x' });
		const done = await post('email-otp/reset-password', { ...reset, otp });
		expect(done.statusCode).toBe(200);
		// A failure inside better-auth, once in a route and once in the look
		// at the session: logged, without the values of the query.
		await prisma.$executeRaw`ALTER TABLE Session RENAME TO Session_`;
		try {
			const failed = await post('sign-in/email', reset);
			expect(failed.json()).toEqual({ code: 'IE' });
			const session = await app.inject({
				url: '/api/v1/invites',
				headers: bearer(up),
			});
			expect(session.statusCode).toBe(500);
			expect(session.json()).toEqual({ code: 'IE' });
		} finally {
			await prisma.$executeRaw`ALTER TABLE Session_ RENAME TO Session`;
		}
		vi.restoreAllMocks();
		expect(log().match(/"driverCode":"1146"/g)?.length).toBeGreaterThan(1);
		expect(printed).toEqual([]);
		// The numbers of the log could contain the six digits by chance.
		const text = log().replace(/"(time|responseTime)":[\d.]+/g, '');
		for (const secret of secrets) expect(text).not.toContain(secret);
	});

	it('holds no values of a failed query', async () => {
		await resetDb();
		const { app, log } = await withLog();
		const data = { id: 'u', name: 'u', email: 'a@example.com' };
		app.get('/fail', async () => await prisma.user.create({ data }));
		expect((await app.inject('/fail')).statusCode).toBe(200);
		const res = await app.inject('/fail');
		expect(res.statusCode).toBe(500);
		expect(res.json()).toEqual({ code: 'IE' });
		expect(log()).toContain('P2002');
		expect(log()).toContain('"driverCode":"1062"');
		expect(log()).toMatch(/server\.test\.ts/);
		expect(log()).not.toContain('example.com');
	});
});

describe('errors', () => {
	it('answers unknown routes and bad addresses with a code', async () => {
		const app = await buildApp();
		const missing = await app.inject('/nothing');
		expect(missing.statusCode).toBe(404);
		expect(missing.json()).toEqual({ code: 'NF' });
		const bad = await app.inject('/%zz');
		expect(bad.statusCode).toBe(400);
		expect(bad.json()).toEqual({ code: 'V-IP' });
	});

	it('takes bodies up to 64 KiB', async () => {
		const app = await buildApp();
		app.post('/echo', () => ({}));
		const post = (payload: string) =>
			app.inject({
				method: 'POST',
				url: '/echo',
				headers: { 'content-type': 'application/json' },
				payload,
			});
		const max = JSON.stringify('x'.repeat(64 * 1024 - 2));
		expect((await post(max)).statusCode).toBe(200);
		const large = await post(`${max} `);
		expect(large.statusCode).toBe(413);
		expect(large.json()).toEqual({ code: 'V-IP' });
		// The routes for signing in take less.
		const auth = await app.inject({
			method: 'POST',
			url: '/api/auth/sign-in/email',
			payload: { email: 'a@example.com', password: 'x'.repeat(17_000) },
		});
		expect([auth.statusCode, auth.json()]).toEqual([413, { code: 'V-IP' }]);
		const broken = await post('{');
		expect(broken.statusCode).toBe(400);
		expect(broken.json()).toEqual({ code: 'V-IP' });
	});
});

it('sends security headers', async () => {
	const res = await (await buildApp()).inject('/api/v1/instance');
	expect(res.headers['x-content-type-options']).toBe('nosniff');
	expect(res.headers['content-security-policy']).toBeDefined();
});

describe('rate limit', () => {
	const from = (app: FastifyInstance, remoteAddress: string, url: string) =>
		app.inject({ url, remoteAddress });

	it('allows 300 requests per minute and address', async () => {
		const app = await buildApp();
		app.get('/', () => ({}));
		for (let i = 0; i < 150; i++) {
			expect((await from(app, '10.0.0.1', '/')).statusCode).toBe(200);
			expect((await from(app, '10.0.0.1', '/no')).statusCode).toBe(404);
		}
		for (const url of ['/', '/no']) {
			const res = await from(app, '10.0.0.1', url);
			expect(res.statusCode).toBe(429);
			expect(res.json()).toEqual({ code: 'RL' });
			expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
		}
		expect((await from(app, '10.0.0.2', '/')).statusCode).toBe(200);
	});

	it.each<[typeof env.TRUST_PROXY, string]>([
		[false, '10.0.0.1'],
		[1, '10.0.0.3'],
		[2, '10.0.0.2'],
		[['10.0.0.1'], '10.0.0.3'],
	])('with TRUST_PROXY=%s the client is %s', async (trust, client) => {
		env.TRUST_PROXY = trust;
		const app = await buildApp();
		app.get('/ip', (request) => ({ ip: request.ip }));
		const res = await app.inject({
			url: '/ip',
			remoteAddress: '10.0.0.1',
			headers: { 'x-forwarded-for': '10.0.0.2, 10.0.0.3' },
		});
		expect(res.json()).toEqual({ ip: client });
	});
});
