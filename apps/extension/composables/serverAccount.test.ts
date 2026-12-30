// The account of a vault whose place is the server
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watch } from 'vue';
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
import { runSync, statusItem, withSyncLock } from '../utils/syncRunner';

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

	it('goes to the recovery key without showing the unlock screen', async () => {
		const page = await openPage();
		const states: string[] = [];
		watch(page.app.state, (state) => states.push(state), { flush: 'sync' });
		await page.app.completeSetup('server', PASSWORD, 'Private');
		expect(states).toEqual(['recoveryKey']);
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

	it('leaves one alone which another window makes meanwhile', async () => {
		await onOtherDevice(async () => {
			await signIn(server);
			await openVault('server');
		});
		const page = await openPage();
		// As that window leaves it, once the server has answered
		let made: Promise<void> | undefined;
		server.after = () => {
			made ??= browser.storage.local.set({
				savingMethod: 'local',
				'wl1:account:other': keys().record,
			});
		};
		await expect(page.app.openServer()).rejects.toMatchObject({
			code: 'occupied',
		});
		expect(await all()).toMatchObject({ savingMethod: 'local' });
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
		// Nothing but its own part
		expect(server.calls.at(-1)!.body).toHaveProperty('change', {
			password: keys().record.password,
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

// A record of a hostile server: nothing opens its wraps
async function bringBogus(
	parts: ('password' | 'recovery')[] = ['password', 'recovery']
) {
	const { password } = keys().record;
	const wrap = { ...password, salt: 'A'.repeat(22) };
	const bogus = Object.fromEntries(parts.map((part) => [part, wrap]));
	server.data.data.keys = {
		...keys(),
		record: { ...keys().record, ...bogus },
		revision: keys().revision + 1,
	};
	await runSync();
}
async function newRecoveryKey(page: Awaited<ReturnType<typeof openPage>>) {
	await page.auth.createRecoveryKey();
	const key = page.auth.pendingRecoveryKey.value!;
	await page.auth.acknowledgeRecoveryKey();
	return key;
}

describe('a hostile record, while the page is unlocked', () => {
	it.each([false, true])(
		'locks nobody out when the key is acknowledged, offline: %s',
		async (offline) => {
			const page = await openPage();
			await page.app.completeSetup('server', PASSWORD, 'Private');
			const key = page.auth.pendingRecoveryKey.value!;
			await bringBogus();
			server.isDown = offline;
			await page.auth.acknowledgeRecoveryKey();
			server.isDown = false;
			await page.auth.lock();
			await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
			await page.auth.lock();
			await expect(page.auth.recover(key, NEW_PASSWORD)).resolves.toBe(
				true
			);
		}
	);

	it('leaves the password when a recovery key is created', async () => {
		const page = await openVault('server');
		const old = await newRecoveryKey(page);
		await bringBogus();
		const key = await newRecoveryKey(page);
		await page.auth.lock();
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
		await page.auth.lock();
		await expect(page.auth.recover(old, NEW_PASSWORD)).resolves.toBe(false);
		await expect(page.auth.recover(key, NEW_PASSWORD)).resolves.toBe(true);
		// Both parts are of this device now
		await page.auth.lock();
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(false);
	});

	it('leaves the recovery key when the password changes', async () => {
		const page = await openVault('server');
		const key = await newRecoveryKey(page);
		await bringBogus();
		await expect(
			page.auth.changePassword(PASSWORD, NEW_PASSWORD)
		).resolves.toBe(true);
		await page.auth.lock();
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(false);
		await expect(page.auth.recover(key, 'a third one')).resolves.toBe(true);
	});
});

it('keeps the password when the recovery key opens but nobody answers', async () => {
	const page = await openVault('server');
	const key = await newRecoveryKey(page);
	await bringBogus(['password']);
	await page.auth.lock();
	server.isDown = true;
	await expect(page.auth.recover(key, NEW_PASSWORD)).rejects.toThrow(
		'unreachable'
	);
	await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
	await page.auth.lock();
	server.isDown = false;
	await expect(page.auth.recover(key, NEW_PASSWORD)).resolves.toBe(true);
	await page.auth.lock();
	await expect(page.auth.unlock(PASSWORD)).resolves.toBe(false);
});

describe('a restored server with older keys', () => {
	const backup = () => structuredClone(server.data.data);
	const restore = async (data: ReturnType<typeof backup>) => {
		server.data.restore(data);
		await expect(runSync()).resolves.toMatchObject({ keys: 'older' });
	};

	it('gets the new password, and the next device opens with it', async () => {
		const page = await openVault('server');
		const data = backup();
		server.data.seconds = 100;
		await page.auth.changePassword(PASSWORD, NEW_PASSWORD);
		await restore(data);
		await expect(
			page.auth.changePassword(NEW_PASSWORD, 'a third one')
		).resolves.toBe(true);
		expect((await statusItem.getValue()).keys).toBeUndefined();
		await expect(runSync()).resolves.not.toHaveProperty('keys', 'older');
		expect(await account()).toEqual(keys().record);
		await onOtherDevice(async () => {
			const other = await openServer();
			await expect(other.auth.unlock('a third one')).resolves.toBe(true);
		});
	});

	// What another device can open, which has only the server
	const opensElsewhere = (password: string, recoveryKey?: string) =>
		onOtherDevice(async () => {
			const other = await openServer();
			await expect(other.auth.unlock(password)).resolves.toBe(true);
			await other.auth.lock();
			if (recoveryKey)
				await expect(
					other.auth.recover(recoveryKey, PASSWORD)
				).resolves.toBe(true);
		});
	const lose = () => {
		server.data.seconds = 200;
		server.after = ({ method }) => {
			if (method === 'PUT') throw new TypeError('lost');
		};
	};

	it.each([false, true])(
		'gets a newer recovery key with the password, answer lost: %s',
		async (isLost) => {
			const page = await openVault('server');
			const data = backup();
			server.data.seconds = 100;
			const key = await newRecoveryKey(page);
			await restore(data);
			if (isLost) lose();
			const changed = page.auth.changePassword(PASSWORD, NEW_PASSWORD);
			if (isLost) await expect(changed).rejects.toThrow('unreachable');
			else await expect(changed).resolves.toBe(true);
			server.after = () => {};
			await expect(runSync()).resolves.not.toHaveProperty(
				'keys',
				'older'
			);
			expect(await account()).toEqual(keys().record);
			await page.auth.lock();
			await expect(page.auth.unlock(NEW_PASSWORD)).resolves.toBe(true);
			await opensElsewhere(NEW_PASSWORD, key);
		}
	);

	it.each([false, true])(
		'gets a newer password with the recovery key, answer lost: %s',
		async (isLost) => {
			const page = await openVault('server');
			const data = backup();
			server.data.seconds = 100;
			await page.auth.changePassword(PASSWORD, NEW_PASSWORD);
			await restore(data);
			if (isLost) lose();
			const created = page.auth.createRecoveryKey();
			if (isLost) await expect(created).rejects.toThrow('unreachable');
			else await created;
			server.after = () => {};
			await expect(runSync()).resolves.not.toHaveProperty(
				'keys',
				'older'
			);
			expect(await account()).toEqual(keys().record);
			await page.auth.lock();
			await expect(page.auth.unlock(PASSWORD)).resolves.toBe(false);
			await expect(page.auth.unlock(NEW_PASSWORD)).resolves.toBe(true);
			// Shown again if the answer was lost
			const key = page.auth.pendingRecoveryKey.value!;
			await opensElsewhere(NEW_PASSWORD, key);
		}
	);

	it('gets nothing which has never opened here', async () => {
		const page = await openVault('server');
		const key = await newRecoveryKey(page);
		const data = backup();
		server.data.seconds = 100;
		await bringBogus();
		await restore(data);
		await page.auth.changePassword(PASSWORD, NEW_PASSWORD);
		expect(await account()).toEqual(keys().record);
		await opensElsewhere(NEW_PASSWORD, key);
	});

	it('does not hold up the acknowledgement of a key', async () => {
		const page = await openPage();
		await page.app.completeSetup('server', PASSWORD, 'Private');
		const data = backup();
		server.data.seconds = 100;
		await page.auth.changePassword(PASSWORD, NEW_PASSWORD);
		await restore(data);
		await page.auth.acknowledgeRecoveryKey();
		expect(page.app.state.value).toBe('open');
		// Only here: else the older password would count as current
		await expect(runSync()).resolves.toMatchObject({ keys: 'older' });
		await page.auth.changePassword(NEW_PASSWORD, 'a third one');
		expect(keys().record).not.toHaveProperty('pending');
	});

	it('keeps the key which waits there if another one was shown', async () => {
		const page = await openPage();
		await page.app.completeSetup('server', PASSWORD, 'Private');
		const data = backup();
		server.data.seconds = 100;
		await page.auth.createRecoveryKey();
		await restore(data);
		await page.auth.acknowledgeRecoveryKey();
		expect(page.app.state.value).toBe('open');
		expect(keys().record).toHaveProperty('pending');
	});

	it('takes no change for another account', async () => {
		const page = await openVault('server');
		const before = await account();
		server.data.data.keys = { ...keys(), accountId: randomId() };
		await expect(
			page.auth.changePassword(PASSWORD, NEW_PASSWORD)
		).rejects.toMatchObject({ code: 'otherAccount' });
		expect(await account()).toEqual(before);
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

	// SECURITY.md names it: a device keeps the record before a change from outside
	it.each([false, true])(
		'opens another device after it was replaced, until the password has: %s',
		async (isUnlocked) => {
			const old = await newRecoveryKey(await openVault('server'));
			await onOtherDevice(async () => {
				const other = await openServer();
				await other.auth.unlock(PASSWORD);
				await newRecoveryKey(other);
			});
			await signIn(server);
			const page = await openPage();
			await runSync();
			await page.auth.lock();
			if (isUnlocked) {
				await page.auth.unlock(PASSWORD);
				await page.auth.lock();
			}
			// Not without the server
			server.isDown = true;
			if (!isUnlocked)
				await expect(
					page.auth.recover(old, NEW_PASSWORD)
				).rejects.toThrow('unreachable');
			expect(page.app.state.value).toBe('locked');
			server.isDown = false;
			await expect(page.auth.recover(old, NEW_PASSWORD)).resolves.toBe(
				!isUnlocked
			);
		}
	);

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
	const proof = { origin: ORIGIN, password: LOGIN.password };

	it('takes the login password, and the server goes first', async () => {
		const page = await openVault('server');
		await page.add(bookmark(randomId()));
		const before = await copy();
		await expect(page.auth.resetVault()).rejects.toMatchObject({
			code: 'A-RA',
		});
		await expect(
			page.auth.resetVault({ ...proof, password: 'wrong' })
		).rejects.toMatchObject({
			code: 'INVALID_EMAIL_OR_PASSWORD',
		});
		server.isDown = true;
		await expect(page.auth.resetVault(proof)).rejects.toThrow(
			'unreachable'
		);
		server.isDown = false;
		server.needsCode = true;
		await expect(page.auth.resetVault(proof)).resolves.toBe('code');
		expect(await copy()).toEqual(before);
		expect(keys()).not.toBeNull();

		await expect(
			page.auth.resetVault({ ...proof, code: CODE })
		).resolves.toBe('done');
		expect(server.data.data.keys).toBeNull();
		expect(await readPending()).toEqual({});
		expect(await copy()).toEqual([]);
		expect(await session()).toEqual({});
		await vi.waitFor(() => expect(page.app.state.value).toBe('setup'));
		// The login stays, for a new vault
		await expect(
			page.app.completeSetup('server', NEW_PASSWORD, 'New')
		).resolves.toBe('created');
	});

	it('spares an account which is not the one here', async () => {
		const page = await openVault('server');
		const before = await copy();
		server.data.data.keys = { ...keys(), accountId: randomId() };
		await expect(page.auth.resetVault(proof)).rejects.toMatchObject({
			code: 'otherAccount',
		});
		expect(keys()).not.toBeNull();
		expect(await copy()).toEqual(before);
	});

	it('is done if only the answer of the server was lost', async () => {
		const page = await openVault('server');
		server.after = ({ method }) => {
			if (method === 'DELETE') throw new TypeError('lost');
		};
		await expect(page.auth.resetVault(proof)).rejects.toThrow();
		expect(await copy()).not.toEqual([]);
		server.after = () => {};
		await expect(page.auth.resetVault(proof)).resolves.toBe('done');
		expect(await copy()).toEqual([]);
	});
});

const useServer = async () => (await import('./useServer')).useServer();

it('keeps a permission which the new server needs too', async () => {
	const removed: unknown[] = [];
	Object.assign(fakeBrowser.permissions, {
		request: async () => true,
		remove: async (what: unknown) => removed.push(what),
	});
	const { connect } = await useServer();
	// The permission has no port
	await connect(`${ORIGIN}:8443`);
	await vi.waitFor(() =>
		expect(server.paths()).toContain('/api/auth/sign-out')
	);
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(removed).toEqual([]);
	await connect('https://other.example.com');
	await vi.waitFor(() =>
		expect(removed).toEqual([{ origins: [`${ORIGIN}/*`] }])
	);
});

it('ends "without login" with the next sign-in', async () => {
	await openVault('server');
	const { withoutLogin } = await import('../utils/enter');
	await withoutLogin.setValue(true);
	const { signIn: enter } = await useServer();
	await enter(ORIGIN, LOGIN.email, LOGIN.password);
	expect(await withoutLogin.getValue()).toBe(false);
});

describe('signing in with a copy on this device', () => {
	const other = () => {
		server.data.data.keys = { ...keys(), accountId: randomId() };
	};

	it.each([false, true])(
		'refuses the login of another account, with a code: %s',
		async (withCode) => {
			await openVault('server');
			await runSync();
			const before = await all();
			other();
			server.needsCode = withCode;
			const { signIn: enter, verifyTotp } = await useServer();
			const signedIn = enter(ORIGIN, LOGIN.email, LOGIN.password);
			if (withCode) await expect(signedIn).resolves.toBe('code');
			await expect(
				withCode ? verifyTotp(CODE) : signedIn
			).rejects.toMatchObject({ code: 'otherAccount' });
			expect(await all()).toEqual(before);
			const { path, headers } = server.calls.at(-1)!;
			expect(path).toBe('/api/auth/sign-out');
			const { token } = (await loginItem.getValue())!;
			expect(headers.get('authorization')).not.toBe(`Bearer ${token}`);
			other();
		}
	);

	it('takes that of the same account, and one without any', async () => {
		await openVault('server');
		const { signIn: enter } = await useServer();
		const token = async () => (await loginItem.getValue())!.token;
		const first = await token();
		await expect(enter(ORIGIN, LOGIN.email, LOGIN.password)).resolves.toBe(
			'signedIn'
		);
		const second = await token();
		expect(second).not.toBe(first);
		server.data.data.keys = null;
		await expect(enter(ORIGIN, LOGIN.email, LOGIN.password)).resolves.toBe(
			'signedIn'
		);
		expect(await token()).not.toBe(second);
	});
});

describe('signing out', () => {
	// What it refuses to lose, by its reason
	const refusal = async (signingOut: Promise<void>) => {
		const error: unknown = await signingOut.then(
			() => new Error('signed out'),
			(error: unknown) => error
		);
		const { LossError } = await import('./useServer');
		if (!(error instanceof LossError)) throw error;
		return error.losses;
	};
	const lossesOf = async (signingOut: Promise<void>) => [
		...(await refusal(signingOut)).keys(),
	];

	it('warns if only this device has the vault, or newer keys', async () => {
		const page = await openVault('server');
		const { signOut } = await useServer();
		const data = structuredClone(server.data.data);
		server.data.seconds = 100;
		await page.auth.changePassword(PASSWORD, NEW_PASSWORD);
		server.data.restore(data);
		await page.auth.lock();
		const older = await refusal(signOut());
		expect([...older.keys()]).toEqual(['keysOlder']);
		server.data.data.keys = null;
		server.data.data.vaults.clear();
		// Not what the user has agreed to
		const missing = await refusal(signOut(older));
		expect([...missing.keys()]).toEqual(['keysMissing']);
		expect(await copy()).not.toEqual([]);
		await signOut(missing);
		expect(await all()).not.toHaveProperty('srv:status');
		expect(await copy()).toEqual([]);
	});

	it('says that the vault was deleted if its last sync learns it', async () => {
		const page = await openVault('server');
		const { signOut } = await useServer();
		server.data.data.resets.add(page.auth.accountId.value!);
		await signOut();
		expect(await copy()).toEqual([]);
		expect(await loginItem.getValue()).toBeNull();
		expect(await statusItem.getValue()).toEqual({ reset: true });
	});

	it('names what was never sent before a copy goes which a reset has left', async () => {
		const page = await openVault('server');
		const { signOut } = await useServer();
		const id = randomId();
		await page.add(bookmark(id));
		const { data } = server.data;
		data.resets.add(data.keys!.accountId);
		data.keys = null;
		const losses = await refusal(signOut());
		expect([...losses]).toEqual([['unsent', [`wl1:item:${id}`]]]);
		expect(await copy()).not.toEqual([]);
		// It is known, whatever the server says
		server.isDown = true;
		await signOut(losses);
		expect(await copy()).toEqual([]);
		expect(await all()).not.toHaveProperty('srv:status');
	});

	it('uploads nothing after signing in again to the emptied account', async () => {
		const page = await openVault('server');
		await page.add(bookmark(randomId()));
		const { data } = server.data;
		data.resets.add(data.keys!.accountId);
		data.keys = null;
		data.vaults.clear();
		await runSync();
		const before = await copy();
		const { signIn: enter } = await useServer();
		await enter(ORIGIN, LOGIN.email, LOGIN.password);
		await runSync();
		// Also once the other device has moved there again
		data.resets.clear();
		await runSync();
		const { finish } = (await import('./useSync')).useSync();
		await finish();
		expect(data.keys).toBeNull();
		expect(data.items.size).toBe(0);
		expect(await copy()).toEqual(before);
		expect((await statusItem.getValue()).stopped).toBe(true);
	});

	it('stays stopped if the server knows of no reset when signing in', async () => {
		const page = await openVault('server');
		await page.add(bookmark(randomId()));
		const { data } = server.data;
		data.resets.add(data.keys!.accountId);
		data.keys = null;
		data.vaults.clear();
		await runSync();
		data.resets.clear();
		const { signIn: enter } = await useServer();
		await enter(ORIGIN, LOGIN.email, LOGIN.password);
		expect((await statusItem.getValue()).stopped).toBe(true);
		await runSync();
		const { finish } = (await import('./useSync')).useSync();
		await finish();
		expect(data.keys).toBeNull();
	});

	it('does not call keys lost which only wait for a merge', async () => {
		const page = await openVault('server');
		const { knownLosses } = await import('./useServer');
		const key = `wl1:account:${page.auth.accountId.value}`;
		await browser.storage.local.set({
			'srv:status': { keys: 'waiting' },
			[`srv:mark:${key}`]: { revision: 1, base: null },
		});
		expect([...(await knownLosses())]).toEqual([['unsent', [key]]]);
	});

	it('warns if the server has the vault of another account', async () => {
		await openVault('server');
		const { signOut } = await useServer();
		server.data.data.keys = { ...keys(), accountId: randomId() };
		const losses = await refusal(signOut());
		expect([...losses.keys()]).toEqual(['otherAccount']);
		expect(await copy()).not.toEqual([]);
		await signOut(losses);
		expect(await copy()).toEqual([]);
	});

	it.each([
		['down', () => void (server.isDown = true)],
		['signed out', () => server.expire()],
	])('warns if nothing can be checked: %s', async (_, end) => {
		await openVault('server');
		await runSync();
		const { signOut } = await useServer();
		end();
		const losses = await refusal(signOut());
		expect([...losses.keys()]).toEqual(['unchecked']);
		expect(await copy()).not.toEqual([]);
		await signOut(losses);
		expect(await copy()).toEqual([]);
	});

	it('knows after a sign-in that the server had lost the vault', async () => {
		const page = await openVault('server');
		await page.auth.lock();
		const { signIn: enter, signOut } = await useServer();
		server.data.data.keys = null;
		server.data.data.vaults.clear();
		await runSync();
		await enter(ORIGIN, LOGIN.email, LOGIN.password);
		server.isDown = true;
		expect(await lossesOf(signOut())).toEqual(['unchecked', 'keysMissing']);
	});

	it('names newer keys also beside unsent changes', async () => {
		const page = await openVault('server');
		const { signOut } = await useServer();
		const data = structuredClone(server.data.data);
		server.data.seconds = 100;
		await page.auth.changePassword(PASSWORD, NEW_PASSWORD);
		server.data.restore(data);
		await runSync();
		await page.add(bookmark(randomId()));
		server.isDown = true;
		const losses = await refusal(signOut());
		expect([...losses.keys()]).toEqual([
			'unchecked',
			'unsent',
			'keysOlder',
		]);
		const without = new Map(
			[...losses].filter(([loss]) => loss !== 'keysOlder')
		);
		expect(await lossesOf(signOut(without))).toContain('keysOlder');
		await signOut(losses);
		expect(await copy()).toEqual([]);
	});

	it('tells an open merge from an unsent change', async () => {
		const page = await openVault('server');
		const { signOut } = await useServer();
		await page.add(bookmark(randomId()));
		await page.add(bookmark(randomId()));
		const pending = await readPending();
		const [merge, change] = Object.keys(pending);
		await browser.storage.local.set({
			[`srv:mark:${merge}`]: {
				...Object.values(pending)[0],
				theirs: { record: null, revision: 2 },
			},
		});
		server.isDown = true;
		expect(Object.fromEntries(await refusal(signOut()))).toEqual({
			unchecked: [],
			unmerged: [merge],
			unsent: [change],
		});
	});

	it('asks again about a change made after the question', async () => {
		const page = await openVault('server');
		const { signOut } = await useServer();
		await page.add(bookmark(randomId()));
		server.isDown = true;
		const one = await refusal(signOut());
		await page.add(bookmark(randomId()));
		const two = await refusal(signOut(one));
		expect(two.get('unsent')).toHaveLength(2);
		await signOut(two);
		expect(await copy()).toEqual([]);
	});

	it('does not warn if nothing is here either', async () => {
		await expect(runSync()).resolves.toMatchObject({ keys: 'missing' });
		await (await useServer()).signOut();
		expect(await loginItem.getValue()).toBeNull();
	});

	it('waits for a sync which is running', async () => {
		await openVault('server');
		const { signOut } = await useServer();
		let release = () => {};
		const held = withSyncLock(
			() => new Promise<void>((resolve) => (release = resolve))
		);
		const done = signOut();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(await copy()).not.toEqual([]);
		release();
		await Promise.all([held, done]);
		expect(await copy()).toEqual([]);
	});

	it('removes nothing once the user has given up waiting', async () => {
		await openVault('server');
		const { signOut } = await useServer();
		for (const lock of ['wirelock-sync', 'wirelock-vault']) {
			const before = await copy();
			const { promise, resolve } = Promise.withResolvers<void>();
			const held = navigator.locks.request(lock, () => promise);
			const giveUp = new AbortController();
			const done = signOut(undefined, giveUp.signal);
			await new Promise((done) => setTimeout(done, 50));
			giveUp.abort();
			resolve();
			await expect(done).rejects.toMatchObject({ name: 'AbortError' });
			await held;
			expect(await copy()).toEqual(before);
			expect((await loginItem.getValue())?.token).toEqual(
				expect.any(String)
			);
		}
	});

	it('removes the copy, the login and the permission', async () => {
		const page = await openVault('server');
		const removed: unknown[] = [];
		Object.assign(fakeBrowser.permissions, {
			remove: async (what: unknown) => removed.push(what),
		});
		const { signOut } = await useServer();
		await page.add(bookmark(randomId()));
		// Sent on the way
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
	// Signed out: the dialogs ask for the login password
	server.expire();
	await runSync().catch(() => {});
	expect((await loginItem.getValue())?.token).toBeNull();
	expect(isCutOff.value).toBe(false);
	await page.auth.lock();
	await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
});
