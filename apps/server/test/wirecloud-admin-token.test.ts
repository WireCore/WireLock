import { createHash } from 'node:crypto';
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { env } from '../src/lib/env.js';
import { verifyAdminToken } from '../src/wirecloud/adminToken.js';
import {
	CLIENT_ID,
	CLIENT_SECRET,
	makeKey,
	start,
	type AdminTokenChanges,
	type FakeWireCloud,
} from './helpers/fakeWireCloud.js';

const SCOPE = 'events:write';
const error = vi.fn();
const log = { error } as unknown as FastifyBaseLogger;
const VERIFIER = 'v'.repeat(43);
const original = { ...env };
let fake: FakeWireCloud;
let issuer: string;
let es: Awaited<ReturnType<typeof makeKey>>;

beforeAll(async () => {
	fake = await start();
	issuer = `${fake.url}/api/auth`;
	// Known keys, so that only the other rules refuse what they sign
	es = await makeKey('ES256', 'es');
	const { keys } = (await (await fetch(`${issuer}/jwks`)).json()) as {
		keys: FakeWireCloud['toolKeys'];
	};
	fake.toolKeys.push(es.jwk, ...keys);
});
afterAll(() => fake.stop());
afterEach(() => {
	Object.assign(env, original);
	vi.useRealTimers();
	vi.restoreAllMocks();
	error.mockReset();
});

function verify(token: string, scope = SCOPE) {
	Object.assign(env, {
		AUTH_MODE: 'wirecloud',
		WIRECLOUD_TOOL_ISSUER: fake.url,
	});
	return verifyAdminToken(`Bearer ${token}`, scope, log);
}
const check = async (changes?: AdminTokenChanges, scope = SCOPE) =>
	verify(await fake.adminToken(scope, changes));

const seconds = () => Math.floor(Date.now() / 1000);

/// The answer to a sign-in at the fake, sent back to the server.
async function authorize(changes: Record<string, string> = {}) {
	const query = new URLSearchParams({
		client_id: CLIENT_ID,
		redirect_uri: `${env.PUBLIC_URL}/api/v1/auth/wirecloud/callback`,
		response_type: 'code',
		scope: 'openid email',
		state: 'state-of-the-test',
		code_challenge: createHash('sha256')
			.update(VERIFIER)
			.digest('base64url'),
		code_challenge_method: 'S256',
		...changes,
	});
	const res = await fetch(`${issuer}/oauth2/authorize?${query}`, {
		redirect: 'manual',
	});
	const location = res.headers.get('location');
	return { status: res.status, back: location ? new URL(location) : null };
}

const redeem = (code: string, verifier = VERIFIER, secret = CLIENT_SECRET) =>
	fetch(`${issuer}/oauth2/token`, {
		method: 'POST',
		headers: { authorization: `Basic ${btoa(`${CLIENT_ID}:${secret}`)}` },
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			code,
			code_verifier: verifier,
			redirect_uri: `${env.PUBLIC_URL}/api/v1/auth/wirecloud/callback`,
		}),
	});

async function newCode() {
	fake.setNext({ sub: 'acc_1', email: 'a@example.com' });
	return (await authorize()).back!.searchParams.get('code')!;
}

it('takes a good one, also with more scopes and a clock slightly off', async () => {
	expect(await check()).toBe(true);
	expect(await check({}, `orgs:read ${SCOPE}`)).toBe(true);
	expect(await check({ iat: seconds() + 30 })).toBe(true);
	expect(await check({ iat: seconds() - 330 })).toBe(true);
});

it('refuses one signed with another key', async () => {
	const { privateKey } = await makeKey('EdDSA', 'tool');
	expect(await check({ key: privateKey })).toBe(false);
});

it.each<[string, AdminTokenChanges]>([
	['issuer', { iss: 'https://other.example.com' }],
	['audience', { aud: 'https://other.example.com' }],
	['type, that of a user', { typ: 'JWT' }],
	['lifetime above 5 minutes', { ttl: 301 }],
])('refuses another %s', async (_, changes) => {
	expect(await check(changes)).toBe(false);
});

