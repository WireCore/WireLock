import { cloud, ISSUER, OTHER_REDIRECT } from './helpers/cloudEnv.js';
import { createHmac } from 'node:crypto';
import { SignJWT, decodeJwt, type JWTPayload } from 'jose';
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import prisma from '../src/database.js';
import { clearSessions } from '../src/lib/auth.js';
import { env } from '../src/lib/env.js';
import { buildApp } from '../src/server.js';
import { transaction } from '../src/services/KeyService.js';
import { clearSignIns } from '../src/services/WireCloudAuthService.js';
import { endSessions, lockUser } from '../src/wirecloud/access.js';
import { bearerOf, userOf } from './helpers/auth.js';
import {
	atCloud,
	comeBack,
	company,
	contract,
	cookieOf,
	open,
	person,
	redeem,
	REDIRECT,
	refused,
	startQuery,
	STATE,
	throughWindow,
} from './helpers/cloudSignIn.js';
import { dump, resetDb } from './helpers/db.js';
import { makeKey } from './helpers/fakeWireCloud.js';
import { inject } from './helpers/http.js';

const HOUR = 3_600_000;

beforeEach(resetDb);
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});
afterAll(() => cloud.stop());

/// Moves the clock, the timers stay.
const setClock = (time: number) =>
	vi.useFakeTimers({ toFake: ['Date'], now: time });

/// A whole sign-in, with the header for requests.
async function signIn(who = person()) {
	const { code, error } = await throughWindow(who);
	expect(error).toBeNull();
	const res = await redeem(code);
	expect(res.statusCode).toBe(200);
	return bearerOf(res);
}

const CHROME = 'https://kbfhfaiogldnljcdnbfbahdmadnckfob.chromiumapp.org/';

const userBySub = async (externalId: string) => {
	const ref = await prisma.externalRef.findFirstOrThrow({
		where: { kind: 'user', externalId },
	});
	return prisma.user.findUniqueOrThrow({ where: { id: ref.localId } });
};
const localId = async (kind: string, externalId: string) =>
	(await prisma.externalRef.findFirstOrThrow({ where: { kind, externalId } }))
		.localId;

/// A vault of `userId`, to see that it stays theirs.
const addVault = (userId: string, id: string) =>
	prisma.vault.create({
		data: { id: id.repeat(22), userId, key: 'k', name: 'n', epoch: id },
	});

describe('start', () => {
	it('sends the browser to WireCloud and only the browser gets the secret', async () => {
		const res = await open();
		expect(res.statusCode).toBe(302);
		expect(res.headers['cache-control']).toBe('no-store');
		const url = new URL(res.headers.location!);
		expect(url.origin + url.pathname).toBe(`${ISSUER}/oauth2/authorize`);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			response_type: 'code',
			client_id: env.AUTH_MODE === 'wirecloud' && env.WIRECLOUD_CLIENT_ID,
			redirect_uri: `${env.PUBLIC_URL}/api/v1/auth/wirecloud/callback`,
			scope: 'openid profile email',
			state: expect.stringMatching(/^.{43}$/) as string,
			nonce: expect.stringMatching(/^.{43}$/) as string,
			code_challenge: expect.stringMatching(/^.{43}$/) as string,
			code_challenge_method: 'S256',
		});
		expect(res.headers['set-cookie']).toMatch(
			/^wirelock-sign-in=[\w-]{43}; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax$/
		);
		const rows = JSON.stringify(await prisma.cloudSignIn.findMany());
		const secret = cookieOf(res).cookie.split('=')[1]!;
		for (const value of [...url.searchParams.values(), secret]) {
			expect(rows).not.toContain(value);
		}
	});

	it('lets the person choose the account at WireCloud', async () => {
		const res = await open({ ...startQuery, prompt: 'select_account' });
		expect(res.statusCode).toBe(302);
		const { searchParams } = new URL(res.headers.location!);
		expect(searchParams.get('prompt')).toBe('select_account');
	});

	it('takes the extension of the Chrome Web Store without a setting', async () => {
		const res = await open({ ...startQuery, redirect_uri: CHROME });
		expect(res.statusCode).toBe(302);
	});

	it('takes the addresses of the settings too', async () => {
		const res = await open({ ...startQuery, redirect_uri: OTHER_REDIRECT });
		expect(res.statusCode).toBe(302);
	});

	it.each([
		{ redirect_uri: 'https://evil.example.com/' },
		{ redirect_uri: REDIRECT.slice(0, -1) },
		{ redirect_uri: `${REDIRECT}x` },
		{ redirect_uri: `${REDIRECT}?a=b` },
		{ redirect_uri: `${REDIRECT}#` },
		{ redirect_uri: ` ${REDIRECT}` },
		{ redirect_uri: REDIRECT.replace('https', 'HTTPS') },
		{ redirect_uri: REDIRECT.replace('https', 'http') },
		{ redirect_uri: REDIRECT.replace('.org/', '.org:443/') },
		{ redirect_uri: REDIRECT.replace('allizom.org', 'ALLIZOM.org') },
		{ redirect_uri: `${OTHER_REDIRECT}/` },
		{ redirect_uri: CHROME.replace('kbfh', 'kbfa') },
		{ redirect_uri: CHROME.slice(0, -1) },
		{ prompt: 'login' },
		{ prompt: 'none' },
		{ prompt: 'select_account login' },
		{ prompt: '' },
		{ challenge: 'short' },
		{ state: 'short' },
		{ state: 'with space' },
		{ more: 'x' },
	] as Record<string, string>[])(
		'refuses %o without sending the browser anywhere',
		async (over) => {
			const res = await open({ ...startQuery, ...over });
			expect(res.statusCode).toBe(400);
			expect(res.json()).toEqual({ code: 'V-IP' });
			expect(res.headers.location).toBeUndefined();
			expect(res.headers['set-cookie']).toBeUndefined();
			expect(await prisma.cloudSignIn.count()).toBe(0);
		}
	);

	it.each(['start', 'token'])('allows 20 per minute: %s', async (path) => {
		const post = path === 'token';
		const send = () =>
			inject({
				method: post ? 'POST' : 'GET',
				url: `/api/v1/auth/wirecloud/${path}`,
				remoteAddress: '10.9.9.9',
				...(post && { payload: { code: 'x', verifier: 'x' } }),
			});
		for (let i = 0; i < 20; i++) {
			expect((await send()).statusCode).toBe(post ? 401 : 400);
		}
		const res = await send();
		expect([res.statusCode, res.json()]).toEqual([429, { code: 'RL' }]);
	});

	it('has a __Host- cookie with https', async () => {
		vi.resetModules();
		vi.stubEnv('PUBLIC_URL', 'https://lock.example.com');
		const { buildApp } = await import('../src/server.js');
		vi.unstubAllEnvs();
		const app = await buildApp();
		const res = await open(startQuery, (options) => app.inject(options));
		expect(res.headers['set-cookie']).toMatch(
			/^__Host-wirelock-sign-in=[\w-]{43}; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/
		);
	});
});

