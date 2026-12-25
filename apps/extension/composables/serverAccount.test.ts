// The account of a vault whose place is the server
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { randomId, type AccountRecord } from '@wirelock/core';
import {
	NEW_PASSWORD,
	PASSWORD,
	bookmark,
	closePages,
	onOtherDevice,
	openPage,
	openVault,
	session,
} from '../test/pages';
import { CODE, LOGIN, ORIGIN, TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';
import { loginItem } from '../utils/server';
import { readPending } from '../utils/serverArea';
import { runSync } from '../utils/syncRunner';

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

const all = () => browser.storage.local.get<Record<string, unknown>>(null);
const copy = async () =>
	Object.entries(await all()).filter(([key]) => key.startsWith('srv:wl1:'));
const account = async () =>
	(await copy()).find(([key]) => key.includes(':account:'))?.[1] as
		AccountRecord | undefined;
const keys = () => server.data.data.keys!;
const openServer = async () => {
	await signIn(server);
	const page = await openPage();
	await page.app.openServer();
	return page;
};

describe('setting up', () => {
	it('makes the keys on the server, with one vault', async () => {
		const page = await openPage();
		await expect(page.app.openServer()).resolves.toBe('empty');
		await expect(
			page.app.completeSetup('server', PASSWORD, 'Private')
		).resolves.toBe('created');
		expect(page.app.state.value).toBe('recoveryKey');
		expect(await account()).toEqual(keys().record);
		expect(server.data.data.vaults.size).toBe(1);
		expect(await readPending()).toEqual({});
		await page.auth.acknowledgeRecoveryKey();
		expect(keys().record).not.toHaveProperty('pending');
		expect(page.app.state.value).toBe('open');
	});

	it('unlocks what another device has made meanwhile', async () => {
		await onOtherDevice(async () => {
			await signIn(server);
			await openVault('server');
		});
		const page = await openPage();
		await expect(
			page.app.completeSetup('server', NEW_PASSWORD, 'Private')
		).resolves.toBe('exists');
		expect(page.app.state.value).toBe('locked');
		await expect(page.auth.unlock(NEW_PASSWORD)).resolves.toBe(false);
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
	});

	it('goes on after a lost answer, with the key shown again', async () => {
		const page = await openPage();
		server.after = ({ path }) => {
			if (path.endsWith('/keys/me')) throw new TypeError('lost');
		};
		const setUp = () =>
			page.app.completeSetup('server', PASSWORD, 'Private');
		await expect(setUp()).rejects.toThrow('unreachable');
		expect(page.app.state.value).toBe('setup');
		server.after = () => {};
		await expect(setUp()).resolves.toBe('exists');
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
		expect(page.app.state.value).toBe('recoveryKey');
	});

	it('leaves a vault on this device alone', async () => {
		const page = await openVault('local');
		const refused = { code: 'occupied' };
		await expect(page.app.openServer()).rejects.toMatchObject(refused);
		await expect(
			page.app.completeSetup('server', PASSWORD, 'Private')
		).rejects.toMatchObject(refused);
		expect(server.calls).toEqual([]);
		expect(page.app.savingMethod.value).toBe('local');
	});

	it('makes no second account beside that of the login', async () => {
		const page = await openVault('server');
		await page.auth.lock();
		await expect(
			page.app.completeSetup('server', NEW_PASSWORD, 'Other', true)
		).rejects.toMatchObject({ code: 'occupied' });
		expect(server.data.data.vaults.size).toBe(1);
	});
});

describe('the master password', () => {
	it('changes on the server, then here', async () => {
		const page = await openVault('server');
		const { recovery } = keys().record;
		await expect(
			page.auth.changePassword(PASSWORD, NEW_PASSWORD)
		).resolves.toBe(true);
		expect(await account()).toEqual(keys().record);
		expect(keys().record.recovery).toEqual(recovery);
		const put = server.calls.find(({ method }) => method === 'PUT');
		expect(put).toBeDefined();
		expect(server.calls.at(-1)!.body).toMatchObject({
			change: { password: keys().record.password },
		});
		expect(JSON.stringify(server.calls)).not.toContain(NEW_PASSWORD);
		await page.auth.lock();
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(false);
		await expect(page.auth.unlock(NEW_PASSWORD)).resolves.toBe(true);
	});

	it.each([
		['offline', () => (server.isDown = true), 'unreachable'],
		['without a fresh session', () => server.age(), 'A-RA'],
		['signed out', () => server.expire(), 'A-UA'],
	])('does not change %s', async (_, prepare, message) => {
		const page = await openVault('server');
		const before = await account();
		prepare();
		await expect(
			page.auth.changePassword(PASSWORD, NEW_PASSWORD)
		).rejects.toThrow(message);
		await expect(page.auth.createRecoveryKey()).rejects.toThrow();
		expect(await account()).toEqual(before);
		expect(keys().record).toEqual(before);
		expect(page.app.state.value).toBe('open');
		await page.auth.lock();
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
	});

	it('does not replace a change of another device', async () => {
		await openVault('server');
		await onOtherDevice(async () => {
			const other = await openServer();
			await other.auth.unlock(PASSWORD);
			await other.auth.changePassword(PASSWORD, NEW_PASSWORD);
		});
		const page = await openPage();
		const { password } = keys().record;
		await expect(
			page.auth.changePassword(PASSWORD, 'a third one')
		).rejects.toMatchObject({ code: 'S-CF' });
		expect(keys().record.password).toEqual(password);
	});

	it('counts here after the next sync if the answer was lost', async () => {
		const page = await openVault('server');
		server.after = ({ method }) => {
			if (method === 'PUT') throw new TypeError('lost');
		};
		await expect(
			page.auth.changePassword(PASSWORD, NEW_PASSWORD)
		).rejects.toThrow('unreachable');
		server.after = () => {};
		await runSync();
		await page.auth.lock();
		await expect(page.auth.unlock(NEW_PASSWORD)).resolves.toBe(true);
	});
});

describe('a record which the server has replaced', () => {
	it('counts beside the old one until it has opened once', async () => {
		await openVault('server');
		await onOtherDevice(async () => {
			const other = await openServer();
			await other.auth.unlock(PASSWORD);
			await other.auth.changePassword(PASSWORD, NEW_PASSWORD);
		});
		const page = await openPage();
		await runSync();
		expect(await account()).toEqual(keys().record);
		await page.auth.lock();
		await expect(page.auth.unlock('wrong one')).resolves.toBe(false);
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
		await page.auth.lock();
		await expect(page.auth.unlock(NEW_PASSWORD)).resolves.toBe(true);
		await page.auth.lock();
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(false);
	});

	it('does not keep the user out if nothing opens it', async () => {
		const page = await openVault('server');
		const recoveryKey = await (async () => {
			await page.auth.createRecoveryKey();
			const key = page.auth.pendingRecoveryKey.value!;
			await page.auth.acknowledgeRecoveryKey();
			return key;
		})();
		const swap = async (n: number) => {
			const { password } = keys().record;
			const data = password.data.replace(/.$/, n % 2 ? 'A' : 'Q');
			const wrap = { ...password, data, salt: 'A'.repeat(22) };
			server.data.data.keys = {
				...keys(),
				record: { ...keys().record, password: wrap, recovery: wrap },
				revision: keys().revision + 1,
			};
			await runSync();
		};
		// Also after a second one
		await swap(1);
		await swap(2);
		await page.auth.lock();
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
		await page.auth.lock();
		await expect(
			page.auth.recover(recoveryKey, NEW_PASSWORD)
		).resolves.toBe(true);
		expect(await account()).toEqual(keys().record);
		await page.auth.lock();
		await expect(page.auth.unlock(NEW_PASSWORD)).resolves.toBe(true);
	});
});

describe('the recovery key', () => {
	it('changes together with the password', async () => {
		const page = await openVault('server');
		await page.auth.createRecoveryKey();
		const key = page.auth.pendingRecoveryKey.value!;
		await page.auth.acknowledgeRecoveryKey();
		await page.auth.lock();
		await expect(page.auth.recover(key, NEW_PASSWORD)).resolves.toBe(true);
		expect(await account()).toEqual(keys().record);
		const next = page.auth.pendingRecoveryKey.value!;
		await page.auth.acknowledgeRecoveryKey();
		await page.auth.lock();
		await expect(page.auth.recover(key, PASSWORD)).resolves.toBe(false);
		await expect(page.auth.recover(next, PASSWORD)).resolves.toBe(true);
	});

	it('changes nothing offline, and does not unlock', async () => {
		const page = await openVault('server');
		await page.auth.createRecoveryKey();
		const key = page.auth.pendingRecoveryKey.value!;
		await page.auth.acknowledgeRecoveryKey();
		await page.auth.lock();
		const before = await account();
		server.isDown = true;
		await expect(page.auth.recover(key, NEW_PASSWORD)).rejects.toThrow(
			'unreachable'
		);
		expect(await account()).toEqual(before);
		expect(page.app.state.value).toBe('locked');
	});

	it('can be acknowledged offline', async () => {
		const page = await openVault('server');
		await page.auth.createRecoveryKey();
		server.isDown = true;
		await page.auth.acknowledgeRecoveryKey();
		expect(page.app.state.value).toBe('open');
		await page.auth.lock();
		await page.auth.unlock(PASSWORD);
		expect(page.app.state.value).toBe('open');
	});
});

describe('a reset', () => {
	it('takes the login password, and the server goes first', async () => {
		const page = await openVault('server');
		await page.add(bookmark(randomId()));
		const before = await copy();
		await expect(page.auth.resetVault()).rejects.toMatchObject({
			code: 'A-RA',
		});
		await expect(page.auth.resetVault('wrong')).rejects.toMatchObject({
			code: 'INVALID_EMAIL_OR_PASSWORD',
		});
		server.isDown = true;
		await expect(page.auth.resetVault(LOGIN.password)).rejects.toThrow(
			'unreachable'
		);
		server.isDown = false;
		server.needsCode = true;
		await expect(page.auth.resetVault(LOGIN.password)).resolves.toBe(
			'code'
		);
		expect(await copy()).toEqual(before);
		expect(keys()).not.toBeNull();

		await expect(page.auth.resetVault(LOGIN.password, CODE)).resolves.toBe(
			'done'
		);
		expect(server.data.data.keys).toBeNull();
		expect(Object.keys(await all()).sort()).not.toContain('srv:pending');
		expect(await copy()).toEqual([]);
		expect(await session()).toEqual({});
		await vi.waitFor(() => expect(page.app.state.value).toBe('setup'));
		// The login stays, for a new vault
		await expect(
			page.app.completeSetup('server', NEW_PASSWORD, 'New')
		).resolves.toBe('created');
	});

	it('is done if only the answer of the server was lost', async () => {
		const page = await openVault('server');
		server.after = ({ method }) => {
			if (method === 'DELETE') throw new TypeError('lost');
		};
		await expect(page.auth.resetVault(LOGIN.password)).rejects.toThrow();
		expect(await copy()).not.toEqual([]);
		server.after = () => {};
		await expect(page.auth.resetVault(LOGIN.password)).resolves.toBe(
			'done'
		);
		expect(await copy()).toEqual([]);
	});
});

describe('signing out', () => {
	const useServer = async () => (await import('./useServer')).useServer();

	it('removes the copy, the login and the permission', async () => {
		const page = await openVault('server');
		const removed: unknown[] = [];
		Object.assign(fakeBrowser.permissions, {
			remove: async (what: unknown) => removed.push(what),
		});
		const { signOut } = await useServer();
		await page.add(bookmark(randomId()));
		await expect(signOut()).rejects.toMatchObject({ code: 'unsent' });
		expect(await loginItem.getValue()).not.toBeNull();
		await runSync();
		await signOut();
		expect(
			Object.entries(await all()).filter(
				([key, value]) => key.startsWith('srv:') && value !== null
			)
		).toEqual([]);
		expect(await session()).toEqual({});
		expect(removed).toEqual([{ origins: [`${ORIGIN}/*`] }]);
		expect(server.calls.at(-1)!.path).toBe('/api/auth/sign-out');
		await vi.waitFor(() => expect(page.app.state.value).toBe('setup'));
	});

	it('works offline, and drops unsent changes only on request', async () => {
		const page = await openVault('server');
		await page.add(bookmark(randomId()));
		server.isDown = true;
		const { signOut } = await useServer();
		await signOut(true);
		expect(await copy()).toEqual([]);
	});
});

it('tells the dialogs whether the server can be reached', async () => {
	const page = await openVault('server');
	const { isCutOff } = page.app;
	await vi.waitFor(() => expect(isCutOff.value).toBe(false));
	server.isDown = true;
	await runSync().catch(() => {});
	await vi.waitFor(() => expect(isCutOff.value).toBe(true));
	server.isDown = false;
	await runSync();
	await vi.waitFor(() => expect(isCutOff.value).toBe(false));
	server.expire();
	await runSync().catch(() => {});
	await vi.waitFor(() => expect(isCutOff.value).toBe(true));
	await page.auth.lock();
	await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
});
