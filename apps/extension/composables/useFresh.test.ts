import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope } from 'vue';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { randomId } from '@wirelock/core';
import { closePages, openVault } from '../test/pages';
import {
	CODE,
	CloudWindow,
	LOGIN,
	ORIGIN,
	TestServer,
	backWith,
	signIn,
} from '../test/server';
import { keepNull } from '../test/storage';
import { loginItem } from '../utils/server';
import type { Fresh } from './useFresh';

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
	// As the component which shows it
	const scope = effectScope();
	return { page, scope, fresh: scope.run(() => useFresh())! };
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

it('does nothing after the password once its view is gone', async () => {
	const { fresh, scope } = await open();
	fresh.ask();
	fresh.password.value = LOGIN.password;
	server.after = ({ path }) => {
		if (path.includes('sign-in/email')) scope.stop();
	};
	const task = vi.fn(async () => {});
	await expect(fresh.run(task)).resolves.toBe(false);
	expect(task).not.toHaveBeenCalled();
});

it('goes on with what has begun when its view goes', async () => {
	const { fresh, scope } = await open();
	const task = vi.fn(async () => scope.stop());
	await expect(fresh.run(task)).resolves.toBe(true);
	expect(task).toHaveBeenCalledTimes(1);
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
		expect(fresh.failure.value).toEqual({
			title: 'cloud.otherAccount',
			text: 'cloud.otherAccountText',
		});
		expect(task).not.toHaveBeenCalled();
		expect(await loginItem.getValue()).toEqual(before);
	});

	it('asks which account once the user wants another', async () => {
		const { fresh } = await open();
		const { id } = cloud;
		cloud.id = 'person-2';
		fresh.ask();
		const task = vi.fn(async () => {});
		await expect(fresh.run(task)).resolves.toBe(false);
		let ran: Promise<boolean> | undefined;
		fresh.useOther(() => {
			ran = fresh.run(task);
		});
		await expect(ran).resolves.toBe(false);
		cloud.id = id;
		await expect(fresh.run(task)).resolves.toBe(true);
		expect(cloud.opened.map(({ query }) => query.get('prompt'))).toEqual([
			null,
			'select_account',
			null,
		]);
	});

	it.each([
		['the form refuses it', () => {}],
		['it asks anew', (fresh: Fresh) => fresh.ask()],
	])('forgets that wish if %s', async (_, submit) => {
		const { fresh } = await open();
		fresh.ask();
		fresh.useOther(() => submit(fresh));
		await expect(fresh.run(vi.fn(async () => {}))).resolves.toBe(true);
		expect(cloud.opened.map(({ query }) => query.get('prompt'))).toEqual([
			null,
		]);
	});

	it('does nothing for the next person with that address', async () => {
		const { fresh } = await open();
		server.data.data.keys = null;
		cloud.id = 'person-2';
		fresh.ask();
		const task = vi.fn(async () => {});
		await expect(fresh.run(task)).resolves.toBe(false);
		expect(fresh.failure.value).toEqual({
			title: 'cloud.otherAccount',
			text: 'cloud.otherAccountText',
		});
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

	it('lets the user stop waiting at once, also before the window is there', async () => {
		const { fresh } = await open();
		const loaded = Promise.withResolvers<void>();
		cloud.loads = () => loaded.promise;
		const before = await loginItem.getValue();
		fresh.ask();
		const task = vi.fn(async () => {});
		const ran = fresh.run(task);
		await vi.waitFor(() => expect(cloud.opened).toHaveLength(1));
		expect(fresh.waits.value).toBe(true);
		fresh.stop();
		await expect(ran).resolves.toBe(false);
		expect(fresh.waits.value).toBe(false);
		expect(fresh.asks.value).toBe('cloud');
		expect(fresh.failure.value).toBeUndefined();
		loaded.resolve();
		await vi.waitFor(() => expect(cloud.closed).toHaveLength(1));
		expect(task).not.toHaveBeenCalled();
		expect(await loginItem.getValue()).toEqual(before);
	});

	it('deletes nothing after the user has stopped waiting', async () => {
		const { page, fresh } = await open();
		fresh.ask();
		cloud.during = () => fresh.stop();
		await expect(
			fresh.confirm(undefined, (origin, password, code, signal) =>
				page.auth.resetVault({ origin, password, code, signal })
			)
		).resolves.toBe(false);
		await new Promise((done) => setTimeout(done, 50));
		expect(server.data.data.keys).not.toBeNull();
	});

	it('ends the attempt when its view goes while the window is open', async () => {
		const { fresh, scope } = await open();
		const before = await loginItem.getValue();
		fresh.ask();
		cloud.during = () => scope.stop();
		const task = vi.fn(async () => {});
		await expect(fresh.run(task)).resolves.toBe(false);
		await new Promise((done) => setTimeout(done, 50));
		expect(task).not.toHaveBeenCalled();
		expect(await loginItem.getValue()).toEqual(before);
	});

	it('does not go on when its view goes after the window is done', async () => {
		const { fresh, scope } = await open();
		const { useServer } = await import('./useServer');
		const run = fresh.confirm(
			undefined,
			async (origin, password, code, signal) => {
				const result = await useServer().confirmFresh(
					origin,
					password,
					code,
					signal
				);
				scope.stop();
				return result;
			}
		);
		await expect(run).resolves.toBe(false);
		expect(cloud.opened).toHaveLength(1);
	});

	it('deletes nothing when its view goes after the window is done', async () => {
		const { page, fresh, scope } = await open();
		fresh.ask();
		const before = (await loginItem.getValue())!.token;
		// Read right before the deletion, when the new login is stored
		server.after = async ({ method, path }) => {
			if (method !== 'GET' || !path.endsWith('/keys/me')) return;
			if ((await loginItem.getValue())!.token !== before) scope.stop();
		};
		await expect(
			fresh.confirm(undefined, (origin, password, code, signal) =>
				page.auth.resetVault({ origin, password, code, signal })
			)
		).resolves.toBe(false);
		expect(cloud.opened).toHaveLength(1);
		expect(server.data.data.keys).not.toBeNull();
		expect(page.app.state.value).toBe('open');
	});

	it('waits no longer once the window is done', async () => {
		const { page, fresh } = await open();
		fresh.ask();
		const seen: boolean[] = [];
		server.after = async ({ method }) => {
			if (method !== 'DELETE') return;
			await new Promise((done) => setTimeout(done, 20));
			seen.push(fresh.waits.value);
		};
		await expect(
			fresh.confirm(undefined, (origin, password, code, signal) =>
				page.auth.resetVault({ origin, password, code, signal })
			)
		).resolves.toBe(true);
		expect(seen).toEqual([false]);
	});

	it('says why WireCloud refuses, and does not go on', async () => {
		const { fresh } = await open();
		fresh.ask();
		cloud.answer = (query) =>
			backWith(query, { error: 'account_suspended' });
		const task = vi.fn(async () => {});
		await expect(fresh.run(task)).resolves.toBe(false);
		expect(fresh.failure.value?.title).toBe('cloud.suspended');
		expect(task).not.toHaveBeenCalled();
	});

	it('opens no window at a server with accounts of its own by now', async () => {
		const { fresh } = await open();
		server.authMode = 'local';
		fresh.ask();
		await expect(fresh.run(vi.fn())).resolves.toBe(false);
		expect(fresh.failure.value).toEqual({ text: 'fresh.otherWay' });
		expect(cloud.opened).toEqual([]);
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

it('says so if the server signs people in through WireCloud by now', async () => {
	const { fresh } = await open();
	server.intercept = ({ path }) =>
		path.startsWith('/api/auth/sign-in')
			? Response.json({ code: 'NF' }, { status: 404 })
			: undefined;
	fresh.ask();
	fresh.password.value = LOGIN.password;
	await expect(fresh.run(vi.fn())).resolves.toBe(false);
	expect(fresh.failure.value).toEqual({ text: 'fresh.otherWay' });
});
