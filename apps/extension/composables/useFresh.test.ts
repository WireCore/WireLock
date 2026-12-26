import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { randomId } from '@wirelock/core';
import { closePages, openVault } from '../test/pages';
import {
	CODE,
	CloudWindow,
	LOGIN,
	ORIGIN,
	TestServer,
	signIn,
} from '../test/server';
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

it('runs the task again with the password of the dialog', async () => {
	const { page, fresh } = await open();
	const task = vi.fn(page.auth.createRecoveryKey);
	const record = () => server.data.data.keys!.record.recovery;
	const before = record();
	server.age();
	await expect(fresh.run(task, 'wrong')).resolves.toBe(false);
	expect(task).toHaveBeenCalledTimes(1);
	expect(record()).toEqual(before);
	await expect(fresh.run(task, LOGIN.password)).resolves.toBe(true);
	// Still too old, so once more after the login
	expect(task).toHaveBeenCalledTimes(3);
	expect(record()).not.toEqual(before);
	expect(page.app.state.value).toBe('recoveryKey');
});

it('forgets what was typed when it asks anew', async () => {
	const { fresh } = await open();
	fresh.password.value = 'typed before';
	fresh.code.value = '123';
	fresh.ask();
	expect([fresh.password.value, fresh.code.value]).toEqual(['', '']);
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

describe('signed in through WireCloud', () => {
	let cloud: CloudWindow;
	beforeEach(async () => {
		cloud = new CloudWindow(server);
		await loginItem.setValue({
			...(await loginItem.getValue())!,
			id: cloud.id,
			cloud: true,
		});
	});
	const passwords = () =>
		server.paths().filter((path) => path.includes('sign-in/email'));

	it.each([
		['too old', () => server.age()],
		['over', () => server.expire()],
	])('asks for the window if it is %s, then goes on', async (_, end) => {
		const { page, fresh } = await open();
		end();
		const run = () => fresh.run(page.auth.createRecoveryKey);
		await expect(run()).resolves.toBe(false);
		expect(fresh.asks.value).toBe('cloud');
		expect(fresh.isFilled()).toBe(true);
		// Not before the click
		expect(cloud.opened).toEqual([]);

		cloud.during = () =>
			Promise.reject(new Error('The user did not approve access.'));
		await expect(run()).resolves.toBe(false);
		expect(fresh.asks.value).toBe('cloud');
		expect(fresh.failure.value).toBeUndefined();
		expect(page.app.state.value).toBe('open');

		cloud.during = () => {};
		await expect(run()).resolves.toBe(true);
		expect(cloud.opened).toHaveLength(2);
		expect(fresh.asks.value).toBeUndefined();
		expect(page.app.state.value).toBe('recoveryKey');
		expect(passwords()).toEqual([]);
	});

	it('does nothing with another account', async () => {
		const { fresh } = await open();
		const before = await loginItem.getValue();
		server.data.data.keys!.accountId = randomId();
		fresh.ask();
		const task = vi.fn(async () => {});
		await expect(fresh.run(task)).resolves.toBe(false);
		expect(fresh.failure.value).toEqual({ text: 'server.otherAccount' });
		expect(task).not.toHaveBeenCalled();
		expect(await loginItem.getValue()).toEqual(before);
	});

	it('does nothing for the next person with that address', async () => {
		const { fresh } = await open();
		server.data.data.keys = null;
		cloud.id = 'person-2';
		fresh.ask();
		const task = vi.fn(async () => {});
		await expect(fresh.run(task)).resolves.toBe(false);
		expect(fresh.failure.value).toEqual({ text: 'server.otherAccount' });
		expect(task).not.toHaveBeenCalled();
	});

	it.each([
		['signed out', null],
		['connected elsewhere', { origin: 'https://b.example', token: null }],
	])('says so if another window has %s', async (_, now) => {
		const { fresh } = await open();
		fresh.ask();
		cloud.during = () => loginItem.setValue(now);
		await expect(fresh.run(vi.fn())).resolves.toBe(false);
		expect(fresh.failure.value).toEqual({ text: 'fresh.changed' });
	});

	it('resets the vault without a password', async () => {
		const { page, fresh } = await open();
		fresh.ask();
		await expect(
			fresh.confirm(undefined, (origin, password, code) =>
				page.auth.resetVault({ origin, password, code })
			)
		).resolves.toBe(true);
		expect(cloud.opened).toHaveLength(1);
		expect(server.data.data.keys).toBeNull();
		expect(passwords()).toEqual([]);
	});
});
