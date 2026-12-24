import { afterEach, describe, expect, it, vi } from 'vitest';
import { inject } from './helpers/http.js';

it('answers 200 with the database', async () => {
	const res = await inject({ url: '/health' });
	expect(res.statusCode).toBe(200);
	expect(res.json()).toEqual({ status: 'ok' });
});

describe('without the database', { timeout: 30_000 }, () => {
	afterEach(() => vi.unstubAllEnvs());

	const CLOSED = 'mysql://nobody:nothing@127.0.0.1:1/x_test';

	async function get(url: string, database = CLOSED) {
		vi.resetModules();
		vi.stubEnv('DATABASE_URL', database);
		const { buildApp } = await import('../src/server.js');
		const lines: string[] = [];
		const app = await buildApp({ log: { write: (l) => lines.push(l) } });
		const start = Date.now();
		const res = await app.inject(url);
		return { res, ms: Date.now() - start, log: lines.join('') };
	}

	it('logs the number of a refused password, not the user', async () => {
		const url = new URL(process.env.DATABASE_URL!);
		url.password = 'nothing';
		const { res, log } = await get('/health', url.href);
		expect(res.statusCode).toBe(503);
		expect(log).toContain('"driverCode":"1045"');
		expect(log).not.toContain('Access denied');
	});

	it.each([
		['/health', 503, { status: 'error' }],
		['/api/v1/instance', 500, { code: 'IE' }],
	])('%s answers %i soon and logs why', async (url, status, body) => {
		const { res, ms, log } = await get(url);
		expect(res.statusCode).toBe(status);
		expect(res.json()).toEqual(body);
		expect(ms).toBeLessThan(6_000);
		expect(log).toContain('"driverCode":"ECONNREFUSED"');
		expect(log).not.toMatch(/nobody|nothing|127\.0\.0\.1:1/);
	});
});
