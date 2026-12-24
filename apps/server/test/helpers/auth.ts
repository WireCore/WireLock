import { createHmac } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import prisma from '../../src/database.js';
import * as invites from '../../src/services/InviteService.js';
import { inject } from './http.js';

export const PASSWORD = 'login password 1';

/// A call of `/api/auth/<path>`.
export const auth = (
	path: string,
	payload?: object,
	headers: Record<string, string> = {}
) => inject({ method: 'POST', url: `/api/auth/${path}`, payload, headers });

/// A new account; every one after the first gets an invitation of its own.
export async function signUp(email = 'a@example.com') {
	const inviteCode = (await prisma.user.count())
		? (await invites.create()).code
		: undefined;
	return auth('sign-up/email', { email, password: PASSWORD, inviteCode });
}

export const signIn = (email = 'a@example.com', password = PASSWORD) =>
	auth('sign-in/email', { email, password });

/// The header that signs a request in, from the answer to a sign-up or sign-in.
export function bearerOf(response: LightMyRequestResponse) {
	const token = response.headers['set-auth-token'];
	if (typeof token !== 'string') {
		throw new Error(`no token: ${response.statusCode} ${response.body}`);
	}
	return { authorization: `Bearer ${token}` };
}

/// Who the headers sign in, null for nobody.
export async function userOf(headers: Record<string, string>) {
	const res = await inject({ url: '/api/auth/get-session', headers });
	return res.json<{ user: { email: string; role: string | null } } | null>()
		?.user;
}

/// Makes every session look `minutes` old.
export const ageSessions = (minutes: number) =>
	prisma.session.updateMany({
		data: { createdAt: new Date(Date.now() - minutes * 60_000) },
	});

/// The code an authenticator app shows for `totpURI`.
export function totp(totpURI: string): string {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
	const bits = [...new URL(totpURI).searchParams.get('secret')!]
		.map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0'))
		.join('');
	const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
	const counter = Buffer.alloc(8);
	counter.writeUInt32BE(Math.floor(Date.now() / 30_000), 4);
	const mac = createHmac('sha1', key).update(counter).digest();
	const number = mac.readUInt32BE(mac.readUInt8(19) & 15) & 0x7fffffff;
	return String(number % 1_000_000).padStart(6, '0');
}

/// Switches two-factor on for the session of `headers`.
export async function enableTwoFactor(headers: Record<string, string>) {
	const { totpURI, backupCodes } = (
		await auth('two-factor/enable', { password: PASSWORD }, headers)
	).json<{ totpURI: string; backupCodes: string[] }>();
	const res = await auth(
		'two-factor/verify-totp',
		{ code: totp(totpURI) },
		headers
	);
	return { totpURI, backupCodes, headers: bearerOf(res) };
}

/// The header of the second step, from the answer to the first.
export const challengeOf = (response: LightMyRequestResponse) => ({
	'x-two-factor-token': String(response.headers['set-two-factor-token']),
});
