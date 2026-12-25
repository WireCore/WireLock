import { beforeEach, describe, expect, it } from 'vitest';
import prisma from '../src/database.js';
import { bearerOf, signUp } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { inject } from './helpers/http.js';

const DAY = 86_400_000;
let admin: Record<string, string>;
beforeEach(async () => {
	await resetDb();
	admin = bearerOf(await signUp());
});

const call = (
	method: 'GET' | 'POST' | 'DELETE',
	id = '',
	payload?: object,
	headers = admin
) =>
	inject({
		method,
		url: `/api/v1/invites${id && `/${id}`}`,
		payload,
		headers,
	});
interface Invite {
	id: string;
	code: string;
	email: string | null;
	expiresAt: string;
	usedAt: string | null;
}

describe('invites', () => {
	it('creates codes and lists them readable', async () => {
		const res = await call('POST', '', {});
		expect(res.statusCode).toBe(201);
		const invite = res.json<Invite>();
		expect(invite).toEqual({
			id: expect.any(String) as string,
			code: expect.stringMatching(
				/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/
			) as string,
			email: null,
			expiresAt: expect.any(String) as string,
			usedAt: null,
		});
		const left = Date.parse(invite.expiresAt) - Date.now();
		expect(Math.round(left / DAY)).toBe(14);
		const bound = (
			await call('POST', '', { email: 'B@Example.com' })
		).json<Invite>();
		expect(bound.email).toBe('b@example.com');
		expect((await call('GET')).json()).toEqual([invite, bound]);
	});

	it('also lists what was used or has expired, for 30 days', async () => {
		const at = (days: number) => new Date(Date.now() + days * DAY);
		await prisma.instanceInvite.createMany({
			data: [
				{ code: 'USED', expiresAt: at(1), usedAt: new Date() },
				{ code: 'EXPIRED', expiresAt: at(-29) },
				{ code: 'OLD', expiresAt: at(-31) },
				{ code: 'GOOD', expiresAt: at(2) },
			],
		});
		expect(
			(await call('GET')).json<Invite[]>().map((i) => [i.code, i.usedAt])
		).toEqual([
			['EXPIRED', null],
			['USED', expect.any(String)],
			['GOOD', null],
		]);
	});

	it('does not withdraw a code which was used', async () => {
		const { id } = await prisma.instanceInvite.create({
			data: { code: 'USED', expiresAt: new Date(), usedAt: new Date() },
		});
		expect((await call('DELETE', id)).statusCode).toBe(404);
	});

	it('withdraws a code', async () => {
		const { id } = (await call('POST', '', {})).json<Invite>();
		expect((await call('DELETE', id)).statusCode).toBe(204);
		expect((await call('GET')).json()).toEqual([]);
		const again = await call('DELETE', id);
		expect(again.statusCode).toBe(404);
		expect(again.json()).toEqual({ code: 'NF' });
	});

	it('refuses a wrong address', async () => {
		for (const payload of [{ email: 'b' }, { email: 1 }, { mail: 'b' }]) {
			const res = await call('POST', '', payload);
			expect(res.statusCode).toBe(400);
			expect(res.json()).toEqual({ code: 'V-IP' });
		}
	});

	it('is for the admin only', async () => {
		const other = bearerOf(await signUp('b@example.com'));
		for (const [headers, status, code] of [
			[{}, 401, 'A-UA'],
			[other, 403, 'A-NATR'],
		] as const) {
			for (const method of ['GET', 'POST', 'DELETE'] as const) {
				const res = await call(
					method,
					method === 'DELETE' ? 'x' : '',
					method === 'POST' ? {} : undefined,
					headers
				);
				expect(res.statusCode).toBe(status);
				expect(res.json()).toEqual({ code });
			}
		}
	});
});
