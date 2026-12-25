import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { closePages, openVault } from '../test/pages';
import { CODE, LOGIN, ORIGIN, TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';
import { loginItem } from '../utils/server';

let server: TestServer;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	server = new TestServer();
	await signIn(server);
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function open() {
	const page = await openVault('server');
	const { useFresh } = await import('./useFresh');
	return { page, fresh: useFresh() };
}

it('asks for nothing while the session is fresh', async () => {
	const { page, fresh } = await open();
	await expect(fresh.run(page.auth.createRecoveryKey)).resolves.toBe(true);
	expect(fresh.asks.value).toBeUndefined();
});

it.each([
	['too old', () => server.age()],
	['over', () => server.expire()],
])('asks for password and code if it is %s, then goes on', async (_, end) => {
	const { page, fresh } = await open();
	end();
	server.needsCode = true;
	const run = () => fresh.run(page.auth.createRecoveryKey);
	await expect(run()).resolves.toBe(false);
	expect(fresh.asks.value).toBe('password');
	expect(fresh.failure.value).toBeUndefined();

	fresh.password.value = 'wrong';
	await expect(run()).resolves.toBe(false);
	expect(fresh.failure.value).toEqual({
		text: 'fresh.wrong',
		field: 'password',
	});
	fresh.password.value = LOGIN.password;
	await expect(run()).resolves.toBe(false);
	expect(fresh.asks.value).toBe('code');
	fresh.code.value = '000000';
	await expect(run()).resolves.toBe(false);
	expect(fresh.failure.value).toMatchObject({ field: 'code' });
	expect(page.app.state.value).toBe('open');

	fresh.code.value = CODE;
	await expect(run()).resolves.toBe(true);
	expect(page.app.state.value).toBe('recoveryKey');
	expect(JSON.stringify(await browser.storage.local.get(null))).not.toContain(
		LOGIN.password
	);
});

it('uses the password which the dialog has asked for', async () => {
	const { page, fresh } = await open();
	server.age();
	const { createRecoveryKey } = page.auth;
	await expect(fresh.run(createRecoveryKey, 'wrong')).resolves.toBe(false);
	await expect(fresh.run(createRecoveryKey, LOGIN.password)).resolves.toBe(
		true
	);
});

it('sends the password to no other server than the one shown', async () => {
	const { page, fresh } = await open();
	server.age();
	const run = () => fresh.run(page.auth.createRecoveryKey);
	await run();
	expect(fresh.origin.value).toBe(ORIGIN);
	await loginItem.setValue({
		origin: 'https://other.example.com',
		email: LOGIN.email,
		token: null,
	});
	server.calls.length = 0;
	fresh.password.value = LOGIN.password;
	await expect(run()).resolves.toBe(false);
	expect(fresh.failure.value).toEqual({ text: 'fresh.changed' });
	expect(server.paths()).not.toContain('/api/auth/sign-in/email');
});

it('throws what is not about the session', async () => {
	const { fresh } = await open();
	await expect(
		fresh.run(() => Promise.reject(new Error('other')))
	).rejects.toThrow('other');
});
