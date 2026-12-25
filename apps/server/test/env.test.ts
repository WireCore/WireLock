import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readEnv } from '../src/lib/env.js';

const SECRET = 's'.repeat(32);
const good = {
	PUBLIC_URL: 'https://lock.example.com',
	DATABASE_URL: 'mysql://user:password@db:3306/wirelock',
	BETTER_AUTH_SECRET: SECRET,
};
const dir = mkdtempSync(join(tmpdir(), 'env-'));
afterAll(() => rmSync(dir, { recursive: true }));

describe('readEnv', () => {
	it('fills in the defaults, also for empty values', () => {
		const defaults = {
			...good,
			REGISTRATION: 'invite',
			SMTP_PORT: 587,
			TRUST_PROXY: false,
			PORT: 8100,
		};
		expect(readEnv(good)).toEqual(defaults);
		expect(
			readEnv({ ...good, REGISTRATION: '', SMTP_HOST: '', PORT: '' })
		).toEqual(defaults);
	});

	it.each([
		['PUBLIC_URL', undefined],
		['PUBLIC_URL', 'lock.example.com'],
		['PUBLIC_URL', 'ftp://lock.example.com'],
		['PUBLIC_URL', 'https://example.com/lock'],
		['DATABASE_URL', undefined],
		['DATABASE_URL', 'postgres://user:hunter2@db/wirelock'],
		['DATABASE_URL', 'mysql://u:hunter2@db/wirelock?ssl=true'],
		['DATABASE_URL', 'mysql://u:hunter2@db/wirelock#x'],
		['DATABASE_URL', 'mysql://u:hunter2@db'],
		['DATABASE_URL', 'mysql://u:hunter2@db/'],
		['BETTER_AUTH_SECRET', undefined],
		['BETTER_AUTH_SECRET', 'x'.repeat(31)],
		['REGISTRATION', 'closed'],
		['SMTP_PORT', 'smtp'],
		['PORT', '65536'],
		['PORT', '80.5'],
		['TRUST_PROXY', 'true'],
		['TRUST_PROXY', '-1'],
		['TRUST_PROXY', '10.0.0.1, proxy'],
	])('refuses %s=%s and names only the variable', (name, value) => {
		let message = '';
		try {
			readEnv({ ...good, [name]: value });
		} catch (error) {
			message = String(error);
		}
		expect(message).toBe(`Error: missing or invalid: ${name}`);
	});

	it('needs a sender to send mails', () => {
		const mail = { ...good, SMTP_HOST: 'mail.example.com' };
		expect(() => readEnv(mail)).toThrow(/^missing or invalid: SMTP_FROM$/);
		expect(
			readEnv({ ...mail, SMTP_FROM: 'WireLock <a@example.com>' })
		).toMatchObject({ SMTP_HOST: 'mail.example.com' });
	});

	it('refuses the public secret of the development setup in production', () => {
		const dev = {
			...good,
			BETTER_AUTH_SECRET: 'dev-only-secret-wirelock-0123456789abcdef',
		};
		expect(readEnv(dev)).toMatchObject(dev);
		expect(() => readEnv({ ...dev, NODE_ENV: 'production' })).toThrow(
			/^missing or invalid: BETTER_AUTH_SECRET$/
		);
		expect(readEnv({ ...good, NODE_ENV: 'production' })).toMatchObject(
			good
		);
	});

	it('names every wrong variable', () => {
		expect(() =>
			readEnv({ ...good, PORT: 'x', REGISTRATION: 'x' })
		).toThrow('missing or invalid: REGISTRATION, PORT');
	});

	it('takes the origin of PUBLIC_URL', () => {
		const env = readEnv({
			...good,
			PUBLIC_URL: 'https://Lock.example.com/',
		});
		expect(env.PUBLIC_URL).toBe('https://lock.example.com');
	});

	it('reads a number of proxies or their addresses', () => {
		const trust = (TRUST_PROXY: string) =>
			readEnv({ ...good, TRUST_PROXY }).TRUST_PROXY;
		expect(trust('2')).toBe(2);
		expect(trust('10.0.0.1, 172.16.0.0/12,::1')).toEqual([
			'10.0.0.1',
			'172.16.0.0/12',
			'::1',
		]);
	});

	it.each(['DATABASE_URL', 'BETTER_AUTH_SECRET', 'SMTP_PASSWORD'])(
		'reads %s from a file',
		(name) => {
			const value = `mysql://u:${SECRET}@db/wirelock`;
			const file = join(dir, name);
			writeFileSync(file, `${value}\n`);
			const env = readEnv({
				...good,
				[name]: undefined,
				[`${name}_FILE`]: file,
			});
			expect(env).toMatchObject({ [name]: value });
		}
	);

	it('names the variable of a file it cannot read, not the path', () => {
		const read = () =>
			readEnv({ ...good, SMTP_PASSWORD_FILE: join(dir, 'missing') });
		expect(read).toThrow(/^missing or invalid: SMTP_PASSWORD_FILE$/);
	});
});

it('a wrong variable ends the start', { timeout: 20_000 }, async () => {
	const { code, output } = await new Promise<{
		code: unknown;
		output: string;
	}>((resolve) => {
		execFile(
			'npx',
			['tsx', 'src/index.ts'],
			{ env: { ...process.env, BETTER_AUTH_SECRET: 'hunter2' } },
			(error, stdout, stderr) =>
				resolve({ code: error?.code, output: stdout + stderr })
		);
	});
	expect(code).toBe(1);
	expect(output).toContain('missing or invalid: BETTER_AUTH_SECRET');
	expect(output).not.toContain('hunter2');
});
