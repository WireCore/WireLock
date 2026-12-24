import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { encrypt } from '../utils/crypto';
import type { Item } from '../types/items';

const PASSWORD = 'correct horse';
const NEW_PASSWORD = 'battery staple';

const bookmark: Item = {
	id: 'b1',
	type: 'bookmark',
	title: 'Beispiel',
	url: 'https://example.com',
	parentId: null,
	createdAt: 1,
};

// Simulates a freshly opened popup: module singletons are reset
async function openPopup() {
	vi.resetModules();
	const { useAuth } = await import('./useAuth');
	const { useItems } = await import('./useItems');
	return { auth: useAuth(), useItems };
}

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
		await auth.setup(PASSWORD, area());
		expect(auth.vaultKey.value).not.toBeNull();
		expect(auth.pendingRecoveryKey.value).toMatch(
			/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/
		);

		({ auth } = await openPopup());
		expect(await auth.hasVault(area())).toBe(true);
		expect(await auth.unlock('falsch', area())).toBe(false);
		expect(auth.vaultKey.value).toBeNull();
		expect(await auth.unlock(PASSWORD, area())).toBe(true);
		expect(auth.vaultKey.value).not.toBeNull();
	});

	it('shows an unacknowledged recovery key again after reopening', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, area());
		const recoveryKey = auth.pendingRecoveryKey.value;

		({ auth } = await openPopup());
		await auth.unlock(PASSWORD, area());
		expect(auth.pendingRecoveryKey.value).toBe(recoveryKey);

		await auth.acknowledgeRecoveryKey(area());
		expect(auth.pendingRecoveryKey.value).toBeNull();

		({ auth } = await openPopup());
		await auth.unlock(PASSWORD, area());
		expect(auth.pendingRecoveryKey.value).toBeNull();
	});

	it('sets a new password with the recovery key without losing data', async () => {
		let { auth, useItems } = await openPopup();
		await auth.setup(PASSWORD, area());
		const recoveryKey = auth.pendingRecoveryKey.value!;
		await auth.acknowledgeRecoveryKey(area());
		await useItems().save(bookmark);

		({ auth } = await openPopup());
		expect(await auth.recover('AAAA-BBBB', NEW_PASSWORD, area())).toBe(
			false
		);
		// Lower case and spaces are tolerated
		expect(
			await auth.recover(
				` ${recoveryKey.toLowerCase().replaceAll('-', ' ')} `,
				NEW_PASSWORD,
				area()
			)
		).toBe(true);
		// The used key is replaced
		const newRecoveryKey = auth.pendingRecoveryKey.value;
		expect(newRecoveryKey).not.toBeNull();
		expect(newRecoveryKey).not.toBe(recoveryKey);

		({ auth, useItems } = await openPopup());
		expect(await auth.unlock(PASSWORD, area())).toBe(false);
		expect(await auth.unlock(NEW_PASSWORD, area())).toBe(true);
		const items = useItems();
		await items.load();
		expect(items.items.value).toEqual([bookmark]);

		({ auth } = await openPopup());
		expect(await auth.recover(recoveryKey, 'egal1234', area())).toBe(false);
	});

	it('changes the password and keeps the items readable', async () => {
		let { auth, useItems } = await openPopup();
		await auth.setup(PASSWORD, area());
		await useItems().save(bookmark);

		expect(await auth.changePassword('falsch', NEW_PASSWORD, area())).toBe(
			false
		);
		expect(await auth.changePassword(PASSWORD, NEW_PASSWORD, area())).toBe(
			true
		);

		({ auth, useItems } = await openPopup());
		expect(await auth.unlock(PASSWORD, area())).toBe(false);
		expect(await auth.unlock(NEW_PASSWORD, area())).toBe(true);
		const items = useItems();
		await items.load();
		expect(items.items.value).toEqual([bookmark]);
	});

	it('migrates a legacy vault (v1) on first unlock', async () => {
		await area().set({
			'auth:verification': await encrypt('WireLock-v1', PASSWORD),
			'items:index': [bookmark.id],
			[`item:${bookmark.id}`]: await encrypt(
				JSON.stringify(bookmark),
				PASSWORD
			),
		});

		let { auth, useItems } = await openPopup();
		expect(await auth.hasVault(area())).toBe(true);
		expect(await auth.unlock('falsch', area())).toBe(false);
		expect(await auth.unlock(PASSWORD, area())).toBe(true);
		expect(auth.pendingRecoveryKey.value).not.toBeNull();
		expect(await storedKeys()).not.toContain('auth:verification');

		let items = useItems();
		await items.load();
		expect(items.items.value).toEqual([bookmark]);

		({ auth, useItems } = await openPopup());
		expect(await auth.unlock(PASSWORD, area())).toBe(true);
		items = useItems();
		await items.load();
		expect(items.items.value).toEqual([bookmark]);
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
			await auth.setup(PASSWORD, area());
			await auth.setSessionTimeout(-1);
			expect(await browser.alarms.getAll()).toEqual([]);

			vi.advanceTimersByTime(24 * 60 * 60_000);
			({ auth } = await openPopup());
			expect(await auth.restoreSession(area())).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stays unlocked for the configured session timeout', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			let { auth, useItems } = await openPopup();
			await auth.setup(PASSWORD, area());
			await useItems().save(bookmark);
			await auth.setSessionTimeout(15);

			vi.advanceTimersByTime(14 * 60_000);
			({ auth, useItems } = await openPopup());
			expect(await auth.restoreSession(area())).toBe(true);
			const items = useItems();
			await items.load();
			expect(items.items.value).toEqual([bookmark]);
			// Popup open: the session is extended
			await auth.refreshSession();

			vi.advanceTimersByTime(14 * 60_000);
			({ auth } = await openPopup());
			expect(await auth.restoreSession(area())).toBe(true);

			vi.advanceTimersByTime(16 * 60_000);
			({ auth } = await openPopup());
			expect(await auth.restoreSession(area())).toBe(false);
			expect(auth.vaultKey.value).toBeNull();
			expect(await browser.storage.session.get(null)).toEqual({});
		} finally {
			vi.useRealTimers();
		}
	});

	it('ends the session on reset', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, area());
		await auth.setSessionTimeout(5);
		await auth.resetVault(area());
		expect(await browser.storage.session.get(null)).toEqual({});
		({ auth } = await openPopup());
		expect(await auth.restoreSession(area())).toBe(false);
	});

	it('locks immediately and ends the session', async () => {
		let { auth } = await openPopup();
		await auth.setup(PASSWORD, area());
		await auth.setSessionTimeout(5);

		await auth.lock();
		expect(auth.vaultKey.value).toBeNull();
		expect(auth.pendingRecoveryKey.value).toBeNull();
		expect(await browser.storage.session.get(null)).toEqual({});

		({ auth } = await openPopup());
		expect(await auth.restoreSession(area())).toBe(false);
		expect(await auth.unlock(PASSWORD, area())).toBe(true);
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
			await auth.setup(PASSWORD, area());
			const release = holdSession();

			const locking = auth[action](area());
			// Long enough for all that does not need the session
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(auth.vaultKey.value).not.toBeNull();

			await release();
			await locking;
			expect(auth.vaultKey.value).toBeNull();
			expect(await browser.storage.session.get(null)).toEqual({});
		}
	);

	it('locks and reports when the session cannot be ended', async () => {
		const { auth } = await openPopup();
		await auth.setup(PASSWORD, area());
		const remove = vi
			.spyOn(browser.storage.session, 'remove')
			.mockRejectedValue(new Error('broken'));

		await expect(auth.lock()).rejects.toThrow('broken');

		expect(auth.vaultKey.value).toBeNull();
		remove.mockRestore();
	});

	it('resets the vault completely', async () => {
		const { auth, useItems } = await openPopup();
		await auth.setup(PASSWORD, area());
		await useItems().save(bookmark);
		await area().set({ unrelated: 1 });

		await auth.resetVault(area());
		expect(auth.vaultKey.value).toBeNull();
		expect(auth.pendingRecoveryKey.value).toBeNull();
		expect(await auth.hasVault(area())).toBe(false);
		expect(await storedKeys()).toEqual(['unrelated']);
	});

	it('ends a session on its alarm only once it has expired', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const { auth } = await openPopup();
			await auth.setup(PASSWORD, area());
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

	it('migrates a legacy vault once when two pages unlock it', async () => {
		await area().set({
			'auth:verification': await encrypt('WireLock-v1', PASSWORD),
			'items:index': [bookmark.id],
			[`item:${bookmark.id}`]: await encrypt(
				JSON.stringify(bookmark),
				PASSWORD
			),
		});
		const first = await openPopup();
		const second = await openPopup();

		expect(
			await Promise.all([
				first.auth.unlock(PASSWORD, area()),
				second.auth.unlock(PASSWORD, area()),
			])
		).toEqual([true, true]);

		for (const page of [first, second]) {
			const items = page.useItems();
			await items.load();
			expect(items.items.value).toEqual([bookmark]);
		}
	});
});