it('refuses one that has expired or is from the future', async () => {
	expect(await check({ iat: seconds() - 400 })).toBe(false);
	expect(await check({ iat: seconds() + 120 })).toBe(false);
});

it('refuses another scope, also a longer one', async () => {
	expect(await check({}, 'orgs:write')).toBe(false);
	expect(await check({}, `${SCOPE}:all`)).toBe(false);
	expect(await check({}, '')).toBe(false);
});

it('refuses another algorithm', async () => {
	const changes = { alg: 'ES256', kid: 'es', key: es.privateKey };
	expect(await check(changes)).toBe(false);
});

it('refuses an ID token', async () => {
	const res = await redeem(await newCode());
	const { id_token } = (await res.json()) as { id_token: string };
	expect(id_token).toMatch(/^ey/);
	expect(await verify(id_token)).toBe(false);
});

it('refuses what is no bearer token, and any in the mode local', async () => {
	const token = await fake.adminToken(SCOPE);
	expect(await verify('x')).toBe(false);
	for (const header of [undefined, '', token, `Basic ${token}`]) {
		Object.assign(env, { AUTH_MODE: 'wirecloud' });
		expect(await verifyAdminToken(header, SCOPE, log)).toBe(false);
	}
	Object.assign(env, { ...original, AUTH_MODE: 'local' });
	expect(await verifyAdminToken(`Bearer ${token}`, SCOPE, log)).toBe(false);
});

it('loads the keys again for an unknown one, at most every 30 seconds', async () => {
	const begin = Date.now() + 120_000;
	vi.useFakeTimers({ toFake: ['Date'], now: begin });
	const loads = vi.spyOn(globalThis, 'fetch');
	const { privateKey, jwk } = await makeKey('EdDSA', 'new');
	const next = { kid: 'new', key: privateKey };
	expect(await check(next)).toBe(false);
	expect(loads).toHaveBeenCalledTimes(1);
	fake.toolKeys.push(jwk);
	vi.setSystemTime(begin + 29_000);
	expect(await check(next)).toBe(false);
	expect(await check()).toBe(true);
	expect(loads).toHaveBeenCalledTimes(1);
	vi.setSystemTime(begin + 31_000);
	expect(await check(next)).toBe(true);
	expect(loads).toHaveBeenCalledTimes(2);
});