describe('callback', () => {
	it('brings the extension a code and its own state, and removes the cookie', async () => {
		const { res, code } = await throughWindow(person());
		expect(res.statusCode).toBe(302);
		expect(res.headers.location).toBe(
			`${REDIRECT}?code=${code}&state=${STATE}`
		);
		expect(code).toMatch(/^[\w-]{43}$/);
		expect(res.headers['set-cookie']).toContain('=; Path=/; Max-Age=0;');
		expect(res.headers['cache-control']).toBe('no-store');
		const [row] = await prisma.cloudSignIn.findMany();
		expect(row!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(
			60_000
		);
		expect(Buffer.from(row!.id).toString('latin1')).not.toContain(code);
	});

	/// Nobody is signed in and the browser is sent nowhere.
	async function expectNothing(res: Awaited<ReturnType<typeof inject>>) {
		expect(res.statusCode).toBe(400);
		expect(res.json()).toEqual({ code: 'V-IP' });
		expect(res.headers.location).toBeUndefined();
		expect(await prisma.user.count()).toBe(0);
	}

	it('works only in the browser that started it', async () => {
		const mine = await open();
		const theirs = await open();
		const url = await atCloud(mine, person());
		await expectNothing((await comeBack(url, {})).res);
		await expectNothing((await comeBack(url, cookieOf(theirs))).res);
		// Neither used it up.
		expect((await comeBack(url, cookieOf(mine))).code).not.toBe('');
	});

	it('refuses another state', async () => {
		const opened = await open();
		const url = new URL(await atCloud(opened, person()), 'http://x');
		for (const state of ['', 'x', STATE]) {
			url.searchParams.set('state', state);
			const back = url.pathname + url.search;
			await expectNothing((await comeBack(back, cookieOf(opened))).res);
		}
	});

	it('works once, also twice at the same moment', async () => {
		const opened = await open();
		const url = await atCloud(opened, person());
		const answers = await Promise.all(
			[1, 2, 3].map(() => comeBack(url, cookieOf(opened)))
		);
		const statuses = answers.map(({ res }) => res.statusCode).sort();
		expect(statuses).toEqual([302, 400, 400]);
		expect(await prisma.cloudSignIn.count()).toBe(1);
		const again = await comeBack(url, cookieOf(opened));
		expect(again.res.statusCode).toBe(400);
	});

	it('works for 10 minutes', async () => {
		const opened = await open();
		const url = await atCloud(opened, person());
		setClock(Date.now() + 600_001);
		await expectNothing((await comeBack(url, cookieOf(opened))).res);
		await clearSignIns();
		expect(await prisma.cloudSignIn.count()).toBe(0);
	});

	it('does not take a code of ours for an attempt', async () => {
		const { code } = await throughWindow(person());
		const state = createHmac('sha256', code).update('state').digest();
		const { res } = await comeBack(
			`/api/v1/auth/wirecloud/callback?code=x&state=${state.toString('base64url')}`,
			{ cookie: `wirelock-sign-in=${code}` }
		);
		expect(res.statusCode).toBe(400);
		expect((await redeem(code)).statusCode).toBe(200);
	});

	it.each([
		['access_denied', 'access_denied'],
		['mfa_required', 'mfa_required'],
		['server_error', 'failed'],
		['email_conflict', 'failed'],
	])('says %s of OAuth as %s', async (error, reason) => {
		const { res } = await throughWindow({ error });
		expect(res.headers.location).toBe(
			`${REDIRECT}?error=${reason}&state=${STATE}`
		);
	});

	it('refuses another issuer and an answer without a code', async () => {
		for (const [name, value] of [
			['iss', 'https://evil'],
			['iss'],
			['code'],
		]) {
			const opened = await open();
			const url = new URL(await atCloud(opened, person()), 'http://x');
			if (value) url.searchParams.set(name!, value);
			else url.searchParams.delete(name!);
			const back = url.pathname + url.search;
			const { error } = await comeBack(back, cookieOf(opened));
			expect(error).toBe('failed');
		}
		expect(await prisma.user.count()).toBe(0);
	});
});

describe('an answer without an issuer', () => {
	const without = async (next: Parameters<typeof atCloud>[1]) => {
		const opened = await open();
		const url = new URL(await atCloud(opened, next), 'http://x');
		url.searchParams.delete('iss');
		return comeBack(url.pathname + url.search, cookieOf(opened));
	};

	it('is refused if WireCloud says that it names itself', async () => {
		const spy = vi.spyOn(globalThis, 'fetch');
		expect((await without(person())).error).toBe('failed');
		const addresses = spy.mock.calls.map(([url]) => url as string);
		expect(addresses.filter((url) => url.endsWith('/token'))).toEqual([]);
		const { error } = await without({ error: 'access_denied' });
		expect(error).toBe('failed');
	});

	it.each([false, undefined])('is good with %s', async (value) => {
		changeAnswer('/openid-configuration', (json) => ({
			...json,
			authorization_response_iss_parameter_supported: value,
		}));
		expect((await without(person())).error).toBeNull();
	});
});

describe('without WireCloud', () => {
	it('fails, and those who are signed in stay it', async () => {
		const headers = await signIn();
		const opened = await open();
		const url = await atCloud(opened, person());
		vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
		expect((await comeBack(url, cookieOf(opened))).error).toBe('failed');
		const res = await open();
		expect(res.headers.location).toBe(
			`${REDIRECT}?error=failed&state=${STATE}`
		);
		expect(res.headers['set-cookie']).toBeUndefined();
		expect(await userOf(headers)).toBeDefined();
	});
});

/// Lets WireCloud answer `change(what it says)` at addresses ending in `end`.
function changeAnswer(
	end: string,
	change: (json: Record<string, unknown>) => unknown
) {
	const real = globalThis.fetch;
	const spy = vi.spyOn(globalThis, 'fetch');
	return spy.mockImplementation(async (input, init) => {
		const res = await real(input, init);
		if (typeof input !== 'string' || !input.endsWith(end)) return res;
		return Response.json(
			await change((await res.json()) as Record<string, unknown>)
		);
	});
}

describe('discovery', () => {
	it.each([
		['authorization_endpoint', 'https://evil.example.com/authorize'],
		['token_endpoint', 'https://evil.example.com/token'],
		['jwks_uri', 'http://localhost:1/jwks'],
		['issuer', 'https://evil.example.com'],
	])('is refused with another %s', async (name, value) => {
		const spy = changeAnswer('/openid-configuration', (json) => ({
			...json,
			[name]: value,
		}));
		const res = await open();
		expect(res.headers.location).toBe(
			`${REDIRECT}?error=failed&state=${STATE}`
		);
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it('is checked again before the code is sent', async () => {
		const opened = await open();
		const url = await atCloud(opened, person());
		const spy = changeAnswer('/openid-configuration', (json) => ({
			...json,
			token_endpoint: 'https://evil.example.com/token',
		}));
		expect((await comeBack(url, cookieOf(opened))).error).toBe('failed');
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

describe('the ID token', async () => {
	const good = await makeKey('EdDSA', 'oidc');
	const other = await makeKey('EdDSA', 'oidc');
	const now = () => Math.floor(Date.now() / 1000);

	/// A sign-in in which WireCloud, whose key is `good`, says `changes`.
	async function withToken(changes: JWTPayload, key = good, alg = 'EdDSA') {
		const opened = await open();
		const url = await atCloud(opened, person());
		const real = globalThis.fetch;
		vi.spyOn(globalThis, 'fetch').mockImplementation(
			async (input, init) => {
				const address = input as string;
				if (address.endsWith('/jwks'))
					return Response.json({ keys: [good.jwk] });
				const res = await real(input, init);
				if (!address.endsWith('/token')) return res;
				const { id_token } = (await res.json()) as { id_token: string };
				const token = new SignJWT({
					...decodeJwt(id_token),
					...changes,
				});
				token.setProtectedHeader({ alg, kid: 'oidc' });
				const secret = new TextEncoder().encode('fake-client-secret');
				return Response.json({
					id_token: await token.sign(
						alg === 'HS256' ? secret : key.privateKey
					),
				});
			}
		);
		const answer = await comeBack(url, cookieOf(opened));
		vi.restoreAllMocks();
		return answer;
	}

	it('is good with other claims in it', async () => {
		expect((await withToken({ more: 1 })).code).not.toBe('');
	});

	it.each<[string, () => JWTPayload]>([
		['another issuer', () => ({ iss: `${ISSUER}/` })],
		['no issuer', () => ({ iss: undefined })],
		['another audience', () => ({ aud: 'other' })],
		['several audiences', () => ({ aud: ['wirelock', 'other'] })],
		['no audience', () => ({ aud: undefined })],
		['the past', () => ({ exp: now() - 61 })],
		['no end', () => ({ exp: undefined })],
		['the future', () => ({ iat: now() + 120, exp: now() + 300 })],
		['another nonce', () => ({ nonce: 'x'.repeat(43) })],
		['no nonce', () => ({ nonce: undefined })],
		['no sub', () => ({ sub: undefined })],
		['a sub with a space', () => ({ sub: 'acc-1 ' })],
		['no address', () => ({ email: undefined })],
		['another version', () => ({ wc: contract({ ver: 2 }) })],
		['a version as text', () => ({ wc: contract({ ver: '1' }) })],
		['no contract', () => ({ wc: undefined })],
		['no companies', () => ({ wc: contract({ memberships: null }) })],
		[
			'an unknown reason',
			() => ({ wc: { ...refused('email_conflict'), ver: 1 } }),
		],
	])('is refused with %s, only this time', async (_, changes) => {
		const headers = await signIn();
		expect((await withToken(changes())).error).toBe('failed');
		expect(await userOf(headers)).toBeDefined();
		expect(await prisma.cloudSignIn.count()).toBe(0);
	});

	it('is refused with the signature of another key', async () => {
		expect((await withToken({}, other)).error).toBe('failed');
		expect((await withToken({}, good, 'HS256')).error).toBe('failed');
		expect(await prisma.user.count()).toBe(0);
	});
});

describe('token', () => {
	it('names a person by the same id after a change of the address', async () => {
		const idOf = async (who: ReturnType<typeof person>) => {
			const { code } = await throughWindow(who);
			return (await redeem(code)).json<{ id: string }>().id;
		};
		const olga = await idOf(person());
		expect(await idOf(person({ email: 'new@example.com' }))).toBe(olga);
		// The address belongs to somebody else now
		expect(await idOf(person({ sub: 'acc-2' }))).not.toBe(olga);
	});

	it('gives a session and who it is, not to be cached', async () => {
		const { code } = await throughWindow(person());
		const res = await redeem(code);
		const { id } = await prisma.user.findUniqueOrThrow({
			where: { email: 'olga@example.com' },
		});
		expect(res.json()).toEqual({ id, email: 'olga@example.com' });
		expect(res.headers['cache-control']).toBe('no-store');
		expect(res.headers['set-cookie']).toBeUndefined();
		expect(await userOf(bearerOf(res))).toMatchObject({
			email: 'olga@example.com',
			role: null,
		});
	});

	const refusedCode = async (code: string, verifier?: string) => {
		const res = await redeem(code, verifier);
		expect([res.statusCode, res.json()]).toEqual([401, { code: 'WC-CD' }]);
		expect(res.headers['set-auth-token']).toBeUndefined();
	};

	it('takes a code once', async () => {
		const { code } = await throughWindow(person());
		const answers = await Promise.all([1, 2, 3].map(() => redeem(code)));
		const statuses = answers.map((res) => res.statusCode).sort();
		expect(statuses).toEqual([200, 401, 401]);
		await refusedCode(code);
		expect(await prisma.session.count()).toBe(1);
	});

	it('uses the code up with a wrong verifier', async () => {
		const { code } = await throughWindow(person());
		await refusedCode(code, 'w'.repeat(43));
		await refusedCode(code);
		expect(await prisma.session.count()).toBe(0);
	});

	it('takes a code for 60 seconds', async () => {
		const { code } = await throughWindow(person());
		setClock(Date.now() + 60_001);
		await refusedCode(code);
		vi.useRealTimers();
		await refusedCode(code);
	});

	it('does not take the secret of an attempt', async () => {
		const secret = cookieOf(await open()).cookie.split('=')[1]!;
		await refusedCode(secret);
		expect(await prisma.cloudSignIn.count()).toBe(1);
	});

	it('refuses other fields', async () => {
		const res = await inject({
			method: 'POST',
			url: '/api/v1/auth/wirecloud/token',
			payload: { code: 'x', verifier: 'x', more: 1 },
		});
		expect([res.statusCode, res.json()]).toEqual([400, { code: 'V-IP' }]);
	});

	it('takes no code issued before the access was withdrawn', async () => {
		await signIn();
		const { id } = await userBySub('acc-1');
		const { code } = await throughWindow(person());
		await transaction(async (tx) => {
			await lockUser(tx, id);
			await endSessions(tx, id);
		});
		await refusedCode(code);
	});

	it('starts no session beside a withdrawal', async () => {
		const { code } = await throughWindow(person());
		const { id } = await userBySub('acc-1');
		let answer: ReturnType<typeof redeem> | undefined;
		await transaction(async (tx) => {
			await lockUser(tx, id);
			answer = redeem(code);
			// Time to get to the lock
			await new Promise((resolve) => setTimeout(resolve, 300));
			await endSessions(tx, id);
		});
		expect((await answer!).statusCode).toBe(401);
		expect(await prisma.session.count()).toBe(0);
	});

	it('gives no code if the access ends while WireCloud still grants it', async () => {
		await signIn();
		const { id } = await userBySub('acc-1');
		const opened = await open();
		const url = await atCloud(opened, person());
		const real = globalThis.fetch;
		vi.spyOn(globalThis, 'fetch').mockImplementation(
			async (input, init) => {
				const res = await real(input, init);
				if (typeof input === 'string' && input.endsWith('/token')) {
					await transaction(async (tx) => {
						await lockUser(tx, id);
						await endSessions(tx, id);
					});
				}
				return res;
			}
		);
		expect((await comeBack(url, cookieOf(opened))).error).toBe('failed');
		expect(await prisma.cloudSignIn.count()).toBe(0);
		vi.restoreAllMocks();
		await signIn();
	});

	it('leaves a session for 12 hours, however much it is used', async () => {
		const headers = await signIn();
		const begin = Date.now();
		const status = async () =>
			(await inject({ url: '/api/v1/keys/me', headers })).json<{
				code: string;
			}>().code;
		for (const hours of [1, 6, 11]) {
			setClock(begin + hours * HOUR);
			expect(await status()).toBe('K-NF');
		}
		setClock(begin + 12 * HOUR);
		expect(await status()).toBe('A-UA');
	});

	it('ends sessions from before the server was switched', async () => {
		const headers = await signIn();
		const { id: userId } = await userBySub('acc-1');
		const expiresAt = new Date(Date.now() + 20 * 24 * HOUR);
		await prisma.session.create({
			data: { id: 'old', token: 'old', userId, expiresAt },
		});
		// Made just now by a server whose clock is ahead
		await prisma.session.create({
			data: {
				id: 'new',
				token: 'new',
				userId,
				expiresAt: new Date(Date.now() + 12 * HOUR + 50_000),
			},
		});
		await clearSessions();
		expect(await prisma.session.count()).toBe(2);
		expect(await prisma.session.count({ where: { id: 'old' } })).toBe(0);
		expect(await userOf(headers)).toBeDefined();
	});
});

describe('a refusal', () => {
	const acme = contract({
		memberships: [
			company('c1', { teams: [{ id: 't1', name: 'Support' }] }),
		],
	});

	it.each([
		'no_grant',
		'app_not_available',
		'subscription_required',
		'account_suspended',
	])('%s takes access and sessions, never data', async (reason) => {
		const headers = await signIn(person({ wc: acme }));
		const user = await userBySub('acc-1');
		await addVault(user.id, 'a');
		const { code } = await throughWindow(person({ wc: acme }));
		const { error } = await throughWindow(person({ wc: refused(reason) }));
		expect(error).toBe(reason);
		expect(await userOf(headers)).toBeUndefined();
		expect((await redeem(code)).statusCode).toBe(401);
		// The membership rests, which gives no access.
		expect(await prisma.member.count()).toBe(1);
		expect(await prisma.member.count({ where: { restingAt: null } })).toBe(
			0
		);
		expect(await prisma.teamMember.count()).toBe(1);
		expect(await userBySub('acc-1')).toMatchObject({
			id: user.id,
			email: user.email,
			privateAccess: false,
		});
		expect(await prisma.vault.count()).toBe(1);
		expect(await prisma.organization.count()).toBe(1);
	});

	it.each(['mfa_required', 'unknown_audience'])(
		'%s refuses only this time',
		async (reason) => {
			const headers = await signIn(person({ wc: acme }));
			const wc = refused(reason);
			expect((await throughWindow(person({ wc }))).error).toBe(reason);
			expect(await userOf(headers)).toBeDefined();
			expect(await prisma.teamMember.count()).toBe(1);
			expect((await userBySub('acc-1')).privateAccess).toBe(true);
		}
	);

	it('makes no account', async () => {
		for (const wc of [
			refused('no_grant'),
			refused('mfa_required'),
			contract({ private_access: false }),
		]) {
			const { error } = await throughWindow(person({ wc }));
			expect(error).toBe('error' in wc ? wc.error : 'no_grant');
		}
		expect(await prisma.user.count()).toBe(0);
		expect(await prisma.externalRef.count()).toBe(0);
	});
});

describe('the person', () => {
	it('is the same at the next sign-in, with the new name and address', async () => {
		await signIn(person({ email: 'Olga@Example.com' }));
		const before = await userBySub('acc-1');
		expect(before.email).toBe('olga@example.com');
		await signIn(person({ email: 'o@example.com', name: 'Olga N.' }));
		expect(await userBySub('acc-1')).toMatchObject({
			id: before.id,
			email: 'o@example.com',
			name: 'Olga N.',
		});
		expect(await prisma.user.count()).toBe(1);
	});

	it('is another one with a sub in other letters', async () => {
		await signIn(person({ sub: 'Acc', email: 'a@example.com' }));
		await signIn(person({ sub: 'acc', email: 'b@example.com' }));
		expect(await prisma.user.count()).toBe(2);
	});

	it('gets one account from first sign-ins at the same moment', async () => {
		const wc = contract({ memberships: [company('c1')] });
		const opened = await Promise.all([1, 2, 3, 4].map(() => open()));
		const urls: string[] = [];
		for (const res of opened) urls.push(await atCloud(res, person({ wc })));
		const answers = await Promise.all(
			urls.map((url, i) => comeBack(url, cookieOf(opened[i]!)))
		);
		expect(answers.map(({ error }) => error)).toEqual(Array(4).fill(null));
		expect(await prisma.user.count()).toBe(1);
		expect(await prisma.organization.count()).toBe(1);
		expect(await prisma.externalRef.count()).toBe(2);
	});

	it('shares a new company with someone who comes at the same moment', async () => {
		const wc = contract({ memberships: [company('c2'), company('c1')] });
		const opened = await Promise.all([1, 2, 3].map(() => open()));
		const urls: string[] = [];
		for (const [i, res] of opened.entries()) {
			const who = { sub: `s${i}`, email: `${i}@example.com`, wc };
			urls.push(await atCloud(res, person(who)));
		}
		const answers = await Promise.all(
			urls.map((url, i) => comeBack(url, cookieOf(opened[i]!)))
		);
		expect(answers.map(({ error }) => error)).toEqual(Array(3).fill(null));
		expect(await prisma.organization.count()).toBe(2);
		expect(await prisma.member.count()).toBe(6);
	});

	it('never gets the local account with the same address', async () => {
		const local = await prisma.user.create({
			data: { id: 'local', name: 'l', email: 'olga@example.com' },
		});
		const conflict = async (who = person()) =>
			expect((await throughWindow(who)).error).toBe('email_conflict');
		await conflict();
		expect(await prisma.externalRef.count()).toBe(0);
		// Nor later, by a change of the address
		const headers = await signIn(person({ email: 'other@example.com' }));
		const wc = contract({ memberships: [company('c1')] });
		await conflict(person({ name: 'New', wc }));
		expect(await userOf(headers)).toMatchObject({
			email: 'other@example.com',
			name: 'Olga',
		});
		expect(await prisma.organization.count()).toBe(0);
		expect(await prisma.user.findMany({ where: { id: 'local' } })).toEqual([
			local,
		]);
	});

	it('takes over an address, and both keep their vaults', async () => {
		const one = person({ sub: 's1', email: 'shared@example.com' });
		const headers = await signIn(one);
		const first = await userBySub('s1');
		await addVault(first.id, 'a');
		await signIn(person({ sub: 's2', email: 'shared@example.com' }));
		const second = await userBySub('s2');
		await addVault(second.id, 'b');
		expect(second.email).toBe('shared@example.com');
		expect((await userBySub('s1')).email).toBe(
			`${first.id}@wirecloud.invalid`
		);
		// Still signed in, and again with a new address
		expect(await userOf(headers)).toBeDefined();
		await signIn({ ...one, email: 'new@example.com' });
		expect(await userBySub('s1')).toMatchObject({
			id: first.id,
			email: 'new@example.com',
		});
		const vaults = await prisma.vault.findMany({ orderBy: { id: 'asc' } });
		expect(vaults.map(({ userId }) => userId)).toEqual([
			first.id,
			second.id,
		]);
	});
});

describe('two people whose addresses change at the same moment', () => {
	const A = person({ sub: 'A', email: 'a@example.com' });
	const B = person({ sub: 'B', email: 'b@example.com' });

	/// Both come back at once, several times; the addresses afterwards.
	async function together(emailA: string, emailB: string) {
		const seen = new Set<string>();
		for (let i = 0; i < 10; i++) {
			await resetDb();
			await throughWindow(A);
			await throughWindow(B);
			const windows = [];
			for (const next of [
				{ ...B, email: emailB },
				{ ...A, email: emailA },
			]) {
				const opened = await open();
				const url = await atCloud(opened, next);
				windows.push({ url, cookie: cookieOf(opened) });
			}
			const answers = await Promise.all(
				windows.map(({ url, cookie }) => comeBack(url, cookie))
			);
			seen.add(
				JSON.stringify([
					...answers.map(({ error }) => error),
					(await userBySub('A')).email,
					(await userBySub('B')).email,
				])
			);
		}
		return [...seen].map((text) => JSON.parse(text) as unknown);
	}

	it('get the new ones, one the old address of the other', async () => {
		expect(await together('b@example.com', 'new@example.com')).toEqual([
			[null, null, 'b@example.com', 'new@example.com'],
		]);
	});

	it('can swap them', async () => {
		expect(await together('b@example.com', 'a@example.com')).toEqual([
			[null, null, 'b@example.com', 'a@example.com'],
		]);
	});
});

describe('the mirror', () => {
	const teams = (...ids: string[]) =>
		ids.map((id) => ({ id, name: `Team ${id}` }));
	const withCompanies = (memberships: object[], over: object = {}) =>
		person({ wc: contract({ memberships, ...over }) });

	/// Companies with role and teams of the person, by name, without those that rest.
	async function mirror() {
		const { id: userId } = await userBySub('acc-1');
		const members = await prisma.member.findMany({
			where: { userId, restingAt: null },
			select: {
				role: true,
				organization: {
					select: {
						name: true,
						teams: {
							where: { members: { some: { userId } } },
							select: { name: true },
						},
					},
				},
			},
		});
		return members
			.map(
				({ role, organization: { name, teams } }) =>
					`${name}: ${role} ${String(teams.map((team) => team.name).sort())}`
			)
			.sort();
	}

	it('follows companies, roles and teams', async () => {
		await signIn(
			withCompanies([
				company('c1', { tool_role: 'admin', teams: teams('t1', 't2') }),
				company('c2', { tool_role: 'owner', teams: teams('t3') }),
			])
		);
		expect(await mirror()).toEqual([
			'Company c1: admin Team t1,Team t2',
			'Company c2: owner Team t3',
		]);
		const id = await localId('company', 'c1');
		await signIn(
			withCompanies([
				company('c1', {
					name: 'New',
					teams: [{ id: 't1', name: 'Renamed' }, ...teams('t4')],
				}),
			])
		);
		expect(await mirror()).toEqual(['New: member Renamed,Team t4']);
		expect(await localId('company', 'c1')).toBe(id);
		// Only the access is gone: the other membership rests with its team.
		expect(await prisma.organization.count()).toBe(2);
		expect(await prisma.team.count()).toBe(4);
		expect(await prisma.member.count()).toBe(2);
		expect(await prisma.teamMember.count()).toBe(3);
	});

	it('gives a membership an id, which stays', async () => {
		const ids = async () =>
			(await prisma.member.findMany()).map((member) => member.id);
		await signIn(withCompanies([company('c1')]));
		const before = await ids();
		expect(before).toEqual([expect.stringMatching(/^[A-Za-z0-9_-]{22}$/)]);
		await signIn(withCompanies([company('c1', { tool_role: 'admin' })]));
		expect(await ids()).toEqual(before);
	});

	it('changes nothing for the others of a company', async () => {
		const c1 = company('c1', { teams: teams('t1') });
		await signIn(withCompanies([c1]));
		const wc = contract({ memberships: [c1] });
		await signIn(person({ sub: 's2', email: 'b@example.com', wc }));
		await signIn(
			person({ sub: 's2', email: 'b@example.com', wc: contract() })
		);
		expect(await mirror()).toEqual(['Company c1: member Team t1']);
	});

	it('removes no team if the list is cut off', async () => {
		await signIn(
			withCompanies([company('c1', { teams: teams('t1', 't2') })])
		);
		await signIn(
			withCompanies([company('c1', { teams: teams('t3') })], {
				teams_truncated: true,
			})
		);
		expect(await mirror()).toEqual([
			'Company c1: member Team t1,Team t2,Team t3',
		]);
	});

	it('lets the membership in a suspended company rest', async () => {
		await signIn(
			withCompanies([
				company('c1', { teams: teams('t1') }),
				company('c2'),
			])
		);
		const ownerKey = `o:${await localId('company', 'c1')}`;
		await prisma.suspension.create({ data: { ownerKey } });
		await signIn(withCompanies([]));
		expect(await mirror()).toEqual([]);
		expect(await prisma.member.count()).toBe(2);
		expect(await prisma.teamMember.count()).toBe(1);
	});

	it('leaves a company with an unknown role out', async () => {
		const lines: string[] = [];
		const app = await buildApp({ log: { write: (l) => lines.push(l) } });
		const { error } = await throughWindow(
			withCompanies([
				company('c1', { tool_role: 'boss' }),
				company('c2'),
			]),
			(options) => app.inject(options)
		);
		expect(error).toBeNull();
		expect(await mirror()).toEqual(['Company c2: member ']);
		const logged = lines
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter(({ code }) => code === 'WC-UR');
		expect(logged).toMatchObject([{ company: 'c1', level: 40 }]);
	});

	it.each([true, false])('follows private access: %s', async (access) => {
		await signIn(
			withCompanies([company('c1')], { private_access: !access })
		);
		await signIn(
			withCompanies([company('c1')], { private_access: access })
		);
		expect((await userBySub('acc-1')).privateAccess).toBe(access);
	});
});

describe('the log', () => {
	it('has no token, code or address, whatever happens', async () => {
		const lines: string[] = [];
		const app = await buildApp({ log: { write: (l) => lines.push(l) } });
		const send = (options: Parameters<typeof inject>[0]) =>
			app.inject(options);
		const secrets = ['olga', 'fake-client-secret', STATE];
		const real = globalThis.fetch;
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
			const res = await real(url, init);
			if (typeof url === 'string' && url.endsWith('/token')) {
				const tokens = (await res.clone().json()) as object;
				secrets.push(
					...Object.values(tokens).filter(
						(v): v is string => String(v).length > 20
					)
				);
			}
			return res;
		});
		const opened = await open(startQuery, send);
		const url = await atCloud(opened, person());
		const { code } = await comeBack(url, cookieOf(opened), send);
		const { headers } = await redeem(code, undefined, send);
		await redeem(code, undefined, send);
		await throughWindow(person({ wc: contract({ ver: 2 }) }), send);
		await throughWindow(person({ sub: 'olga olga' }), send);
		secrets.push(
			code,
			cookieOf(opened).cookie.split('=')[1]!,
			new URL(url, 'http://x').searchParams.get('code')!,
			new URL(url, 'http://x').searchParams.get('state')!,
			String(headers['set-auth-token'])
		);
		expect(secrets.length).toBeGreaterThanOrEqual(10);
		const log = lines.join('');
		expect(log).toContain('/api/v1/auth/wirecloud/callback');
		expect(log).toContain('sign-in through WireCloud failed');
		for (const secret of secrets) expect(log).not.toContain(secret);
	});
});

describe('the database', () => {
	it('has nothing secret of WireCloud after a sign-in', async () => {
		const secrets = new Map<string, string>();
		const real = globalThis.fetch;
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
			const res = await real(url, init);
			if (typeof url === 'string' && url.endsWith('/token')) {
				const form = init!.body as URLSearchParams;
				const answer = (await res.clone().json()) as Record<
					string,
					string
				>;
				secrets.set('code', form.get('code')!);
				secrets.set('verifier', form.get('code_verifier')!);
				secrets.set('access token', answer.access_token!);
				secrets.set('ID token', answer.id_token!);
				secrets.set('signature', answer.id_token!.split('.')[2]!);
			}
			return res;
		});
		const opened = await open();
		const { searchParams } = new URL(opened.headers.location!);
		for (const name of ['nonce', 'state', 'code_challenge']) {
			secrets.set(name, searchParams.get(name)!);
		}
		const url = await atCloud(opened, person());
		const { code } = await comeBack(url, cookieOf(opened));
		secrets.set('cookie', cookieOf(opened).cookie.split('=')[1]!);
		secrets.set('own code', code);
		const check = async () => {
			const database = await dump();
			expect(database).toContain('acc-1');
			expect(secrets.size).toBe(10);
			for (const [name, secret] of secrets) {
				expect(secret.length, name).toBeGreaterThan(20);
				for (const text of [
					secret,
					// A binary column would hold the bytes.
					Buffer.from(secret, 'base64url').toString('latin1'),
				]) {
					const stored = JSON.stringify(text).slice(1, -1);
					expect(database.includes(stored), name).toBe(false);
				}
			}
		};
		await check();
		expect((await redeem(code)).statusCode).toBe(200);
		await check();
	});
});
