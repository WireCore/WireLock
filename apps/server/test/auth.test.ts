import { beforeEach, describe, expect, it } from 'vitest';
import prisma from '../src/database.js';
import { clearSessions } from '../src/lib/auth.js';
import {
	ageSessions,
	auth,
	bearerOf,
	challengeOf,
	enableTwoFactor,
	PASSWORD,
	signIn,
	signUp,
	totp,
	userOf,
} from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { inject } from './helpers/http.js';

beforeEach(resetDb);

describe('sign-in', () => {
	it('leaves no expired sessions behind', async () => {
		const old = bearerOf(await signUp());
		await prisma.session.updateMany({
			data: { expiresAt: new Date(Date.now() - 1_000) },
		});
		const live = bearerOf(await signIn());
		await clearSessions();
		expect(await prisma.session.count()).toBe(1);
		expect(await userOf(old)).toBeUndefined();
		expect(await userOf(live)).toBeDefined();
	});

	it('answers with a signed token, no cookie and no caching', async () => {
		await signUp();
		const res = await signIn('A@example.com');
		expect(res.statusCode).toBe(200);
		expect(res.headers['set-cookie']).toBeUndefined();
		expect(res.headers['cache-control']).toBe('no-store');
		expect(await userOf(bearerOf(res))).toMatchObject({
			email: 'a@example.com',
		});
	});

	it('says the same for a wrong password and an unknown address', async () => {
		await signUp();
		for (const res of [
			await signIn('a@example.com', 'wrong password'),
			await signIn('b@example.com'),
		]) {
			expect(res.statusCode).toBe(401);
			expect(res.json()).toEqual({ code: 'INVALID_EMAIL_OR_PASSWORD' });
		}
	});

	it('refuses a token without or with a wrong signature', async () => {
		const res = await signUp();
		const { token } = res.json<{ token: string }>();
		const [id, signature] = decodeURIComponent(
			String(res.headers['set-auth-token'])
		).split('.');
		expect(id).toBe(token);
		for (const bad of [token, `${token}.`, `x${token}.${signature}`]) {
			expect(
				await userOf({ authorization: `Bearer ${bad}` })
			).toBeUndefined();
		}
	});

	it('never takes a cookie', async () => {
		const token = String((await signUp()).headers['set-auth-token']);
		const cookie = `better-auth.session_token=${token}`;
		expect(await userOf({ cookie })).toBeUndefined();
		// Nor one smuggled in with the token of the second step
		expect(
			await userOf({ 'x-two-factor-token': `x; ${cookie}` })
		).toBeUndefined();
		const res = await inject({
			url: '/api/v1/invites',
			headers: { cookie },
		});
		expect(res.json()).toEqual({ code: 'A-UA' });
	});

	it('ends with the sign-out', async () => {
		const headers = bearerOf(await signUp());
		const other = bearerOf(await signIn());
		expect((await auth('sign-out', undefined, headers)).statusCode).toBe(
			200
		);
		expect(await userOf(headers)).toBeUndefined();
		expect(await userOf(other)).toBeDefined();
	});

	it('lasts 30 days from the last use', async () => {
		const headers = bearerOf(await signUp());
		const days = async () => {
			const { expiresAt } = await prisma.session.findFirstOrThrow();
			return Math.round((expiresAt.getTime() - Date.now()) / 86_400_000);
		};
		expect(await days()).toBe(30);
		const age = (left: number) =>
			prisma.session.updateMany({
				data: { expiresAt: new Date(Date.now() + left * 86_400_000) },
			});
		await age(2);
		expect(await userOf(headers)).toBeDefined();
		expect(await days()).toBe(30);
		await age(-1);
		expect(await userOf(headers)).toBeUndefined();
	});

	it('allows 20 attempts per minute and client', async () => {
		const attempt = () =>
			inject({
				method: 'POST',
				url: '/api/auth/sign-in/email',
				remoteAddress: '10.9.9.9',
				headers: { 'x-forwarded-for': String(Math.random()) },
				payload: {},
			});
		for (let i = 0; i < 20; i++) {
			expect((await attempt()).statusCode).toBe(400);
		}
		const res = await attempt();
		expect(res.statusCode).toBe(429);
		expect(res.json()).toEqual({ code: 'RL' });
	});
});

describe('other routes of better-auth', () => {
	it.each([
		['POST', 'sign-in/email-otp'],
		['POST', 'sign-in/social'],
		['POST', 'request-password-reset'],
		['POST', 'reset-password'],
		['POST', 'change-email'],
		['POST', 'update-user'],
		['POST', 'delete-user'],
		['POST', 'verify-password'],
		['POST', 'revoke-sessions'],
		['GET', 'list-sessions'],
		['GET', 'verify-email'],
		['GET', 'ok'],
		['POST', 'two-factor/get-totp-uri'],
		['POST', 'two-factor/generate-backup-codes'],
		['POST', 'two-factor/send-otp'],
		['POST', 'email-otp/check-verification-otp'],
		['POST', 'forget-password/email-otp'],
		['GET', 'sign-in/email'],
		['POST', 'sign-in/email/'],
		['POST', 'get-session'],
		['HEAD', 'get-session'],
	] as const)('%s %s is unknown', async (method, path) => {
		const headers = bearerOf(await signUp());
		const res = await inject({
			method,
			url: `/api/auth/${path}`,
			headers,
			...(method === 'POST' && { payload: { email: 'a@example.com' } }),
		});
		expect(res.statusCode).toBe(404);
		if (method !== 'HEAD') expect(res.json()).toEqual({ code: 'NF' });
	});
});

