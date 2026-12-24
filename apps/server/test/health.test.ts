import { expect, it, vi } from 'vitest';
import { inject } from './helpers/http.js';

it('answers 200 with the database', async () => {
	const res = await inject({ url: '/health' });
	expect(res.statusCode).toBe(200);
	expect(res.json()).toEqual({ status: 'ok' });
});

it('answers 503 without the database', async () => {
	vi.resetModules();
	vi.stubEnv('DATABASE_URL', 'mysql://nobody:nothing@127.0.0.1:1/x_test');
	const { buildApp } = await import('../src/server.js');
	const res = await (await buildApp()).inject({ url: '/health' });
	expect(res.statusCode).toBe(503);
	expect(res.json()).toEqual({ status: 'error' });
	vi.unstubAllEnvs();
});
