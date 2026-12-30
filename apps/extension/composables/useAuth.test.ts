import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	NEW_PASSWORD,
	PASSWORD,
	bookmark,
	closePages,
	keyOf,
	openPage,
	vaultData,
	type NewItem,
} from '../test/pages';
import type { AccountRecord } from '@wirelock/core';

// Simulates a freshly opened popup, without a stored method: that means local
async function openPopup() {
	closePages();
	return openPage();
}
const account = async () => {
	const key = await keyOf('local', 'wl1:account:');
	return {
		key,
		record: (await vaultData('local'))[key] as AccountRecord,
	};
};

// The id of the last account also stays
async function storedKeys() {
	return Object.keys(await browser.storage.local.get(null));
}

describe('useAuth', () => {
	const area = () => browser.storage.local;

	beforeEach(() => {
		fakeBrowser.reset();
	});

	it('sets up a vault and unlocks only with the correct password', async () => {
		let { auth } = await openPopup();
		expect(await auth.hasVault(area())).toBe(false);
		await auth.setup(PASSWORD, 'local', 'Private');
		expect(auth.userKey.value).not.toBeNull();
		expect(auth.pendingRecoveryKey.value).toMatch(
			// eslint-disable-next-line security/detect-unsafe-regex -- fixed repeats, no backtracking
			/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/
		);

		({ auth } = await openPopup());
		expect(await auth.hasVault(area())).toBe(true);
		expect(await auth.unlock('falsch')).toBe(false);
		expect(auth.userKey.value).toBeNull();
		expect(await auth.unlock(PASSWORD)).toBe(true);
		expect(auth.userKey.value).not.toBeNull();
	});

	it('shows an unacknowledged recovery key again after reopening', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		const recoveryKey = auth.pendingRecoveryKey.value;

		({ auth } = await openPopup());
		await auth.unlock(PASSWORD);
		expect(auth.pendingRecoveryKey.value).toBe(recoveryKey);

		await auth.acknowledgeRecoveryKey();
		expect(auth.pendingRecoveryKey.value).toBeNull();

		({ auth } = await openPopup());
		await auth.unlock(PASSWORD);
		expect(auth.pendingRecoveryKey.value).toBeNull();
	});

	it('sets a new password with the recovery key without losing data', async () => {
		const page = await openPopup();
		let { auth } = page;
		await auth.setup(PASSWORD, 'local', 'Private');
		const recoveryKey = auth.pendingRecoveryKey.value!;
		await auth.acknowledgeRecoveryKey();
		await page.add();

		({ auth } = await openPopup());
		expect(await auth.recover('AAAA-BBBB', NEW_PASSWORD)).toBe(false);
		// Lower case and spaces are tolerated
		expect(
			await auth.recover(
				` ${recoveryKey.toLowerCase().replaceAll('-', ' ')} `,
				NEW_PASSWORD
			)
		).toBe(true);
		// The used key is replaced
		const newRecoveryKey = auth.pendingRecoveryKey.value;
		expect(newRecoveryKey).not.toBeNull();
		expect(newRecoveryKey).not.toBe(recoveryKey);

		const reopened = await openPopup();
		({ auth } = reopened);
		expect(await auth.unlock(PASSWORD)).toBe(false);
		expect(await auth.unlock(NEW_PASSWORD)).toBe(true);
		expect(await reopened.list()).toEqual([bookmark()]);

		({ auth } = await openPopup());
		expect(await auth.recover(recoveryKey, 'egal1234')).toBe(false);
	});

	it('recovers and renews its secrets in a full browser cloud', async () => {
		const page = await openPopup();
		const { auth } = page;
		await page.app.completeSetup('browsercloud', PASSWORD, 'Private');
		const recoveryKey = auth.pendingRecoveryKey.value!;
		await auth.acknowledgeRecoveryKey();
		const save = (id: string, length: number) =>
			page
				.add({ ...bookmark(id), title: 'x'.repeat(length) } as NewItem)
				.then(
					() => true,
					(error: unknown) => {
						expect(error).toMatchObject({ code: 'full' });
						return false;
					}
				);
		await save('last', 1);
		let entries = 1;
		while (await save(`b${entries}`, 4_000)) entries++;
		// Down to the last bytes
		let length = 1;
		for (let more = 4_096; more >= 1; more /= 2)
			if (await save('last', length + more)) length += more;

		await page.app.lock();
		expect(await auth.recover(recoveryKey, NEW_PASSWORD)).toBe(true);
		await auth.acknowledgeRecoveryKey();
		await auth.createRecoveryKey();
		expect(auth.pendingRecoveryKey.value).not.toBeNull();
		expect(await auth.changePassword(NEW_PASSWORD, PASSWORD)).toBe(true);

		await page.app.lock();
		expect(await auth.unlock(PASSWORD)).toBe(true);
		expect(await page.list()).toHaveLength(entries);
	});

	it('changes the password and keeps the items readable', async () => {
		const page = await openPopup();
		let { auth } = page;
		await auth.setup(PASSWORD, 'local', 'Private');
		await page.add();

		expect(await auth.changePassword('falsch', NEW_PASSWORD)).toBe(false);
		expect(await auth.changePassword(PASSWORD, NEW_PASSWORD)).toBe(true);

		const reopened = await openPopup();
		({ auth } = reopened);
		expect(await auth.unlock(PASSWORD)).toBe(false);
		expect(await auth.unlock(NEW_PASSWORD)).toBe(true);
		expect(await reopened.list()).toEqual([bookmark()]);
	});

	it('checks the password of the open account and changes nothing', async () => {
		const { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		const stored = await area().get(null);
		const session = await browser.storage.session.get(null);

		expect(await auth.checkPassword(PASSWORD)).toBe(true);
		expect(await auth.checkPassword(NEW_PASSWORD)).toBe(false);
		expect(await auth.checkPassword('')).toBe(false);

		expect(await area().get(null)).toEqual(stored);
		expect(await browser.storage.session.get(null)).toEqual(session);
		await auth.lock();
		await expect(auth.checkPassword(PASSWORD)).rejects.toMatchObject({
			code: 'locked',
		});
	});

	it('normalizes unknown lock times to 15 minutes', async () => {
		const { normalizeTimeout } = await import('../utils/session');
		expect(normalizeTimeout(0)).toBe(15);
		expect(normalizeTimeout(7)).toBe(15);
		expect(normalizeTimeout(Number.NaN)).toBe(15);
		expect(normalizeTimeout(60)).toBe(60);
		expect(normalizeTimeout(-1)).toBe(-1);
	});

	it('keeps the session without alarm until the browser closes for -1', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			let { auth } = await openPopup();
			await auth.setup(PASSWORD, 'local', 'Private');
			await auth.setSessionTimeout(-1);
			expect(await browser.alarms.getAll()).toEqual([]);

			vi.advanceTimersByTime(24 * 60 * 60_000);
			({ auth } = await openPopup());
			expect(await auth.restoreSession()).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([5, 15, 60])('stays unlocked for %i minutes', async (minutes) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const page = await openPopup();
			let { auth } = page;
			await auth.setup(PASSWORD, 'local', 'Private');
			await page.add();
			await auth.setSessionTimeout(minutes);

			vi.advanceTimersByTime((minutes - 1) * 60_000);
			const reopened = await openPopup();
			({ auth } = reopened);
			expect(await auth.restoreSession()).toBe(true);
			expect(await reopened.list()).toEqual([bookmark()]);
			// Popup open: the session is extended
			await auth.refreshSession();

			vi.advanceTimersByTime((minutes - 1) * 60_000);
			({ auth } = await openPopup());
			expect(await auth.restoreSession()).toBe(true);

			vi.advanceTimersByTime((minutes + 1) * 60_000);
			({ auth } = await openPopup());
			expect(await auth.restoreSession()).toBe(false);
			expect(auth.userKey.value).toBeNull();
			expect(await browser.storage.session.get(null)).toEqual({});
		} finally {
			vi.useRealTimers();
		}
	});

	it('ends the session on reset', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		await auth.setSessionTimeout(5);
		await auth.resetVault();
		expect(await browser.storage.session.get(null)).toEqual({});
		({ auth } = await openPopup());
		expect(await auth.restoreSession()).toBe(false);
	});

	it('locks immediately and ends the session', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		await auth.setSessionTimeout(5);

		await auth.lock();
		expect(auth.userKey.value).toBeNull();
		expect(auth.pendingRecoveryKey.value).toBeNull();
		expect(await browser.storage.session.get(null)).toEqual({});

		({ auth } = await openPopup());
		expect(await auth.restoreSession()).toBe(false);
		expect(await auth.unlock(PASSWORD)).toBe(true);
	});

	// Holds the session lock, as a refresh in another page would
	function holdSession() {
		let release!: () => void;
		const done = navigator.locks.request(
			'wirelock-session',
			() => new Promise<void>((resolve) => (release = resolve))
		);
		return async () => {
			// The lock may be granted only now
			await vi.waitFor(() => expect(release).toBeDefined());
			release();
			await done;
		};
	}

	it.each(['lock', 'resetVault'] as const)(
		'%s shows nothing as locked before the session is gone',
		async (action) => {
			const { auth } = await openPopup();
			await auth.setup(PASSWORD, 'local', 'Private');
			const release = holdSession();

			const locking = auth[action]();
			// Long enough for all that does not need the session
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(auth.userKey.value).not.toBeNull();

			await release();
			await locking;
			expect(auth.userKey.value).toBeNull();
			expect(await browser.storage.session.get(null)).toEqual({});
		}
	);

	it('locks and reports when the session cannot be ended', async () => {
		const { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		const remove = vi
			.spyOn(browser.storage.session, 'remove')
			.mockRejectedValue(new Error('broken'));

		await expect(auth.lock()).rejects.toThrow('broken');

		expect(auth.userKey.value).toBeNull();
		remove.mockRestore();
	});

	it('resets the vault completely', async () => {
		const { auth, add } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		await add();
		await area().set({ unrelated: 1 });

		await auth.resetVault();
		expect(auth.userKey.value).toBeNull();
		expect(auth.pendingRecoveryKey.value).toBeNull();
		expect(await auth.hasVault(area())).toBe(false);
		expect((await storedKeys()).sort()).toEqual(['accountId', 'unrelated']);
	});

	it('ends a session on its alarm only once it has expired', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const { auth } = await openPopup();
			await auth.setup(PASSWORD, 'local', 'Private');
			const { onSessionAlarm } = await import('../utils/session');
			await browser.alarms.clear('session-lock');

			// An alarm of an earlier expiry: the session was extended
			await onSessionAlarm();
			expect(await browser.storage.session.get(null)).not.toEqual({});
			expect(await browser.alarms.getAll()).toHaveLength(1);

			vi.advanceTimersByTime(15 * 60_000);
			await onSessionAlarm();
			expect(await browser.storage.session.get(null)).toEqual({});
		} finally {
			vi.useRealTimers();
		}
	});

	it('opens beside damaged accounts', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		const recoveryKey = auth.pendingRecoveryKey.value!;
		const { record } = await account();
		const { password } = record;
		await area().set({
			'wl1:account:a': 'x',
			'wl1:account:b': { ...record, password: 5, recovery: null },
			'wl1:account:c': {
				...record,
				password: { ...password, kdf: { m: 4194304, t: 3, p: 1 } },
			},
		});

		({ auth } = await openPopup());
		expect(await auth.unlock(PASSWORD)).toBe(true);
		await auth.lock();
		expect(await auth.unlock('wrong')).toBe(false);
		expect(await auth.recover(recoveryKey, NEW_PASSWORD)).toBe(true);
	});

	it('reports when no account can judge the secret', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		const { key, record } = await account();
		await area().set({ [key]: { ...record, password: 5 } });

		({ auth } = await openPopup());
		await expect(auth.unlock(PASSWORD)).rejects.toMatchObject({
			code: 'format',
		});
	});

	it('does not call a secret wrong which one account could not try', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'First');
		const first = await vaultData('local');
		await auth.resetVault();
		await auth.setup('another password', 'local', 'Second');
		const { record } = await account();
		await area().set({
			...first,
			'wl1:account:damaged': { ...record, password: 5, recovery: 5 },
		});

		({ auth } = await openPopup());
		// What stands in for Argon2id fails, for the account tried first only
		const noMemory = () =>
			vi
				.spyOn(crypto.subtle, 'digest')
				.mockRejectedValueOnce(new RangeError('memory'));
		noMemory();
		await expect(auth.unlock('wrong')).rejects.toMatchObject({
			code: 'memory',
		});
		noMemory();
		await expect(auth.recover('wrong', NEW_PASSWORD)).rejects.toMatchObject(
			{ code: 'memory' }
		);
		expect(await auth.unlock('wrong')).toBe(false);
		// One which opens is enough
		noMemory();
		expect(await auth.unlock(PASSWORD)).toBe(true);
	});

	it('recovers with a damaged password', async () => {
		const page = await openPopup();
		let { auth } = page;
		await auth.setup(PASSWORD, 'local', 'Private');
		const recoveryKey = auth.pendingRecoveryKey.value!;
		await page.add();
		const { key, record } = await account();
		await area().set({ [key]: { ...record, password: 5, pending: 5 } });

		const reopened = await openPopup();
		({ auth } = reopened);
		expect(await auth.recover(recoveryKey, NEW_PASSWORD)).toBe(true);
		await auth.lock();
		expect(await auth.unlock(NEW_PASSWORD)).toBe(true);
		expect(await reopened.list()).toEqual([bookmark()]);
	});

	it('counts a damaged pending recovery key as none', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		const { key, record } = await account();
		await area().set({ [key]: { ...record, pending: 'damaged' } });

		({ auth } = await openPopup());
		expect(await auth.unlock(PASSWORD)).toBe(true);
		expect(auth.pendingRecoveryKey.value).toBeNull();
		await auth.createRecoveryKey();
		expect(auth.pendingRecoveryKey.value).not.toBeNull();
	});

	it('tries the account opened last first', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'First');
		const first = await vaultData('local');
		await auth.resetVault();
		await auth.setup(PASSWORD, 'local', 'Second');
		const second = auth.accountId.value;
		await area().set(first);

		// Both have the same password
		({ auth } = await openPopup());
		await auth.unlock(PASSWORD);
		expect(auth.accountId.value).toBe(second);

		const other = Object.keys(first)
			.find((key) => key.startsWith('wl1:account:'))!
			.slice('wl1:account:'.length);
		await auth.lock();
		await area().set({ accountId: other });
		await auth.unlock(PASSWORD);
		expect(auth.accountId.value).toBe(other);
	});

	it('acknowledges only the recovery key which it shows', async () => {
		const { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		const second = await openPage();
		await second.auth.restoreSession();
		closePages();
		await second.auth.createRecoveryKey();
		const newer = second.auth.pendingRecoveryKey.value;

		await auth.acknowledgeRecoveryKey();
		expect(auth.pendingRecoveryKey.value).toBe(newer);
		await auth.acknowledgeRecoveryKey();
		expect(auth.pendingRecoveryKey.value).toBeNull();
		expect((await account()).record.pending).toBeUndefined();
	});

	it('writes no recovery key when it only restores a session', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		const { key, record } = await account();
		await area().set({ [key]: { ...record, recovery: 5, pending: 5 } });
		const before = await area().get(null);

		({ auth } = await openPopup());
		expect(await auth.restoreSession()).toBe(true);
		expect(auth.pendingRecoveryKey.value).toBeNull();
		expect(await area().get(null)).toEqual(before);
	});

	it('keeps only the user key and its account in the session', async () => {
		const { auth } = await openPopup();
		await auth.setup(PASSWORD, 'local', 'Private');
		expect(Object.keys(await browser.storage.session.get(null))).toEqual([
			'session:userKey',
			'session:accountId',
			'session:expiresAt',
		]);
	});
});