describe('two-factor', () => {
	it('is on only after a valid code', async () => {
		const headers = bearerOf(await signUp());
		await auth('two-factor/enable', { password: PASSWORD }, headers);
		const wrong = await auth(
			'two-factor/verify-totp',
			{ code: '000000' },
			headers
		);
		expect(wrong.statusCode).toBe(401);
		expect(wrong.json()).toEqual({ code: 'INVALID_CODE' });
		expect(bearerOf(await signIn())).toBeDefined();
	});

	it('asks for a code, without a cookie and without a session', async () => {
		const { totpURI } = await enableTwoFactor(bearerOf(await signUp()));
		expect(totpURI).toContain('WireLock');
		const first = await signIn();
		expect(first.json()).toMatchObject({ twoFactorRedirect: true });
		expect(first.headers['set-auth-token']).toBeUndefined();
		expect(first.headers['set-cookie']).toBeUndefined();
		const second = await auth(
			'two-factor/verify-totp',
			{ code: totp(totpURI) },
			challengeOf(first)
		);
		expect(await userOf(bearerOf(second))).toBeDefined();
		const again = await auth(
			'two-factor/verify-totp',
			{ code: totp(totpURI) },
			challengeOf(first)
		);
		expect(again.statusCode).toBe(401);
	});

	it('takes each backup code once', async () => {
		const { backupCodes } = await enableTwoFactor(bearerOf(await signUp()));
		const use = async () =>
			auth(
				'two-factor/verify-backup-code',
				{ code: backupCodes[0] },
				challengeOf(await signIn())
			);
		expect(await userOf(bearerOf(await use()))).toBeDefined();
		const again = await use();
		expect(again.statusCode).toBe(401);
		expect(again.json()).toEqual({ code: 'INVALID_BACKUP_CODE' });
	});

	it('allows 5 codes per minute and account, whatever the way', async () => {
		const { totpURI } = await enableTwoFactor(bearerOf(await signUp()));
		// `enableTwoFactor` has used one.
		for (const path of ['totp', 'backup-code', 'totp', 'backup-code']) {
			const res = await auth(
				`two-factor/verify-${path}`,
				{ code: '000000' },
				challengeOf(await signIn())
			);
			expect(res.statusCode).toBe(401);
		}
		const res = await auth(
			'two-factor/verify-totp',
			{ code: totp(totpURI) },
			challengeOf(await signIn())
		);
		expect(res.statusCode).toBe(429);
		expect(res.json()).toEqual({ code: 'RL' });
		expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
		// Another account still can.
		await enableTwoFactor(bearerOf(await signUp('b@example.com')));
	});

	it('counts the same token in another spelling', async () => {
		await enableTwoFactor(bearerOf(await signUp()));
		const token = challengeOf(await signIn())['x-two-factor-token'];
		const spellings = [
			token,
			token.replace('2fa', '%32fa'),
			token.replace('fa-', '%66a-'),
			token.replace('fa-', 'f%61-'),
			token.replace('-', '%2D'),
			token.replace('-', '%2d'),
		];
		const answers = [];
		for (const spelling of spellings) {
			const res = await auth(
				'two-factor/verify-totp',
				{ code: '000000' },
				{ 'x-two-factor-token': spelling }
			);
			answers.push(res.statusCode);
		}
		// `enableTwoFactor` has used one of the five.
		expect(answers).toEqual([401, 401, 401, 401, 429, 429]);
	});

	it('tries no code without a known account', async () => {
		await enableTwoFactor(bearerOf(await signUp()));
		const { 'x-two-factor-token': token } = challengeOf(await signIn());
		const failures = () =>
			prisma.twoFactor
				.findFirstOrThrow()
				.then((row) => row.failedVerificationCount);
		for (const headers of <Record<string, string>[]>[
			{},
			{ 'x-two-factor-token': 'x' },
			{ 'x-two-factor-token': '%' },
			{ 'x-two-factor-token': token.replace('2fa', '%2532fa') },
			// A bearer token takes precedence, also a dead one.
			{ 'x-two-factor-token': token, authorization: 'Bearer x.y' },
		]) {
			const res = await auth(
				'two-factor/verify-totp',
				{ code: '000000' },
				headers
			);
			expect(res.statusCode).toBe(401);
			expect(res.json()).toEqual({ code: 'INVALID_TWO_FACTOR_COOKIE' });
		}
		expect(await failures()).toBe(0);
	});

	it('wants a new sign-in after 5 wrong codes with one token', async () => {
		const { totpURI } = await enableTwoFactor(bearerOf(await signUp()));
		const challenge = challengeOf(await signIn());
		await prisma.verification.updateMany({
			where: { identifier: { startsWith: '2fa-attempts-' } },
			data: { value: '5' },
		});
		const res = await auth(
			'two-factor/verify-totp',
			{ code: totp(totpURI) },
			challenge
		);
		expect([res.statusCode, res.json()]).toEqual([
			401,
			{ code: 'INVALID_TWO_FACTOR_COOKIE' },
		]);
	});

	it('locks the account for 15 minutes after 10 wrong codes', async () => {
		const { totpURI } = await enableTwoFactor(bearerOf(await signUp()));
		await prisma.twoFactor.updateMany({
			data: { failedVerificationCount: 9 },
		});
		const attempt = async (code: string) =>
			auth(
				'two-factor/verify-totp',
				{ code },
				challengeOf(await signIn())
			);
		expect((await attempt('000000')).statusCode).toBe(401);
		const res = await attempt(totp(totpURI));
		expect(res.statusCode).toBe(429);
		expect(res.json()).toEqual({ code: 'RL' });
		// The limit per minute never says more than 60.
		const wait = Number(res.headers['retry-after']);
		expect(wait).toBeGreaterThan(14 * 60);
		expect(wait).toBeLessThanOrEqual(15 * 60);
		await prisma.twoFactor.updateMany({
			data: { lockedUntil: new Date(Date.now() - 1000) },
		});
		expect((await attempt(totp(totpURI))).statusCode).toBe(200);
	});

	it('refuses to trust a device', async () => {
		const { totpURI } = await enableTwoFactor(bearerOf(await signUp()));
		for (const path of ['verify-totp', 'verify-backup-code']) {
			const res = await auth(
				`two-factor/${path}`,
				{ code: totp(totpURI), trustDevice: true },
				challengeOf(await signIn())
			);
			expect(res.statusCode).toBe(400);
			expect(res.json()).toEqual({ code: 'V-IP' });
		}
	});

	it('can be switched off', async () => {
		const { headers } = await enableTwoFactor(bearerOf(await signUp()));
		const res = await auth(
			'two-factor/disable',
			{ password: PASSWORD },
			headers
		);
		expect(res.statusCode).toBe(200);
		expect(await userOf(bearerOf(await signIn()))).toBeDefined();
	});
});

