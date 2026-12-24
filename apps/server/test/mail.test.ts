import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Mailer from '../src/lib/mailer.js';

// Before `src/lib/auth.ts` is loaded, which reads the settings once.
const sendMail = vi.hoisted(() => {
	process.env.SMTP_HOST = 'mail.example.com';
	process.env.SMTP_FROM = 'WireLock <noreply@example.com>';
	return vi.fn<typeof Mailer.sendMail>();
});
vi.mock('../src/lib/mailer.js', () => ({ sendMail }));

import prisma from '../src/database.js';
import { buildApp } from '../src/server.js';
import { auth, bearerOf, PASSWORD, signIn, signUp } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

const NEXT = 'login password 2';
beforeEach(async () => {
	await resetDb();
	sendMail.mockReset().mockResolvedValue();
});

/// The code in the last mail, which must be for `email`.
function mailed(email: string): string {
	const [to, , text] = sendMail.mock.lastCall!;
	expect(to).toBe(email);
	return /^\d{6}$/m.exec(text)![0];
}
const verify = (email: string, otp: string) =>
	auth('email-otp/verify-email', { email, otp });
const reset = (email: string, otp: string) =>
	auth('email-otp/reset-password', { email, otp, password: NEXT });
const forgot = (email: string, headers = {}) =>
	auth('email-otp/request-password-reset', { email }, headers);
async function confirmed(email: string) {
	await signUp(email);
	await verify(email, mailed(email));
	sendMail.mockClear();
}

describe('confirming the address', () => {
	it('makes the account usable', async () => {
		const email = 'confirm@example.com';
		const res = await signUp(email);
		expect(res.statusCode).toBe(200);
		expect(res.headers['set-auth-token']).toBeUndefined();
		const early = await signIn(email);
		expect(early.statusCode).toBe(403);
		expect(early.json()).toEqual({ code: 'EMAIL_NOT_VERIFIED' });
		const otp = mailed(email);
		const wrong = await verify(email, otp === '000000' ? '1' : '000000');
		expect(wrong.json()).toEqual({ code: 'INVALID_OTP' });
		const right = await verify(email, otp);
		expect(right.statusCode).toBe(200);
		expect(right.headers['set-auth-token']).toBeUndefined();
		expect(bearerOf(await signIn(email))).toBeDefined();
	});

	it('works with a second mail, only for this purpose', async () => {
		const email = 'again@example.com';
		await signUp(email);
		const send = (type: string) =>
			auth('email-otp/send-verification-otp', { email, type });
		expect((await send('sign-in')).statusCode).toBe(400);
		expect((await send('forget-password')).statusCode).toBe(400);
		expect((await send('email-verification')).statusCode).toBe(200);
		expect(sendMail).toHaveBeenCalledTimes(2);
		expect((await verify(email, mailed(email))).statusCode).toBe(200);
	});

	it('is not told that the address is taken', async () => {
		const email = 'taken@example.com';
		await confirmed(email);
		const taken = await signUp(email);
		const free = await signUp('free@example.com');
		expect(taken.statusCode).toBe(free.statusCode);
		const shape = (res: typeof taken) =>
			Object.keys(res.json<{ user: object }>().user).sort();
		expect(shape(taken)).toEqual(shape(free));
		expect(await prisma.user.count()).toBe(2);
		// The invitation of the first try is still good.
		expect(
			await prisma.instanceInvite.count({ where: { usedAt: null } })
		).toBe(1);
	});

	it('does not fail or wait when the mail does', async () => {
		sendMail.mockReturnValue(new Promise(() => {}));
		expect((await signUp('slow@example.com')).statusCode).toBe(200);
		sendMail.mockRejectedValue(new Error('no'));
		expect((await signUp('dead@example.com')).statusCode).toBe(200);
	});
});

