import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import * as instance from '../src/services/InstanceService.js';
import * as invites from '../src/services/InviteService.js';
import { auth, bearerOf, PASSWORD, signUp, userOf } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

const original = { ...env };
beforeEach(resetDb);
afterEach(() => {
	Object.assign(env, original);
	vi.restoreAllMocks();
});

const register = (email: string, inviteCode?: string, more = {}) =>
	auth('sign-up/email', { email, password: PASSWORD, inviteCode, ...more });
const emails = async () =>
	(await prisma.user.findMany({ orderBy: { email: 'asc' } })).map(
		(user) => user.email
	);

describe('sign-up', () => {
	it('makes the first account the admin, without a code', async () => {
		const res = await register('A@example.com');
		expect(res.statusCode).toBe(200);
		expect(await userOf(bearerOf(res))).toMatchObject({
			email: 'a@example.com',
			role: 'admin',
		});
	});

	it('makes one admin of two first accounts at the same time', async () => {
		const answers = await Promise.all([
			register('a@example.com'),
			register('b@example.com'),
		]);
		expect(answers.map((res) => res.statusCode).sort()).toEqual([200, 403]);
		expect(await prisma.user.count()).toBe(1);
		expect(await prisma.user.count({ where: { role: 'admin' } })).toBe(1);
	});

	it('makes one admin of two at the same time, also when open', async () => {
		env.REGISTRATION = 'open';
		await Promise.all([
			register('a@example.com'),
			register('b@example.com'),
		]);
		expect(await prisma.user.count()).toBe(2);
		expect(await prisma.user.count({ where: { role: 'admin' } })).toBe(1);
	});

	it('takes a code once, however it is typed', async () => {
		await signUp();
		const { code } = await invites.create();
		const typed = code.toLowerCase().replaceAll('-', ' ');
		const res = await register('b@example.com', typed);
		expect(await userOf(bearerOf(res))).toMatchObject({ role: null });
		const again = await register('c@example.com', code);
		expect(again.statusCode).toBe(403);
		expect(again.json()).toEqual({ code: 'I-IV' });
	});

	it('gives a code to one of two at the same time', async () => {
		await signUp();
		const { code } = await invites.create();
		await Promise.all([
			register('b@example.com', code),
			register('c@example.com', code),
		]);
		expect(await prisma.user.count()).toBe(2);
	});

	it('refuses a missing, unknown, expired or foreign code', async () => {
		await signUp();
		for (const none of [undefined, '']) {
			const res = await register('b@example.com', none);
			expect(res.statusCode).toBe(403);
			expect(res.json()).toEqual({ code: 'I-RQ' });
		}
		const expired = await invites.create();
		await prisma.instanceInvite.update({
			where: { id: expired.id },
			data: { expiresAt: new Date(Date.now() - 1000) },
		});
		const foreign = await invites.create('c@example.com');
		for (const code of ['0000-0000-0000', expired.code, foreign.code]) {
			const res = await register('b@example.com', code);
			expect(res.statusCode).toBe(403);
			expect(res.json()).toEqual({ code: 'I-IV' });
		}
		expect(await emails()).toEqual(['a@example.com']);
		const res = await register('C@example.com', foreign.code);
		expect(res.statusCode).toBe(200);
	});

	it('refuses a missing code without waiting for other sign-ups', async () => {
		await signUp();
		await prisma.$transaction(
			async (tx) => {
				await tx.$queryRaw`SELECT 1 FROM InstanceSetting FOR UPDATE`;
				const start = Date.now();
				const res = await register('b@example.com');
				expect(res.json()).toEqual({ code: 'I-RQ' });
				expect(Date.now() - start).toBeLessThan(1000);
			},
			{ timeout: 15_000 }
		);
	});

	it('keeps the code when no account comes out of it', async () => {
		await signUp();
		const { code } = await invites.create();
		const short = await auth('sign-up/email', {
			email: 'b@example.com',
			password: 'short',
			inviteCode: code,
		});
		expect(short.statusCode).toBe(400);
		expect(short.json()).toEqual({ code: 'PASSWORD_TOO_SHORT' });
		expect((await register('a@example.com', code)).statusCode).toBe(422);
		expect((await register('b@example.com', code)).statusCode).toBe(200);
	});

	it('leaves neither an account nor a used code after a failure', async () => {
		await signUp();
		const { code } = await invites.create();
		// The password row cannot be written, the user row before it can.
		await prisma.$executeRaw`ALTER TABLE Account RENAME COLUMN password TO password_`;
		try {
			const res = await register('b@example.com', code);
			expect(res.statusCode).toBe(500);
			expect(res.json()).toEqual({ code: 'IE' });
		} finally {
			await prisma.$executeRaw`ALTER TABLE Account RENAME COLUMN password_ TO password`;
		}
		expect(await emails()).toEqual(['a@example.com']);
		expect((await register('b@example.com', code)).statusCode).toBe(200);
	});

	it('takes back what a refused sign-up has written', async () => {
		const res = await instance.register(
			'b@example.com',
			undefined,
			async () => {
				const { tx } = instance.registration.getStore()!;
				const email = 'b@example.com';
				await tx.user.create({ data: { id: 'b', name: '', email } });
				return new Response(null, { status: 400 });
			}
		);
		expect(res.status).toBe(400);
		expect(await prisma.user.count()).toBe(0);
	});

	it('needs no code when the registration is open', async () => {
		await signUp();
		env.REGISTRATION = 'open';
		const res = await register('b@example.com');
		expect(await userOf(bearerOf(res))).toMatchObject({ role: null });
	});

	it('takes nothing but the address, the password and the code', async () => {
		for (const more of [
			{ role: 'admin' },
			{ emailVerified: true },
			{ name: 'A' },
			{ email: `${'a'.repeat(250)}@example.com` },
			{ email: 'a' },
		]) {
			const res = await register('a@example.com', undefined, more);
			expect(res.statusCode).toBe(400);
			expect(res.json()).toEqual({ code: 'V-IP' });
		}
		expect(await prisma.user.count()).toBe(0);
	});
});