describe('fresh session', () => {
	const NEXT = 'login password 2';
	const calls = [
		['change-password', { currentPassword: PASSWORD, newPassword: NEXT }],
		['two-factor/enable', { password: PASSWORD }],
		['two-factor/disable', { password: PASSWORD }],
	] as const;

	it.each(calls)('%s needs one', async (path, body) => {
		const headers = bearerOf(await signUp());
		await ageSessions(10);
		const old = await auth(path, body, headers);
		expect(old.statusCode).toBe(403);
		expect(old.json()).toEqual({ code: 'A-RA' });
		await ageSessions(9);
		expect((await auth(path, body, headers)).statusCode).toBe(200);
		const none = await auth(path, body);
		expect(none.statusCode).toBe(401);
		expect(none.json()).toEqual({ code: 'A-UA' });
	});

	it('stays as old as it is when two-factor is switched on', async () => {
		const headers = bearerOf(await signUp());
		await ageSessions(9);
		const { headers: replaced } = await enableTwoFactor(headers);
		expect(await userOf(headers)).toBeUndefined();
		await expect(prisma.session.findFirstOrThrow()).resolves.toSatisfy(
			(session: { createdAt: Date }) =>
				Date.now() - session.createdAt.getTime() > 8 * 60_000
		);
		expect(await userOf(replaced)).toBeDefined();
	});

	it('a new login password ends all other sessions', async () => {
		const headers = bearerOf(await signUp());
		const other = bearerOf(await signIn());
		const wrong = await auth(
			'change-password',
			{ currentPassword: NEXT, newPassword: NEXT },
			headers
		);
		expect(wrong.json()).toEqual({ code: 'INVALID_PASSWORD' });
		const res = await auth(
			'change-password',
			{ currentPassword: PASSWORD, newPassword: NEXT },
			headers
		);
		expect(res.statusCode).toBe(200);
		expect(await userOf(bearerOf(res))).toBeDefined();
		expect(await userOf(other)).toBeUndefined();
		expect((await signIn()).statusCode).toBe(401);
		expect((await signIn('a@example.com', NEXT)).statusCode).toBe(200);
	});
});

describe('without mail', () => {
	it('answers a reset like always and prepares no code', async () => {
		await signUp();
		for (const email of ['a@example.com', 'b@example.com']) {
			for (const [path, body] of [
				['request-password-reset', { email }],
				[
					'send-verification-otp',
					{ email, type: 'email-verification' },
				],
			] as const) {
				const res = await auth(`email-otp/${path}`, body);
				expect(res.statusCode).toBe(200);
				expect(res.json()).toEqual({ success: true });
			}
		}
		expect(await prisma.verification.count()).toBe(0);
	});
});
