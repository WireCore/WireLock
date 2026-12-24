import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import { buildApp } from '../src/server.js';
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

	it('takes bodies up to 4 MB', async () => {
		const app = await buildApp();
		app.post('/echo', () => ({}));
		const post = (payload: string) =>
			app.inject({
				method: 'POST',
				url: '/echo',
				headers: { 'content-type': 'application/json' },
				payload,
			});
		const max = JSON.stringify('x'.repeat(4 * 1024 * 1024 - 2));
		expect((await post(max)).statusCode).toBe(200);
		const large = await post(`${max} `);
		expect(large.statusCode).toBe(413);
		expect(large.json()).toEqual({ code: 'V-IP' });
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
