import { execFile } from 'node:child_process';
import { beforeEach, describe, expect, it } from 'vitest';
import prisma from '../src/database.js';
import {
	auth,
	bearerOf,
	enableTwoFactor,
	signIn,
	signUp,
	userOf,
} from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { newMember, newOrg, newVault, vaultOf } from './helpers/orgs.js';
import { Device, epochsOf, id, item, newUser, send } from './helpers/sync.js';

beforeEach(resetDb);

const run = (script: string, ...args: string[]) =>
	new Promise<{ code: unknown; out: string; err: string }>((resolve) => {
		execFile(
			'npx',
			['tsx', `src/scripts/${script}.ts`, ...args],
			(error, out, err) => resolve({ code: error?.code ?? 0, out, err })
		);
	});

describe('scripts', { timeout: 30_000 }, () => {
	it('reset-password prints a code that works once', async () => {
		await signUp();
		const { code, out } = await run('reset-password', 'A@example.com');
		expect(code).toBe(0);
		const otp = /\b\d{6}\b/.exec(out)![0];
		// A request by anyone does not make it void.
		await auth('email-otp/request-password-reset', {
			email: 'a@example.com',
		});
		const reset = () =>
			auth('email-otp/reset-password', {
				email: 'a@example.com',
				otp,
				password: 'login password 2',
			});
		expect((await reset()).statusCode).toBe(200);
		expect((await reset()).statusCode).toBe(400);
		const res = await signIn('a@example.com', 'login password 2');
		expect(res.statusCode).toBe(200);
	});

	it('reset-2fa switches it off and ends all sessions', async () => {
		const { headers } = await enableTwoFactor(bearerOf(await signUp()));
		const other = await enableTwoFactor(
			bearerOf(await signUp('b@example.com'))
		);
		const { code } = await run('reset-2fa', 'A@example.com');
		expect(code).toBe(0);
		expect(await userOf(headers)).toBeUndefined();
		expect(await prisma.twoFactor.count()).toBe(1);
		expect(await userOf(bearerOf(await signIn()))).toBeDefined();
		expect(await userOf(other.headers)).toBeDefined();
	});

	it('after-restore gives every vault a new epoch and ends all sessions', async () => {
		const me = await newUser('a@example.com', 'a', 'b');
		const other = await newUser('b@example.com', 'c');
		await send(me, item('x', 'a'));
		const device = new Device(me);
		await device.sync();
		const { code, out } = await run('after-restore');
		expect([code, out]).toEqual([
			0,
			'3 vaults will sync as a whole, everyone has to sign in again\n',
		]);
		// A session that was ended after the backup would work again.
		expect(await userOf(me.headers)).toBeUndefined();
		me.headers = bearerOf(await signIn());
		const before = { ...me.epochs, ...other.epochs };
		const after = {
			...(await epochsOf(me.userId)),
			...(await epochsOf(other.userId)),
		};
		expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
		expect(
			new Set([...Object.values(before), ...Object.values(after)]).size
		).toBe(6);
		const answer = await device.page();
		expect(answer.vaults).toMatchObject([
			{ id: id('a'), full: true, items: [{ id: id('x') }] },
			{ id: id('b'), full: true },
		]);
	});

	it('after-restore gives vaults of organisations a new epoch, too', async () => {
		const olga = await newMember('olga', await newOrg(), 'owner');
		await newVault(olga, 'v');
		const { epoch } = await vaultOf('v');
		const { code, out } = await run('after-restore');
		expect([code, out]).toEqual([
			0,
			expect.stringMatching(/^2 vaults /) as string,
		]);
		expect((await vaultOf('v')).epoch).not.toBe(epoch);
	});

	it.each(['reset-password', 'reset-2fa'])(
		'%s fails for an unknown address',
		async (script) => {
			for (const args of [['b@example.com'], []]) {
				const { code, out, err } = await run(script, ...args);
				expect(code).toBe(1);
				expect(out).toBe('');
				expect(err).toBe('no account with this e-mail address\n');
			}
		}
	);
});