describe('resetting the login password', () => {
	it('does not tell whether the address is known', async () => {
		await confirmed('known@example.com');
		const known = await forgot('known@example.com');
		const unknown = await forgot('unknown@example.com');
		expect(known.statusCode).toBe(200);
		expect(unknown.statusCode).toBe(200);
		expect(unknown.body).toBe(known.body);
		expect(Object.keys(unknown.headers)).toEqual(
			Object.keys(known.headers)
		);
		expect(sendMail).toHaveBeenCalledTimes(1);
	});

	const expire = () =>
		prisma.verification.updateMany({
			data: { expiresAt: new Date(Date.now() - 1000) },
		});
	it.each([
		['reset-password', 'x', NEXT, false],
		['reset-password', 'x', NEXT, true],
		['reset-password', 'x', 'short', false],
		['reset-password', 'x', 'x'.repeat(129), false],
		['verify-email', 'x', undefined, false],
		['verify-email', 'x', undefined, true],
	])(
		'%s with a wrong code does not tell it either (%#)',
		async (path, otp, password, expired) => {
			const known = `known-${path}-${password?.length}-${expired}@example.com`;
			const unknown = `un${known}`;
			await confirmed(known);
			for (const email of [known, unknown]) {
				await forgot(email);
				await auth('email-otp/send-verification-otp', {
					email,
					type: 'email-verification',
				});
			}
			expect(await prisma.verification.count()).toBe(2);
			if (expired) await expire();
			for (let i = 0; i < 4; i++) {
				const [a, b] = [
					await auth(`email-otp/${path}`, {
						email: known,
						otp,
						password,
					}),
					await auth(`email-otp/${path}`, {
						email: unknown,
						otp,
						password,
					}),
				];
				expect(a.statusCode).toBe(400);
				expect([b.statusCode, b.body]).toEqual([a.statusCode, a.body]);
			}
		}
	);

	it('sets the password and ends all sessions', async () => {
		const email = 'reset@example.com';
		await confirmed(email);
		await signIn(email);
		await forgot(email);
		expect((await reset(email, mailed(email))).statusCode).toBe(200);
		expect(await prisma.session.count()).toBe(0);
		expect((await signIn(email)).statusCode).toBe(401);
		const res = await auth('sign-in/email', { email, password: NEXT });
		expect(res.statusCode).toBe(200);
		expect((await reset(email, mailed(email))).statusCode).toBe(400);
	});

	it('gives a code up after 3 wrong tries', async () => {
		const email = 'three@example.com';
		await confirmed(email);
		await forgot(email);
		const otp = mailed(email);
		for (let i = 0; i < 3; i++) {
			expect((await reset(email, 'x')).json()).toEqual({
				code: 'INVALID_OTP',
			});
		}
		const res = await reset(email, otp);
		expect(res.statusCode).toBe(400);
		expect(res.json()).toEqual({ code: 'INVALID_OTP' });
		expect((await signIn(email)).statusCode).toBe(200);
	});

	it('gives a code up after 10 minutes', async () => {
		const email = 'ten@example.com';
		await confirmed(email);
		await forgot(email);
		const { expiresAt } = await prisma.verification.findFirstOrThrow();
		const left = (expiresAt.getTime() - Date.now()) / 60_000;
		expect(Math.round(left)).toBe(10);
		await prisma.verification.updateMany({
			data: { expiresAt: new Date(Date.now() - 1000) },
		});
		expect((await reset(email, mailed(email))).statusCode).toBe(400);
		expect((await signIn(email)).statusCode).toBe(200);
	});

	it('stores no readable code', async () => {
		const email = 'stored@example.com';
		await confirmed(email);
		await forgot(email);
		const { value } = await prisma.verification.findFirstOrThrow();
		expect(value).not.toContain(mailed(email));
	});
});

describe('limits per address', () => {
	it('allows 5 codes per minute, known or not', async () => {
		for (const email of ['codes@example.com', 'nobody@example.com']) {
			for (let i = 0; i < 5; i++) {
				expect((await reset(email, 'x')).statusCode).toBe(400);
			}
			const res = await reset(email.toUpperCase(), 'x');
			expect(res.statusCode).toBe(429);
			expect(res.json()).toEqual({ code: 'RL' });
			expect((await verify(email, 'x')).statusCode).toBe(429);
		}
	});

	it('allows 5 mails per hour, known or not', async () => {
		const email = 'mails@example.com';
		await confirmed(email);
		for (const [address, left] of [
			[email, 4],
			['none@example.com', 5],
		] as const) {
			for (let i = 0; i < left; i++) {
				expect((await forgot(address)).statusCode).toBe(200);
			}
			expect((await forgot(address)).statusCode).toBe(429);
		}
		expect((await signUp(email)).statusCode).toBe(429);
		expect(sendMail).toHaveBeenCalledTimes(4);
	});
});

describe('language', () => {
	it.each([
		[undefined, 'en'],
		['en-US,en;q=0.9,de;q=0.8', 'en'],
		['de', 'de'],
		['de-AT,de;q=0.9,en;q=0.8', 'de'],
		['fr-CH, fr;q=0.9, de;q=0.7, *;q=0.5', 'de'],
		['fr-DE', 'en'],
		['den', 'en'],
	])('Accept-Language %s gives %s', async (header, language) => {
		const email = `language-${header?.length}@example.com`;
		await confirmed(email);
		await forgot(email, header ? { 'accept-language': header } : {});
		const [, subject, text] = sendMail.mock.lastCall!;
		expect(subject).toBe(
			language === 'de'
				? 'WireLock: Login-Passwort zurücksetzen'
				: 'WireLock: reset your login password'
		);
		expect(text).toContain(language === 'de' ? '10 Minuten' : '10 minutes');
		expect(text).toContain('http://localhost:8100');
	});

	it('has both mails in both languages', async () => {
		const subjects = new Set<string>();
		for (const language of ['de', 'en']) {
			const email = `both-${language}@example.com`;
			const headers = { 'accept-language': language };
			await prisma.instanceInvite.deleteMany();
			await signUp(email);
			await auth(
				'email-otp/send-verification-otp',
				{ email, type: 'email-verification' },
				headers
			);
			subjects.add(sendMail.mock.lastCall![1]);
			await forgot(email, headers);
			subjects.add(sendMail.mock.lastCall![1]);
		}
		expect([...subjects]).toEqual([
			'WireLock: E-Mail-Adresse bestätigen',
			'WireLock: Login-Passwort zurücksetzen',
			'WireLock: confirm your e-mail address',
			'WireLock: reset your login password',
		]);
	});
});

it('logs a failed mail without the address', async () => {
	const lines: string[] = [];
	const app = await buildApp({ log: { write: (l) => lines.push(l) } });
	const error = new Error('rejected: <log@example.com>');
	sendMail.mockRejectedValue(Object.assign(error, { code: 'EENVELOPE' }));
	const res = await app.inject({
		method: 'POST',
		url: '/api/auth/sign-up/email',
		payload: { email: 'log@example.com', password: PASSWORD },
	});
	expect(res.statusCode).toBe(200);
	expect(lines.join('')).toContain('mail not sent');
	expect(lines.join('')).toContain('"code":"EENVELOPE"');
	expect(lines.join('')).not.toContain('example.com');
});

it('keeps the login password out of the mails', async () => {
	await confirmed('secret@example.com');
	await forgot('secret@example.com');
	expect(JSON.stringify(sendMail.mock.calls)).not.toContain(PASSWORD);
});
