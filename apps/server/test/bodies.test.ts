import type { FastifyInstance } from 'fastify';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import { buildApp } from '../src/server.js';
import { resetDb } from './helpers/db.js';
import {
	base64,
	call,
	newMember,
	newOrg,
	proof,
	result,
	wrap,
	type Member,
} from './helpers/orgs.js';
import { id, item, newUser, sealed, send } from './helpers/sync.js';
import vectors from '../../../packages/core/test/vectors/vectors.json' with { type: 'json' };

/// Every route of every app that is built here
const routes = vi.hoisted(() => [] as { method: string; url: string }[]);
vi.mock('fastify', async (load) => {
	const real = await load<typeof import('fastify')>();
	return {
		...real,
		default: (options: object) => {
			const app = real.default(options) as unknown as FastifyInstance;
			app.addHook('onRoute', ({ method, url }) => {
				for (const one of [method].flat())
					routes.push({ method: one, url });
			});
			return app;
		},
	};
});

const KIB = 1024;
const LIMIT = 1_000;
const { AUTH_MODE } = env;
let app: FastifyInstance | undefined;
afterEach(async () => {
	Object.assign(env, { AUTH_MODE });
	app?.server.closeAllConnections();
	await app?.close();
	app = undefined;
});

async function listen(): Promise<number> {
	app = await buildApp({ requestMs: LIMIT });
	app.get('/slow', async () => {
		await new Promise((resolve) => setTimeout(resolve, 2 * LIMIT));
		return {};
	});
	await app.listen({ port: 0, host: '127.0.0.1' });
	return (app.server.address() as AddressInfo).port;
}

/// Announces a body of `length`, sends only its first character and tells the status of the
/// answer, or that the connection ended without one, and after how long.
const open = (
	port: number,
	{ method, url }: { method: string; url: string },
	length: number,
	headers: Record<string, string> = {}
) =>
	new Promise<{ status: number | undefined; ms: number }>((resolve) => {
		const start = Date.now();
		const end = (status?: number) =>
			resolve({ status, ms: Date.now() - start });
		const sent = request({
			...{ host: '127.0.0.1', port, method, agent: false },
			path: url.replace(/:\w+/g, 'x'),
			headers: {
				'content-type': 'application/json',
				'content-length': length,
				...headers,
			},
		});
		sent.on('response', ({ statusCode }) => {
			end(statusCode);
			sent.destroy();
		});
		sent.on('error', () => end());
		sent.write('{');
	});

describe('a body that does not come', () => {
	it('ends the connection, but no request whose handler takes long', async () => {
		const port = await listen();
		const url = '/api/v1/service/session';
		const stalled = await open(port, { method: 'POST', url }, 1_000);
		expect([408, undefined]).toContain(stalled.status);
		expect(stalled.ms).toBeGreaterThan(LIMIT / 2);
		expect(stalled.ms).toBeLessThan(5 * LIMIT);
		const slow = await fetch(`http://127.0.0.1:${port}/slow`);
		expect(slow.status).toBe(200);
	});

	it.each([undefined, 'wirecloud' as const])(
		'is held only up to 64 KiB for whoever is not signed in: %s',
		async (mode) => {
			Object.assign(env, { AUTH_MODE: mode });
			routes.length = 0;
			const port = await listen();
			const all = routes.filter(
				({ method }) => !['GET', 'HEAD'].includes(method)
			);
			expect(all.length).toBeGreaterThan(40);
			const answers = await Promise.all(
				all.map(async (route) => ({
					...route,
					...(await open(port, route, 64 * KIB + 1)),
				}))
			);
			expect(
				answers.filter(
					({ status, ms }) =>
						![401, 413].includes(status!) || ms > LIMIT / 2
				)
			).toEqual([]);
		}
	);
});

