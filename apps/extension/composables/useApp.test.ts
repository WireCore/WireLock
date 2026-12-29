import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { isRef, watch } from 'vue';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { AccountRecord } from '@wirelock/core';
import {
	OLD,
	PASSWORD,
	bookmark,
	checked,
	closePages,
	keyOf,
	onOtherDevice,
	openPage,
	openVault,
	session,
	settable,
	state,
	vaultData,
} from '../test/pages';

// Lets the running 15 s ticks finish before the clock moves on
async function pass(minutes: number) {
	for (let i = 0; i < minutes * 4; i++) {
		await vi.advanceTimersByTimeAsync(15_000);
		await navigator.locks.request('wirelock-session', () => {});
	}
}

const fakeClock = () =>
	vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });

const { local } = browser.storage;
const savedMethod = async () =>
	(await browser.storage.local.get('savingMethod')).savingMethod;

describe('useApp', () => {
	beforeEach(() => {
		fakeBrowser.reset();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('derives the state from method, vault, session and recovery key', async () => {
		const first = await openPage();
		expect(first.app.state.value).toBe('setup');
		await browser.storage.local.set({ savingMethod: 'local' });
		expect((await openPage()).app.state.value).toBe('setup');

		expect(
			await first.app.completeSetup('local', PASSWORD, 'Private')
		).toBe('created');
		expect(first.app.state.value).toBe('recoveryKey');
		expect((await openPage()).app.state.value).toBe('recoveryKey');
		await first.auth.acknowledgeRecoveryKey();
		expect(first.app.state.value).toBe('open');
		expect((await openPage()).app.state.value).toBe('open');

		await first.app.lock();
		expect(first.app.state.value).toBe('locked');
		expect((await openPage()).app.state.value).toBe('locked');
	});

	it('follows the recovery key which another page acknowledges or replaces', async () => {
		const first = await openPage();
		await first.app.completeSetup('local', PASSWORD, 'Private');
		const second = await openPage();
		const shown = second.auth.pendingRecoveryKey.value;
		expect(shown).toBe(first.auth.pendingRecoveryKey.value);

		await first.auth.createRecoveryKey();
		await vi.waitFor(() =>
			expect(second.auth.pendingRecoveryKey.value).not.toBe(shown)
		);
		expect(second.auth.pendingRecoveryKey.value).toBe(
			first.auth.pendingRecoveryKey.value
		);

		await first.auth.acknowledgeRecoveryKey();
		await state(second, 'open');

		// A page which shows no key is not interrupted by a new one
		await first.auth.createRecoveryKey();
		await navigator.locks.request('wirelock-vault', () => {});
		expect(second.app.state.value).toBe('open');
	});

	it('keeps no recovery key after it is acknowledged or the page locks', async () => {
		const { app, auth } = await openPage();
		await app.completeSetup('local', PASSWORD, 'Private');
		expect(auth.keyReplaced.value).toBe(false);
		const first = auth.pendingRecoveryKey.value!;
		await app.lock();

		expect(await auth.recover(first, 'new password')).toBe(true);
		expect(auth.keyReplaced.value).toBe(true);
		const second = auth.pendingRecoveryKey.value!;
		const exposed = () =>
			Object.values(auth)
				.filter((value) => isRef(value))
				.map((value) => value.value);

		await auth.acknowledgeRecoveryKey();
		expect(exposed()).not.toContain(second);
		await app.lock();
		expect(exposed()).not.toContain(second);
		expect(auth.keyReplaced.value).toBe(false);
	});

	it('never overwrites a vault that is already in the target', async () => {
		const first = await openVault('browsercloud');
		await first.app.lock();
		const before = await browser.storage.sync.get(null);
		// The second device: nothing chosen yet
		await browser.storage.local.clear();

		const second = await openPage();
		expect(second.app.state.value).toBe('setup');
		expect(
			await second.app.completeSetup(
				'browsercloud',
				'another password',
				'Private'
			)
		).toBe('exists');
		expect(second.app.state.value).toBe('locked');
		expect(await browser.storage.sync.get(null)).toEqual(before);
	});

	it('does not create a second vault next to the one of another method', async () => {
		const first = await openPage();
		const second = await openPage();
		const results = await Promise.all([
			first.app.completeSetup('local', PASSWORD, 'Private'),
			second.app.completeSetup('browsercloud', PASSWORD, 'Private'),
		]);
		expect(results).toEqual(['created', 'exists']);
		expect(await savedMethod()).toBe('local');
		expect(await browser.storage.sync.get(null)).toEqual({});
		await vi.waitFor(() =>
			expect(second.app.savingMethod.value).toBe('local')
		);
	});

	it('stores no method when the setup fails', async () => {
		const page = await openPage();
		vi.spyOn(browser.storage.local, 'set').mockRejectedValue(
			new Error('BROKEN')
		);
		await expect(
			page.app.completeSetup('local', PASSWORD, 'Private')
		).rejects.toThrow('BROKEN');
		expect(page.app.savingMethod.value).toBeNull();
		expect(await savedMethod()).toBeUndefined();
		expect(page.app.state.value).toBe('setup');
	});

	it('locks and unlocks together with the other pages', async () => {
		const first = await openVault();
		const second = await openPage();
		await first.app.lock();
		await state(second, 'locked');
		await second.auth.unlock(PASSWORD);
		await state(first, 'open');

		// The background alarm
		await browser.storage.session.remove('session:userKey');
		await state(first, 'locked');
		await state(second, 'locked');
	});

	it('locks when another page resets the vault', async () => {
		const first = await openVault();
		const second = await openPage();
		await first.auth.resetVault();
		await state(first, 'setup');
		await state(second, 'setup');
	});

	it('locks a page that nobody uses', async () => {
		fakeClock();
		const page = await openVault();
		await pass(14);
		expect(page.app.state.value).toBe('open');
		await pass(1);
		await state(page, 'locked');
		expect(await browser.storage.session.get(null)).toEqual({});
	});

	it('extends the session only after input', async () => {
		fakeClock();
		const page = await openVault();
		await pass(10);
		page.win.dispatchEvent(new Event('keydown'));
		await pass(10);
		expect(page.app.state.value).toBe('open');
		await pass(6);
		await state(page, 'locked');
	});

	it('extends the session at the first input, without waiting for a tick', async () => {
		fakeClock();
		const page = await openVault();
		// A popup which closes before its first tick
		vi.setSystemTime(Date.now() + 10 * 60_000);
		page.win.dispatchEvent(new Event('keydown'));
		await navigator.locks.request('wirelock-session', () => {});
		closePages();

		vi.setSystemTime(Date.now() + 10 * 60_000);

		expect((await openPage()).app.state.value).toBe('open');
	});

	it('extends the session after input that came before the key', async () => {
		fakeClock();
		const page = await openVault();
		await page.app.lock();
		page.win.dispatchEvent(new Event('keydown'));
		await page.auth.unlock(PASSWORD);
		vi.setSystemTime(Date.now() + 10 * 60_000);
		page.win.dispatchEvent(new Event('keydown'));
		await navigator.locks.request('wirelock-session', () => {});
		closePages();

		vi.setSystemTime(Date.now() + 10 * 60_000);

		expect((await openPage()).app.state.value).toBe('open');
	});

	it('does not revive an expired session on input', async () => {
		fakeClock();
		const page = await openVault();
		// Asleep: no tick and no alarm in between
		vi.setSystemTime(Date.now() + 16 * 60_000);
		page.win.dispatchEvent(new Event('pointerdown'));
		await pass(0.25);
		await state(page, 'locked');
		expect(await browser.storage.session.get(null)).toEqual({});
	});

	it('does not recreate a session that was ended during a refresh', async () => {
		const first = await openVault();
		const second = await openPage();
		await Promise.all([first.auth.refreshSession(), second.app.lock()]);
		await state(first, 'locked');
		expect(await browser.storage.session.get(null)).toEqual({});
	});

	// Everything another device would sync: a different vault in the cloud
	async function otherVault() {
		await openVault('browsercloud', 'another');
		const cloud = await browser.storage.sync.get(null);
		fakeBrowser.reset();
		return cloud;
	}

	it('locks an open page that follows the method into another vault', async () => {
		const cloud = await otherVault();
		const page = await openVault();
		const item = await page.add();

		await browser.storage.sync.set(cloud);
		await browser.storage.local.set({ savingMethod: 'browsercloud' });

		// Even before the page has reacted, nothing foreign is written
		await expect(page.store.save(item)).rejects.toMatchObject({
			code: 'locked',
		});
		await state(page, 'locked');
		expect(await session()).toEqual({});
		expect(await browser.storage.sync.get(null)).toEqual(cloud);
	});

	it('does not restore a live session into another vault', async () => {
		const cloud = await otherVault();
		await openVault();
		// No page is open while the method changes
		const live = await session();
		closePages();
		await browser.storage.sync.set(cloud);
		await browser.storage.local.set({ savingMethod: 'browsercloud' });
		expect(await session()).toEqual(live);

		const page = await openPage();

		expect(page.app.state.value).toBe('locked');
		expect(await session()).toEqual({});
		expect(await browser.storage.sync.get(null)).toEqual(cloud);
	});

	it('stays open when another page changes password and recovery key', async () => {
		const first = await openVault();
		const second = await openPage();

		await second.auth.createRecoveryKey();
		expect(
			await second.auth.changePassword(PASSWORD, 'another password')
		).toBe(true);
		await second.auth.createRecoveryKey();
		// Waits for everything the changes have queued
		await navigator.locks.request('wirelock-vault', () => {});

		expect(first.app.state.value).toBe('open');
		expect(second.app.state.value).not.toBe('locked');
		expect((await openPage()).app.state.value).not.toBe('locked');
	});

	it('does not stay open without a stored method', async () => {
		const page = await openPage();
		const { savingMethodItem } = await import('../utils/vault');
		const spy = vi
			.spyOn(savingMethodItem, 'setValue')
			.mockRejectedValue(new Error('BROKEN'));

		await expect(
			page.app.completeSetup('browsercloud', PASSWORD, 'Private')
		).rejects.toThrow('BROKEN');
		expect(page.app.state.value).toBe('setup');
		expect(await session()).toEqual({});
		spy.mockRestore();
		const written = await browser.storage.sync.get(null);

		expect(
			await page.app.completeSetup('browsercloud', PASSWORD, 'Private')
		).toBe('exists');
		expect(page.app.state.value).toBe('locked');
		expect(await browser.storage.sync.get(null)).toEqual(written);
		expect(await savedMethod()).toBe('browsercloud');
		expect(await page.auth.unlock(PASSWORD)).toBeTruthy();
	});

	it('does not remove a session that was created during a restore', async () => {
		const first = await openVault();
		await first.app.lock();
		const second = await openPage();

		// The restore reads an empty session and is held up right there
		const get = browser.storage.session.get.bind(browser.storage.session);
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		const spy = vi
			.spyOn(browser.storage.session, 'get')
			.mockImplementationOnce((async (keys: string[]) => {
				const result = await get(keys);
				await held;
				return result;
			}) as never);
		const restored = second.auth.restoreSession();
		await vi.waitFor(() => expect(spy).toHaveBeenCalled());

		const unlocked = first.auth.unlock(PASSWORD);
		await Promise.race([
			unlocked,
			new Promise((resolve) => setTimeout(resolve, 500)),
		]);
		release();
		await Promise.all([restored, unlocked]);

		expect(await session()).toHaveProperty(['session:userKey']);
		expect(await browser.alarms.getAll()).toHaveLength(1);
	});

	it('can be started again after the storage failed', async () => {
		vi.resetModules();
		vi.stubGlobal('window', new EventTarget());
		const app = (await import('./useApp')).useApp();
		const { savingMethodItem } = await import('../utils/vault');
		vi.spyOn(savingMethodItem, 'getValue').mockRejectedValueOnce(
			new Error('BROKEN')
		);

		await expect(app.start()).rejects.toThrow('BROKEN');
		await app.start();

		expect(app.state.value).toBe('setup');
	});

	it('leaves nothing behind when a reset meets a restore', async () => {
		const first = await openVault();
		await first.add();
		vi.resetModules();
		const fresh = (await import('./useAuth')).useAuth();
		const key = await keyOf('local', 'wl1:account:');

		// The restore has confirmed the session and is held up at its second
		// read of the account, just before it unlocks
		const get = local.get.bind(local);
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		let reads = 0;
		vi.spyOn(local, 'get').mockImplementation((async (keys: string) => {
			const result = await get(keys);
			if (keys === key && ++reads === 2) await held;
			return result;
		}) as never);
		const restored = fresh.restoreSession();
		await vi.waitFor(() => expect(reads).toBe(2));

		let done = false;
		const reset = first.auth.resetVault().then(() => (done = true));
		await new Promise((resolve) => setTimeout(resolve, 100));
		// It waits for the restore
		expect(done).toBe(false);
		release();
		await Promise.all([restored, reset]);

		expect(await vaultData('local')).toEqual({});
		expect(await session()).toEqual({});
		// The chosen place survives a reset
		expect(await savedMethod()).toBe('local');
	});

	it('ignores what earlier versions have left and never touches it', async () => {
		const old = { ...OLD, savingMethod: 'browsercloud' };
		await browser.storage.local.set(OLD);
		await browser.storage.sync.set(old);

		const page = await openPage();
		expect(page.app.state.value).toBe('setup');
		expect(await savedMethod()).toBeUndefined();
		expect(await page.app.completeSetup('local', PASSWORD, 'Private')).toBe(
			'created'
		);
		await page.auth.acknowledgeRecoveryKey();
		await page.add();
		await page.move.changeMethod('browsercloud');
		await page.auth.resetVault();

		expect(await browser.storage.local.get(null)).toMatchObject(OLD);
		expect(await browser.storage.sync.get(null)).toEqual(old);
	});

	it('keeps its own vault when another device chooses another place', async () => {
		await openVault();
		await onOtherDevice(async () => {
			await openVault('browsercloud');
			// What an older version writes for all devices
			await browser.storage.sync.set({ savingMethod: 'browsercloud' });
		});

		const page = await openPage();
		expect(page.app.savingMethod.value).toBe('local');
		expect(page.app.state.value).toBe('open');
		await page.app.lock();
		expect(await page.auth.unlock(PASSWORD)).toBe(true);
	});

	it('does not follow a method which arrives through sync', async () => {
		const cloud = await otherVault();
		const page = await openVault();

		await browser.storage.sync.set({
			...cloud,
			savingMethod: 'browsercloud',
		});
		await checked();

		expect(page.app.savingMethod.value).toBe('local');
		expect(page.app.state.value).toBe('open');
		await page.add();
		expect(await vaultData('sync')).toEqual(cloud);
	});

	it('shows the setup when another device moves the shared vault away', async () => {
		const first = await openVault('browsercloud');
		// An earlier vault of this device
		const cloud = await vaultData('sync');
		await browser.storage.sync.clear();
		const own = await onOtherDevice(async () => {
			await openVault('local', 'own');
			return vaultData('local');
		});
		await browser.storage.local.set(own);
		await browser.storage.sync.set(cloud);
		const takeAway = () =>
			onOtherDevice(async () => {
				const other = await openPage();
				expect(
					await other.app.completeSetup(
						'browsercloud',
						PASSWORD,
						'Private'
					)
				).toBe('exists');
				await other.auth.unlock(PASSWORD);
				await other.move.changeMethod('local');
				expect(other.app.state.value).toBe('open');
			});
		await takeAway();
		expect(await browser.storage.sync.get(null)).toEqual({});
		expect((await openPage()).app.state.value).toBe('setup');
		expect(await session()).toEqual({});

		// The same while a page is open
		await browser.storage.sync.set(cloud);
		const page = await openPage();
		expect(page.app.state.value).toBe('locked');
		await page.auth.unlock(PASSWORD);
		expect(page.app.state.value).toBe('open');
		await browser.storage.sync.remove(Object.keys(cloud));
		await state(page, 'setup');

		expect(first.app.savingMethod.value).toBe('browsercloud');
		expect(await vaultData('local')).toEqual(own);
		// Its own vault can still be chosen, and is not overwritten
		expect(await page.app.completeSetup('local', PASSWORD, 'Private')).toBe(
			'exists'
		);
		expect(page.app.state.value).toBe('locked');
		expect(await vaultData('local')).toEqual(own);
		expect(await savedMethod()).toBe('local');
	});

	it('keeps both accounts when two devices set up the cloud separately', async () => {
		const page = await openVault('browsercloud');
		await page.add(bookmark('a'));
		const own = await vaultData('sync');
		// Not synced yet
		await browser.storage.sync.clear();
		await onOtherDevice(async () => {
			await (
				await openVault('browsercloud', 'another')
			).add(bookmark('b'));
		});
		const foreign = await vaultData('sync');
		await browser.storage.sync.set(own);

		expect(await vaultData('sync')).toEqual({ ...own, ...foreign });
		const both = await openPage();
		expect(both.app.state.value).toBe('open');
		expect(await both.list()).toEqual([bookmark('a')]);
		await both.app.lock();

		// The password decides which one opens
		expect(await both.auth.unlock('another')).toBe(true);
		expect(await both.list()).toEqual([bookmark('b')]);
		await both.app.lock();
		expect(await both.auth.unlock('wrong')).toBe(false);
		expect(await both.auth.unlock(PASSWORD)).toBe(true);

		// Resetting one account keeps the other
		await both.auth.resetVault();
		expect(await vaultData('sync')).toEqual(foreign);
		expect(both.app.state.value).toBe('locked');

		// Without access everything goes, as the dialog says
		await both.auth.resetVault();
		expect(await vaultData('sync')).toEqual({});
		await state(both, 'setup');
	});

	it('recovers the account the recovery key belongs to', async () => {
		const cloud = await otherVault();
		const page = await openPage();
		await page.app.completeSetup('browsercloud', PASSWORD, 'Private');
		const recoveryKey = page.auth.pendingRecoveryKey.value!;
		const { value: id } = page.auth.accountId;
		await page.app.lock();
		await browser.storage.sync.set(cloud);

		expect(await page.auth.recover(recoveryKey, 'new')).toBe(true);
		expect(page.auth.accountId.value).toBe(id);
		expect(await vaultData('sync')).toMatchObject(cloud);
	});

	it('does not reset more than the open account when it locks meanwhile', async () => {
		const cloud = await otherVault();
		const page = await openVault('browsercloud');
		await browser.storage.sync.set(cloud);
		let release!: () => void;
		const held = navigator.locks.request(
			'wirelock-vault',
			() => new Promise<void>((resolve) => (release = resolve))
		);
		await vi.waitFor(() => expect(release).toBeDefined());

		const reset = page.auth.resetVault();
		await page.app.lock();
		release();
		await Promise.all([held, reset]);

		expect(await vaultData('sync')).toEqual(cloud);
	});

	it('locks when another account takes the place of this one', async () => {
		const cloud = await otherVault();
		const page = await openVault('browsercloud');

		await browser.storage.sync.set(cloud);
		await checked();
		expect(page.app.state.value).toBe('open');

		await browser.storage.sync.remove(
			`wl1:account:${page.auth.accountId.value}`
		);
		await state(page, 'locked');
		expect(await session()).toEqual({});
	});

	it('does not open for a moment when the account goes while a recovery key shows', async () => {
		const page = await openPage();
		await page.app.completeSetup('local', PASSWORD, 'Private');
		// What the setup has queued
		await checked();
		const states: string[] = [];
		watch(page.app.state, (now) => states.push(now), { flush: 'sync' });

		await browser.storage.local.remove(
			await keyOf('local', 'wl1:account:')
		);
		await state(page, 'setup');

		expect(states).not.toContain('open');
	});

	it('locks when the public key of the account changes', async () => {
		const page = await openVault();
		const key = await keyOf('local', 'wl1:account:');
		const record = (await vaultData('local'))[key] as AccountRecord;

		await browser.storage.local.set({
			[key]: { ...record, publicKey: 'A'.repeat(43) },
		});

		await state(page, 'locked');
		expect(await session()).toEqual({});
	});

	it('stays open when another device changes the password', async () => {
		const page = await openVault('browsercloud');
		const item = await page.add();
		// The other device has a session of its own
		const key = await keyOf('sync', 'wl1:account:');
		const { withPassword } = await import('@wirelock/core');
		const changed = await withPassword(
			key.slice('wl1:account:'.length),
			(await vaultData('sync'))[key] as AccountRecord,
			page.auth.userKey.value!,
			'changed elsewhere'
		);
		await browser.storage.sync.set({ [key]: changed });
		await checked();

		expect(page.app.state.value).toBe('open');
		await page.store.save(item);
		expect((await openPage()).app.state.value).toBe('open');
		await page.app.lock();
		expect(await page.auth.unlock(PASSWORD)).toBe(false);
		expect(await page.auth.unlock('changed elsewhere')).toBe(true);
	});

	it('locks when another device resets the vault', async () => {
		const page = await openVault('browsercloud');
		await browser.storage.sync.remove(Object.keys(await vaultData('sync')));
		await state(page, 'setup');
		expect(await session()).toEqual({});
	});

	it('does not lock while another page is changing the password', async () => {
		const first = await openVault();
		const item = await first.add();
		const second = await openPage();
		const set = browser.storage.local.set.bind(browser.storage.local);
		let saved: Promise<unknown> | undefined;
		vi.spyOn(settable('local'), 'set').mockImplementation(
			async (values: object) => {
				await set(values as Record<string, unknown>);
				if (!saved) {
					// A check right after the write, before the change is done
					saved = first.store.save(item);
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
			}
		);

		await second.auth.changePassword(PASSWORD, 'another password');
		await saved;
		await checked();

		expect(saved).toBeDefined();
		expect(first.app.state.value).toBe('open');
		expect(second.app.state.value).toBe('open');
		expect((await openPage()).app.state.value).toBe('open');
	});

	it('stays open when writing the new password fails', async () => {
		const page = await openVault();
		vi.spyOn(browser.storage.local, 'set').mockRejectedValueOnce(
			new Error('BROKEN')
		);

		await expect(
			page.auth.changePassword(PASSWORD, 'another password')
		).rejects.toThrow('BROKEN');

		await page.add();
		expect(page.app.state.value).toBe('open');
	});

	// Deriving a key takes long: `task` runs in the middle of it
	const whileDeriving = (task: () => Promise<void>) => {
		const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
		vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(
			async (...args) => {
				await task();
				return encrypt(...args);
			}
		);
	};

	it('keeps a password which arrives while a recovery key is created', async () => {
		const page = await openVault('browsercloud');
		const key = await keyOf('sync', 'wl1:account:');
		const record = (await vaultData('sync'))[key] as AccountRecord;
		const password = { ...record.password, data: 'newer' };
		whileDeriving(() =>
			browser.storage.sync.set({ [key]: { ...record, password } })
		);

		await page.auth.createRecoveryKey();

		const now = (await vaultData('sync'))[key] as AccountRecord;
		expect(now.password).toEqual(password);
		expect(now.recovery).not.toEqual(record.recovery);
	});

	it('does not bring back an account which was reset meanwhile', async () => {
		const page = await openVault('browsercloud');
		const keys = Object.keys(await vaultData('sync'));
		whileDeriving(() => browser.storage.sync.remove(keys));

		await expect(page.auth.createRecoveryKey()).rejects.toMatchObject({
			code: 'locked',
		});

		expect(await vaultData('sync')).toEqual({});
	});

	it('shows unlock when the setup fails after the method was stored', async () => {
		const page = await openPage();
		const spy = vi
			.spyOn(browser.storage.session, 'set')
			.mockRejectedValue(new Error('BROKEN'));

		await expect(
			page.app.completeSetup('local', PASSWORD, 'Private')
		).rejects.toThrow('BROKEN');

		expect(page.app.savingMethod.value).toBe('local');
		expect(page.app.state.value).toBe('locked');
		spy.mockRestore();
		expect(await page.auth.unlock(PASSWORD)).toBe(true);
	});

	it('the background locks on the alarm', async () => {
		fakeClock();
		const page = await openVault();
		const { default: background } =
			await import('../entrypoints/background');
		void background.main();
		const alarm = async (name: string) => {
			await fakeBrowser.alarms.onAlarm.trigger({
				name,
				scheduledTime: Date.now(),
				persistAcrossSessions: true,
			});
			await navigator.locks.request('wirelock-session', () => {});
		};

		vi.setSystemTime(Date.now() + 16 * 60_000);
		await alarm('another alarm');
		expect(await session()).not.toEqual({});
		await alarm('session-lock');

		expect(await session()).toEqual({});
		await state(page, 'locked');
	});

	describe('a vault beside another one', () => {
		const OWN = 'my own password';

		// What another device has set up, on a device which only knows the place
		async function lockedBeside(method: 'local' | 'browsercloud') {
			const other = await openVault(method);
			await other.add();
			await other.app.lock();
			closePages();
			return openPage();
		}
		const area = (method: 'local' | 'browsercloud') =>
			method === 'local' ? 'local' : 'sync';

		it.each(['browsercloud', 'local'] as const)(
			'is set up and opened, the other one stays as it is: %s',
			async (method) => {
				const page = await lockedBeside(method);
				const before = await vaultData(area(method));

				expect(
					await page.app.completeSetup(method, OWN, 'Private', true)
				).toBe('created');

				expect(page.app.state.value).toBe('recoveryKey');
				await page.auth.acknowledgeRecoveryKey();
				const after = await vaultData(area(method));
				expect(after).toMatchObject(before);
				expect(Object.keys(after)).toHaveLength(
					Object.keys(before).length + 2
				);
				expect(await page.list()).toEqual([]);
				const { accountId } =
					await local.get<Record<string, string>>('accountId');
				expect(accountId).toBe(page.auth.accountId.value);
				expect(before).not.toHaveProperty(`wl1:account:${accountId}`);

				// Each password opens its own
				await page.app.lock();
				await page.auth.unlock(PASSWORD);
				expect(await page.list()).toEqual([bookmark()]);
				await page.app.lock();
				await page.auth.unlock(OWN);
				expect(await page.list()).toEqual([]);
			}
		);

		it('is not set up with a password which opens one already', async () => {
			const page = await lockedBeside('browsercloud');
			await page.app.completeSetup('browsercloud', OWN, 'Private', true);
			await page.app.lock();
			// Tried first, and damaged
			await browser.storage.sync.set({
				'wl1:account:!': { keyId: 1, publicKey: 'p', password: 5 },
			});
			const before = await browser.storage.sync.get(null);
			for (const password of [PASSWORD, OWN])
				expect(
					await page.app.completeSetup(
						'browsercloud',
						password,
						'Private',
						true
					)
				).toBe('passwordUsed');
			expect(await browser.storage.sync.get(null)).toEqual(before);
			expect(page.app.state.value).toBe('locked');
			expect(await session()).toEqual({});
		});

		it('is set up beside one which is damaged', async () => {
			const page = await lockedBeside('local');
			const key = await keyOf('local', 'wl1:account:');
			const record = (await vaultData('local'))[key] as AccountRecord;
			const damaged = { [key]: { ...record, password: 5 } };
			await local.set(damaged);
			expect(
				await page.app.completeSetup('local', PASSWORD, 'Private', true)
			).toBe('created');
			expect(await vaultData('local')).toMatchObject(damaged);
		});

		it('is not set up if the password cannot be tried', async () => {
			const page = await lockedBeside('local');
			const before = await vaultData('local');
			// What stands in for Argon2id fails, as without enough memory
			vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(
				new RangeError('memory')
			);
			await expect(
				page.app.completeSetup('local', PASSWORD, 'Private', true)
			).rejects.toMatchObject({ code: 'memory' });
			expect(await vaultData('local')).toEqual(before);
			expect(page.app.state.value).toBe('locked');
			expect(await session()).toEqual({});
		});

		it('stays locked if the browser cloud has no room', async () => {
			const page = await lockedBeside('browsercloud');
			const { sync } = browser.storage;
			for (let i = 0; i < 13; i++)
				await sync.set({ [`fill:${i}`]: 'x'.repeat(7_700) });
			const before = await sync.get(null);
			await expect(
				page.app.completeSetup('browsercloud', OWN, 'Private', true)
			).rejects.toMatchObject({ code: 'full' });
			expect(await sync.get(null)).toEqual(before);
			expect(page.app.state.value).toBe('locked');
			expect(page.app.savingMethod.value).toBe('browsercloud');
		});

		it('goes where the vaults are now', async () => {
			const page = await lockedBeside('local');
			// Another page has moved them; this one has not noticed yet
			const data = await vaultData('local');
			await browser.storage.sync.set(data);
			await local.remove(Object.keys(data));
			await local.set({ savingMethod: 'browsercloud' });
			expect(
				await page.app.completeSetup('local', OWN, 'Private', true)
			).toBe('created');
			expect(await vaultData('local')).toEqual({});
			expect(await vaultData('sync')).toMatchObject(data);
			expect(await savedMethod()).toBe('browsercloud');
			expect(page.app.savingMethod.value).toBe('browsercloud');
		});

		it('opens in other pages too, which show nothing of the other one', async () => {
			const page = await lockedBeside('local');
			const second = await openPage();
			expect(second.app.state.value).toBe('locked');
			await page.app.completeSetup('local', OWN, 'Private', true);
			await state(second, 'recoveryKey');
			expect(second.auth.accountId.value).toBe(page.auth.accountId.value);
			await page.auth.acknowledgeRecoveryKey();
			await state(second, 'open');
			expect(await second.list()).toEqual([]);
		});

		it('takes the place of the other one in a page which has just opened it', async () => {
			const page = await lockedBeside('local');
			const second = await openPage();
			// The setup waits for the vault lock behind the unlock
			const unlocked = second.auth.unlock(PASSWORD);
			await page.app.completeSetup('local', OWN, 'Private', true);
			await unlocked;
			await vi.waitFor(() =>
				expect(second.auth.accountId.value).not.toBe(null)
			);
			await vi.waitFor(() =>
				expect(second.auth.accountId.value).toBe(
					page.auth.accountId.value
				)
			);
			expect(second.store.items.value).toEqual([]);
		});
	});
});