describe('while the keys cannot be loaded', () => {
	const refused = () =>
		Promise.reject(
			new TypeError('fetch failed', {
				cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }),
			})
		);

	/// A server just started, whose clock stands still.
	async function restarted() {
		const begin = Date.now();
		vi.useFakeTimers({ toFake: ['Date'], now: begin });
		vi.resetModules();
		Object.assign((await import('../src/lib/env.js')).env, {
			AUTH_MODE: 'wirecloud',
			WIRECLOUD_TOOL_ISSUER: fake.url,
		});
		const { verifyAdminToken } =
			await import('../src/wirecloud/adminToken.js');
		const real = globalThis.fetch;
		return {
			loads: vi.spyOn(globalThis, 'fetch'),
			real,
			at: (second: number) => vi.setSystemTime(begin + second * 1000),
			check: async (changes?: AdminTokenChanges) =>
				verifyAdminToken(
					`Bearer ${await fake.adminToken(SCOPE, changes)}`,
					SCOPE,
					log
				),
		};
	}

	it('an unknown one asks at most every 30 seconds', async () => {
		const { loads, at, check } = await restarted();
		expect(await check()).toBe(true);
		loads.mockClear().mockImplementation(refused);
		at(31);
		const unknown = { kid: 'unknown' };
		await Promise.all(Array.from({ length: 5 }, () => check(unknown)));
		for (let i = 0; i < 15; i++) {
			expect(await check(unknown)).toBe(false);
		}
		expect(loads).toHaveBeenCalledTimes(1);
		at(60);
		expect(await check(unknown)).toBe(false);
		expect(loads).toHaveBeenCalledTimes(1);
		at(61);
		expect(await check(unknown)).toBe(false);
		expect(loads).toHaveBeenCalledTimes(2);
		expect(error).toHaveBeenCalledTimes(2);
	});

	it('the last good ones still count, and are replaced afterwards', async () => {
		const { loads, real, at, check } = await restarted();
		expect(await check()).toBe(true);
		at(599);
		expect(await check()).toBe(true);
		expect(loads).toHaveBeenCalledTimes(1);
		loads.mockImplementation(refused);
		for (const second of [600, 629, 630, 7200]) {
			at(second);
			expect(await check()).toBe(true);
		}
		expect(loads).toHaveBeenCalledTimes(4);
		// Answers again, but no longer has the key
		loads.mockImplementation(async (...args) => {
			await real(...args);
			return Response.json({ keys: [es.jwk] });
		});
		at(7230);
		expect(await check()).toBe(false);
	});

	it('nothing passes before the first load, which is tried again', async () => {
		const { loads, real, at, check } = await restarted();
		loads.mockImplementation(refused);
		expect(await check()).toBe(false);
		expect(await check()).toBe(false);
		loads.mockImplementation(real);
		at(29);
		expect(await check()).toBe(false);
		expect(loads).toHaveBeenCalledTimes(1);
		at(30);
		expect(await check()).toBe(true);
		expect(loads).toHaveBeenCalledTimes(2);
	});

	it.each<[string, () => Promise<Response>]>([
		['ECONNREFUSED', refused],
		[
			'TimeoutError',
			() => Promise.reject(new DOMException('', 'TimeoutError')),
		],
		['HTTP 503', async () => new Response('', { status: 503 })],
		['SyntaxError', async () => new Response('<html>')],
		['ERR_JWKS_INVALID', async () => Response.json({})],
	])('logs only %s, once per attempt', async (code, answer) => {
		const { loads, check } = await restarted();
		loads.mockImplementation(answer);
		await check();
		await check();
		expect(error.mock.calls).toEqual([
			[{ code }, 'keys of WireCloud not loaded'],
		]);
	});

	it('a forged token logs nothing', async () => {
		const { check } = await restarted();
		expect(await check({ kid: 'es' })).toBe(false);
		expect(await check({ kid: 'unknown' })).toBe(false);
		expect(error).not.toHaveBeenCalled();
	});
});

it('takes an issuer with a slash at the end as it is typed', async () => {
	Object.assign(env, {
		AUTH_MODE: 'wirecloud',
		WIRECLOUD_TOOL_ISSUER: `${fake.url}/`,
	});
	const own = await fake.adminToken(SCOPE, { iss: `${fake.url}/` });
	vi.resetModules();
	Object.assign((await import('../src/lib/env.js')).env, env);
	const fresh = await import('../src/wirecloud/adminToken.js');
	const loads = vi.spyOn(globalThis, 'fetch');
	expect(await fresh.verifyAdminToken(`Bearer ${own}`, SCOPE, log)).toBe(
		true
	);
	expect(loads.mock.calls[0]![0]).toBe(`${fake.url}/.well-known/jwks.json`);
	const other = await fake.adminToken(SCOPE);
	expect(await fresh.verifyAdminToken(`Bearer ${other}`, SCOPE, log)).toBe(
		false
	);
});

it('the fake checks code, verifier, secret and callback like WireCloud', async () => {
	expect((await redeem(await newCode(), 'w'.repeat(43))).status).toBe(400);
	expect((await redeem(await newCode(), VERIFIER, 'x')).status).toBe(401);
	const code = await newCode();
	expect((await redeem(code)).status).toBe(200);
	expect((await redeem(code)).status).toBe(400);
	const other = { redirect_uri: 'https://other.example.com/' };
	expect((await authorize(other)).status).toBe(400);
	fake.setNext({ error: 'access_denied' });
	const { back } = await authorize();
	expect(Object.fromEntries(back!.searchParams)).toEqual({
		error: 'access_denied',
		state: 'state-of-the-test',
		iss: issuer,
	});
});