/// The largest bodies that a client can have a reason to send, with room for longer numbers
describe('takes the largest honest body of', () => {
	let org: string;
	let ann: Member;
	beforeEach(async () => {
		await resetDb();
		org = await newOrg();
		ann = await newMember('ann', org, 'owner');
	});

	const many = <T>(count: number, one: (n: number) => T): T[] =>
		Array.from({ length: count }, (_, n) => one(n));
	const uuid = () => crypto.randomUUID();
	/// 60 characters of four bytes
	const NAME = sealed('x'.repeat(260));
	const MAX = Number.MAX_SAFE_INTEGER;
	const { publicKey } = vectors.account.record;
	const from = publicKey;
	const sent = () => ({ keyId: 1_000, from, wrap: wrap() });
	const teams = () => many(200, () => ({ ...sent(), teamId: uuid() }));
	const vaults = () =>
		many(200, () => ({
			...{ vaultId: base64(16), keyVersion: 1_000, from },
			wrap: wrap(48),
		}));
	const vouches = () =>
		many(500, () => ({
			...{ memberId: base64(16), keyId: 1_000, wrap: wrap(48) },
		}));
	const pins = `${wrap(1).slice(0, -2)}${'A'.repeat(256 * KIB - 100)}`;

	const answerTo = (
		method: 'POST' | 'PUT' | 'DELETE',
		path: string,
		body: object,
		who = ann
	) => result(call(method, path, who.headers, body));

	it('a sync with 1,000 vaults of many organisations', async () => {
		const known = Object.fromEntries(
			many(1_000, () => [base64(16), { seq: MAX, epoch: base64(16) }])
		);
		const byOrg = (one: () => unknown) =>
			Object.fromEntries(many(50, () => [uuid(), one()]));
		const body = {
			...{ accountId: ann.accountId, keys: MAX, vaults: known },
			...{ pins: byOrg(() => MAX), teams: byOrg(() => base64(32)) },
		};
		expect(await answerTo('POST', 'sync', body)).toBe(200);
	});

	it('200 changes, and one of 1 MiB', async () => {
		const results = await send(
			ann,
			...many(200, (n) => ({
				...item(`large-${n}`, 'ann'),
				d: sealed('x'.repeat(14 * KIB)),
			}))
		);
		expect(results).toHaveLength(200);
		expect(results.every(({ ok }) => ok)).toBe(true);
		const d = `${sealed().slice(0, -22)}${'A'.repeat(KIB * KIB - 40)}`;
		expect(d.length).toBeLessThanOrEqual(KIB * KIB);
		expect(await send(ann, { ...item('one', 'ann'), d })).toMatchObject([
			{ ok: true },
		]);
	});

	it('the first keys with 200 vaults, and the end of them', async () => {
		const { headers } = await newUser('bob@example.com', 'bob');
		const bob = { ...ann, headers };
		await prisma.vault.deleteMany({ where: { userId: { not: null } } });
		await prisma.userKeys.deleteMany();
		const list = many(200, () => ({
			...{ id: base64(16), key: wrap(48), name: NAME },
		}));
		const body = {
			accountId: base64(16),
			record: vectors.account.record,
			vaults: list,
		};
		expect(await answerTo('POST', 'keys/me', body, bob)).toBe(201);
		const seen = {
			revision: MAX,
			vaults: Object.fromEntries(
				list.map((one) => [one.id, { seq: MAX, epoch: base64(16) }])
			),
		};
		expect(await answerTo('DELETE', 'keys/me', seen, bob)).not.toMatch(
			/V-IP/
		);
	});

	/// Of the right form, but about nothing that is there: refused after they were read
	it.each<[string, 'POST' | 'PUT', string, () => object]>([
		[
			'the pins',
			'PUT',
			'orgs/<id>/membership-key/pins',
			() => ({ revision: MAX, pins }),
		],
		[
			'a new membership key',
			'POST',
			'orgs/<id>/membership-key/renew',
			() => ({
				...{ keyId: 1_000, publicKey, wrap: wrap(), org: sent() },
				...{ pinsRevision: MAX, pins, teams: teams() },
				vaults: vaults().map((v) => ({ ...v, proof: proof() })),
				vouches: vouches(),
			}),
		],
		[
			'a new org key',
			'POST',
			'orgs/<id>/keys/renew',
			() => ({
				...{ keyId: 1_000, publicKey, teams: teams() },
				grants: many(500, () => ({ ...sent(), memberId: base64(16) })),
				...{ vaults: vaults(), vouches: vouches() },
				recoveries: many(500, () => ({
					...{ memberId: base64(16), keyId: 1_000, wrap: wrap() },
				})),
			}),
		],
		[
			'a new team key',
			'POST',
			`teams/${id('team')}/keys/renew`,
			() => ({
				...{ keyId: 1_000, publicKey, vaults: vaults() },
				grants: many(501, () => ({
					...{ ...sent(), granteeType: 'member' },
					granteeId: base64(16),
				})),
			}),
		],
		[
			'a restore after a recovery',
			'POST',
			'keys/me/restore',
			() => ({
				keyId: 1_000,
				vaults: many(200, () => ({ id: base64(16), key: wrap(48) })),
				memberships: many(50, () => ({
					...{ orgId: uuid(), keyId: 1_000, wrap: wrap() },
				})),
			}),
		],
	])('%s', async (_, method, path, body) => {
		const answer = await answerTo(
			method,
			path.replace('<id>', org),
			body()
		);
		expect(answer).toMatch(/^4\d\d /);
		expect(answer).not.toMatch(/V-IP|^413/);
	});
});
