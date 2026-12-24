import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { isRef } from 'vue';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { Item } from '../types/items';

const PASSWORD = 'correct horse';

const bookmark: Item = {
	id: 'b1',
	type: 'bookmark',
	title: 'Beispiel',
	url: 'https://example.com',
	parentId: null,
	createdAt: 1,
};

// An extension page: own module singletons and own window
async function openPage() {
	vi.resetModules();
	const win = new EventTarget();
	vi.stubGlobal('window', win);
	const { useApp } = await import('./useApp');
	const { useAuth } = await import('./useAuth');
	const { useItems } = await import('./useItems');
	const app = useApp();
	await app.start();
	return { app, auth: useAuth(), useItems, win };
}

type Page = Awaited<ReturnType<typeof openPage>>;

// A page with a fresh, open vault (recovery key acknowledged)
async function openVault(method: 'local' | 'browsercloud' = 'local') {
	const page = await openPage();
	await page.app.completeSetup(method, PASSWORD);
	await page.auth.acknowledgeRecoveryKey(page.app.area());
	return page;
}

// WXT watches its items on the area itself
function closePages() {
	const { onChanged, local, session } = fakeBrowser.storage;
	for (const event of [onChanged, local.onChanged, session.onChanged])
		event.removeAllListeners();
}

const state = (page: Page, expected: string) =>
	vi.waitFor(() => expect(page.app.state.value).toBe(expected));

// Lets the running 15 s ticks finish before the clock moves on
async function pass(minutes: number) {
	for (let i = 0; i < minutes * 4; i++) {
		await vi.advanceTimersByTimeAsync(15_000);
		await navigator.locks.request('wirelock-session', () => {});
	}
}

const fakeClock = () =>
	vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });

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

		expect(await first.app.completeSetup('local', PASSWORD)).toBe(
			'created'
		);
		expect(first.app.state.value).toBe('recoveryKey');
		expect((await openPage()).app.state.value).toBe('recoveryKey');
		await first.auth.acknowledgeRecoveryKey(first.app.area());
		expect(first.app.state.value).toBe('open');
		expect((await openPage()).app.state.value).toBe('open');

		await first.app.lock();
		expect(first.app.state.value).toBe('locked');
		expect((await openPage()).app.state.value).toBe('locked');
	});

	it('follows the recovery key which another page acknowledges or replaces', async () => {
		const first = await openPage();
		await first.app.completeSetup('local', PASSWORD);
		const second = await openPage();
		const shown = second.auth.pendingRecoveryKey.value;
		expect(shown).toBe(first.auth.pendingRecoveryKey.value);

		await first.auth.createRecoveryKey(first.app.area());
		await vi.waitFor(() =>
			expect(second.auth.pendingRecoveryKey.value).not.toBe(shown)
		);
		expect(second.auth.pendingRecoveryKey.value).toBe(
			first.auth.pendingRecoveryKey.value
		);

		await first.auth.acknowledgeRecoveryKey(first.app.area());
		await state(second, 'open');

		// A page which shows no key is not interrupted by a new one
		await first.auth.createRecoveryKey(first.app.area());
		await navigator.locks.request('wirelock-vault', () => {});
		expect(second.app.state.value).toBe('open');
	});

	it('keeps no recovery key after it is acknowledged or the page locks', async () => {
		const { app, auth } = await openPage();
		await app.completeSetup('local', PASSWORD);
		expect(auth.keyReplaced.value).toBe(false);
		const first = auth.pendingRecoveryKey.value!;
		await app.lock();

		expect(await auth.recover(first, 'new password', app.area())).toBe(
			true
		);
		expect(auth.keyReplaced.value).toBe(true);
		const second = auth.pendingRecoveryKey.value!;
		const exposed = () =>
			Object.values(auth)
				.filter((value) => isRef(value))
				.map((value) => value.value);

		await auth.acknowledgeRecoveryKey(app.area());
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
			await second.app.completeSetup('browsercloud', 'another password')
		).toBe('exists');
		expect(second.app.state.value).toBe('locked');
		expect(await browser.storage.sync.get(null)).toEqual(before);
	});

	it('does not create a second vault next to the one of another method', async () => {
		const first = await openPage();
		const second = await openPage();
		const results = await Promise.all([
			first.app.completeSetup('local', PASSWORD),
			second.app.completeSetup('browsercloud', PASSWORD),
		]);
		expect(results).toEqual(['created', 'exists']);
		expect(await savedMethod()).toBe('local');
		expect(
			await browser.storage.sync.get('auth:vaultKey:password')
		).toEqual({ 'auth:vaultKey:password': undefined });
		await vi.waitFor(() =>
			expect(second.app.savingMethod.value).toBe('local')
		);
	});

	it('stores no method when the setup fails', async () => {
		const page = await openPage();
		vi.spyOn(browser.storage.local, 'set').mockRejectedValue(
			new Error('QUOTA')
		);
		await expect(page.app.completeSetup('local', PASSWORD)).rejects.toThrow(
			'QUOTA'
		);
		expect(page.app.savingMethod.value).toBeNull();
		expect(await savedMethod()).toBeUndefined();
		expect(page.app.state.value).toBe('setup');
	});

	it('locks and unlocks together with the other pages', async () => {
		const first = await openVault();
		const second = await openPage();
		await first.app.lock();
		await state(second, 'locked');
		await second.auth.unlock(PASSWORD, second.app.area());
		await state(first, 'open');

		// The background alarm
		await browser.storage.session.remove('session:vaultKey');
		await state(first, 'locked');
		await state(second, 'locked');
	});

	it('locks when another page resets the vault', async () => {
		const first = await openVault();
		const second = await openPage();
		await first.auth.resetVault(first.app.area());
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
		await page.auth.unlock(PASSWORD, page.app.area());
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

	it('moves the vault and lets other pages follow', async () => {
		const first = await openVault();
		await first.useItems().save(bookmark);
		const second = await openPage();

		await first.app.changeMethod('browsercloud');

		expect(await browser.storage.local.get(null)).toEqual({
			savingMethod: 'browsercloud',
		});
		await vi.waitFor(() =>
			expect(second.app.savingMethod.value).toBe('browsercloud')
		);
		expect(second.app.state.value).toBe('open');
		const items = second.useItems();
		await items.load();
		expect(items.items.value).toEqual([bookmark]);
	});

	it('keeps source and method when the target cannot be written', async () => {
		const page = await openVault();
		await page.useItems().save(bookmark);
		const before = await browser.storage.local.get(null);
		vi.spyOn(browser.storage.sync, 'set').mockRejectedValue(
			new Error('QUOTA')
		);

		await expect(page.app.changeMethod('browsercloud')).rejects.toThrow(
			'QUOTA'
		);

		expect(await browser.storage.local.get(null)).toEqual(before);
		expect(page.app.savingMethod.value).toBe('local');
		vi.restoreAllMocks();
		expect(await savedMethod()).toBe('local');
	});

	it('deletes a vault only in the area which is not in use', async () => {
		const page = await openVault();
		await browser.storage.sync.set({
			'auth:vaultKey:password': 'other vault',
			'items:index': ['other'],
			'item:other': 'sealed',
		});
		const source = await browser.storage.local.get(null);

		await expect(page.app.deleteVaultAt('local')).rejects.toThrow(
			'AREA_IN_USE'
		);
		expect(await browser.storage.local.get(null)).toEqual(source);

		await page.app.deleteVaultAt('browsercloud');
		expect(await browser.storage.sync.get(null)).toEqual({});
		await page.app.changeMethod('browsercloud');
		expect(page.app.savingMethod.value).toBe('browsercloud');
	});

	it('does not delete the area which a waiting move switches to', async () => {
		const first = await openVault();
		const second = await openPage();

		const [, deleted] = await Promise.allSettled([
			first.app.changeMethod('browsercloud'),
			second.app.deleteVaultAt('browsercloud'),
		]);

		expect(deleted.status).toBe('rejected');
		expect(
			await browser.storage.sync.get('auth:vaultKey:password')
		).not.toEqual({});
	});

	it('removes the copy again when the method cannot be stored', async () => {
		const page = await openVault();
		const { savingMethodItem } = await import('../utils/vault');
		const source = await browser.storage.local.get(null);
		vi.spyOn(savingMethodItem, 'setValue').mockRejectedValue(
			new Error('QUOTA')
		);

		await expect(page.app.changeMethod('browsercloud')).rejects.toThrow(
			'QUOTA'
		);

		expect(await browser.storage.local.get(null)).toEqual(source);
		expect(await browser.storage.sync.get(null)).toEqual({});
	});

	it('lists the entries of the target again when the switch fails', async () => {
		const page = await openVault();
		await page.useItems().save(bookmark);
		// Entries without a vault, e.g. synced ahead of their keys
		const target = { 'items:index': ['other'], 'item:other': 'sealed' };
		await browser.storage.sync.set(target);
		const { savingMethodItem } = await import('../utils/vault');
		vi.spyOn(savingMethodItem, 'setValue').mockRejectedValue(
			new Error('QUOTA')
		);

		await expect(page.app.changeMethod('browsercloud')).rejects.toThrow(
			'QUOTA'
		);

		expect(await browser.storage.sync.get(null)).toEqual(target);
	});

	it('keeps the index when writing the previous data back fails', async () => {
		const page = await openVault();
		await page.useItems().save(bookmark);
		await browser.storage.sync.set({
			'items:index': ['other'],
			'item:other': 'sealed',
		});
		const { savingMethodItem } = await import('../utils/vault');
		vi.spyOn(savingMethodItem, 'setValue').mockRejectedValue(
			new Error('QUOTA')
		);
		const set = browser.storage.sync.set.bind(browser.storage.sync);
		const area = browser.storage.sync as {
			set(values: object): Promise<void>;
		};
		// The copy is written, writing back after it fails
		vi.spyOn(area, 'set')
			.mockImplementationOnce(set)
			.mockRejectedValue(new Error('GONE'));
		vi.spyOn(console, 'error').mockImplementation(() => {});

		await expect(page.app.changeMethod('browsercloud')).rejects.toThrow(
			'QUOTA'
		);

		expect(
			(await browser.storage.sync.get('items:index'))['items:index']
		).toContain('other');
	});

	it('does not switch when the copy does not read back as written', async () => {
		const page = await openVault();
		const source = await browser.storage.local.get(null);
		const set = browser.storage.sync.set.bind(browser.storage.sync);
		const area = browser.storage.sync as {
			set(values: object): Promise<void>;
		};
		vi.spyOn(area, 'set').mockImplementationOnce((values) =>
			set({ ...values, 'auth:vaultKey:recovery': 'garbled' })
		);

		await expect(page.app.changeMethod('browsercloud')).rejects.toThrow(
			'COPY_DIFFERS'
		);

		expect(await savedMethod()).toBe('local');
		expect(await browser.storage.local.get(null)).toEqual(source);
		// What is no longer as written may be someone else's: it stays
		expect(await browser.storage.sync.get(null)).toEqual({
			'auth:vaultKey:recovery': 'garbled',
		});
	});

	it('counts a move as done when the old copy cannot be removed', async () => {
		const page = await openVault();
		expect(await page.app.vaultElsewhere()).toBeNull();
		vi.spyOn(browser.storage.local, 'remove').mockRejectedValue(
			new Error('gone')
		);
		vi.spyOn(console, 'error').mockImplementation(() => {});

		await page.app.changeMethod('browsercloud');

		expect(page.app.savingMethod.value).toBe('browsercloud');
		expect(await page.app.vaultElsewhere()).toBe('local');
	});

	it('does not overwrite a different vault in the target', async () => {
		const page = await openVault();
		await browser.storage.sync.set({
			'auth:vaultKey:password': 'other vault',
			'items:index': ['other'],
		});
		const source = await browser.storage.local.get(null);
		const target = await browser.storage.sync.get(null);

		await expect(page.app.changeMethod('browsercloud')).rejects.toThrow(
			'TARGET_HAS_VAULT'
		);

		expect(await browser.storage.local.get(null)).toEqual(source);
		expect(await browser.storage.sync.get(null)).toEqual(target);
		expect(page.app.savingMethod.value).toBe('local');
	});

	it('finishes an interrupted move without dropping entries of the copy', async () => {
		const page = await openVault();
		const remove = vi
			.spyOn(browser.storage.local, 'remove')
			.mockRejectedValueOnce(new Error('GONE'));
		vi.spyOn(console, 'error').mockImplementation(() => {});
		await page.app.changeMethod('browsercloud');
		remove.mockRestore();
		expect(await page.app.vaultElsewhere()).toBe('local');
		// Saved in the new place, then moved back onto the stale copy
		await page.useItems().save(bookmark);
		await page.app.changeMethod('local');
		const items = page.useItems();
		await items.load();
		expect(items.items.value).toEqual([bookmark]);
		expect(await browser.storage.sync.get('items:index')).toEqual({
			'items:index': undefined,
		});
	});

	// Everything another device would sync: a different vault in the cloud
	async function otherVault() {
		await openVault('browsercloud');
		const cloud = await browser.storage.sync.get(null);
		fakeBrowser.reset();
		return cloud;
	}

	const session = () => browser.storage.session.get(null);

	it('locks an open page that follows the method into another vault', async () => {
		const cloud = await otherVault();
		const page = await openVault();
		const items = page.useItems();

		await browser.storage.sync.set(cloud);
		await browser.storage.local.set({ savingMethod: 'browsercloud' });

		// Even before the page has reacted, nothing foreign is written
		await expect(items.save(bookmark)).rejects.toThrow('Not unlocked');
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

	it('locks when another vault replaces this one in place', async () => {
		const cloud = await otherVault();
		const page = await openVault('browsercloud');

		await browser.storage.sync.set(cloud);

		await state(page, 'locked');
		expect(await session()).toEqual({});
	});

	it('stays open when another page changes password and recovery key', async () => {
		const first = await openVault();
		const second = await openPage();

		await second.auth.createRecoveryKey(second.app.area());
		expect(
			await second.auth.changePassword(
				PASSWORD,
				'another password',
				second.app.area()
			)
		).toBe(true);
		await second.auth.createRecoveryKey(second.app.area());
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
			.mockRejectedValue(new Error('QUOTA'));

		await expect(
			page.app.completeSetup('browsercloud', PASSWORD)
		).rejects.toThrow('QUOTA');
		expect(page.app.state.value).toBe('setup');
		expect(await session()).toEqual({});
		spy.mockRestore();
		const written = await browser.storage.sync.get(null);

		expect(await page.app.completeSetup('browsercloud', PASSWORD)).toBe(
			'exists'
		);
		expect(page.app.state.value).toBe('locked');
		expect(await browser.storage.sync.get(null)).toEqual(written);
		expect(await savedMethod()).toBe('browsercloud');
		expect(await page.auth.unlock(PASSWORD, page.app.area())).toBeTruthy();
	});

	it('does not write a password change into the emptied source', async () => {
		const first = await openVault();
		const second = await openPage();

		const [, changed] = await Promise.all([
			first.app.changeMethod('browsercloud'),
			second.auth.changePassword(
				PASSWORD,
				'another password',
				browser.storage.local
			),
		]);

		expect(changed).toBe(true);
		expect(await browser.storage.local.get(null)).toEqual({
			savingMethod: 'browsercloud',
		});
		await first.app.lock();
		expect(
			await first.auth.unlock('another password', first.app.area())
		).toBe(true);
	});

	it('does not write a new recovery key into the emptied source', async () => {
		const first = await openVault();
		const second = await openPage();

		await Promise.all([
			first.app.changeMethod('browsercloud'),
			second.auth.createRecoveryKey(browser.storage.local),
		]);

		expect(await browser.storage.local.get(null)).toEqual({
			savingMethod: 'browsercloud',
		});
		expect(
			await browser.storage.sync.get('auth:recoveryPending')
		).not.toEqual({ 'auth:recoveryPending': undefined });
	});

	it('leaves nothing behind when a reset meets a restore', async () => {
		const first = await openVault();
		await browser.storage.local.remove('auth:vaultKey:recovery');
		vi.resetModules();
		const fresh = (await import('./useAuth')).useAuth();

		const get = vi.spyOn(browser.storage.local, 'get');

		const restored = fresh.restoreSession(browser.storage.local);
		// The reset comes while the restore is at work on the recovery key
		await vi.waitFor(
			() =>
				expect(get).toHaveBeenCalledWith([
					'auth:vaultKey:recovery',
					'auth:recoveryPending',
				]),
			{ interval: 1 }
		);
		await Promise.all([restored, first.auth.resetVault(first.app.area())]);

		// The chosen place survives a reset
		expect(await browser.storage.local.get(null)).toEqual({
			savingMethod: 'local',
		});
	});

	it('writes no recovery key when it only restores a session', async () => {
		await openVault();
		await browser.storage.local.remove('auth:vaultKey:recovery');

		const page = await openPage();

		expect(page.app.state.value).toBe('open');
		expect(
			await browser.storage.local.get('auth:vaultKey:recovery')
		).toEqual({ 'auth:vaultKey:recovery': undefined });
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
		const restored = second.auth.restoreSession(browser.storage.local);
		await vi.waitFor(() => expect(spy).toHaveBeenCalled());

		const unlocked = first.auth.unlock(PASSWORD, first.app.area());
		await Promise.race([
			unlocked,
			new Promise((resolve) => setTimeout(resolve, 500)),
		]);
		release();
		await Promise.all([restored, unlocked]);

		expect(await session()).toHaveProperty(['session:vaultKey']);
		expect(await browser.alarms.getAll()).toHaveLength(1);
	});

	it('does not store the method when neither side has a vault', async () => {
		const page = await openVault();
		await browser.storage.local.clear();
		await browser.storage.local.set({ savingMethod: 'local' });

		await page.app.changeMethod('browsercloud');

		expect(await savedMethod()).toBe('local');
		expect(page.app.savingMethod.value).toBe('local');
	});

	it('can be started again after the storage failed', async () => {
		vi.resetModules();
		vi.stubGlobal('window', new EventTarget());
		const app = (await import('./useApp')).useApp();
		vi.spyOn(browser.storage.sync, 'get').mockRejectedValueOnce(
			new Error('BROKEN')
		);

		await expect(app.start()).rejects.toThrow('BROKEN');
		await app.start();

		expect(app.state.value).toBe('setup');
	});

	// Runs `task` on another device: own local storage and session, the same
	// sync storage. The pages of both devices are closed at the change.
	async function onOtherDevice<T>(task: () => Promise<T>): Promise<T> {
		const areas = [browser.storage.local, browser.storage.session];
		closePages();
		const own = await Promise.all(areas.map((area) => area.get(null)));
		await Promise.all(areas.map((area) => area.clear()));
		const result = await task();
		closePages();
		await Promise.all(areas.map((area) => area.clear()));
		await Promise.all(areas.map((area, i) => area.set(own[i])));
		return result;
	}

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
		expect(await page.auth.unlock(PASSWORD, page.app.area())).toBe(true);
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
		await page.useItems().save(bookmark);
		expect(await browser.storage.sync.get('items:index')).toEqual({
			'items:index': undefined,
		});
	});

	it.each(['local', 'browsercloud'] as const)(
		'takes over the method %s of an older version once',
		async (method) => {
			await openVault(method);
			await browser.storage.local.remove('savingMethod');
			await browser.storage.sync.set({ savingMethod: method });
			const synced = await browser.storage.sync.get(null);

			const page = await openPage();

			expect(page.app.state.value).toBe('open');
			expect(await savedMethod()).toBe(method);
			expect(await browser.storage.sync.get(null)).toEqual(synced);

			// From now on the synced value means nothing here
			const other = method === 'local' ? 'browsercloud' : 'local';
			await browser.storage.sync.set({ savingMethod: other });
			await checked();
			expect(page.app.savingMethod.value).toBe(method);
			expect((await openPage()).app.savingMethod.value).toBe(method);
		}
	);

	it.each(['local', 'browsercloud'] as const)(
		'does not take over the method %s without a vault there',
		async (method) => {
			await browser.storage.sync.set({ savingMethod: method });

			const page = await openPage();

			expect(page.app.state.value).toBe('setup');
			expect(await savedMethod()).toBeUndefined();
			expect(await browser.storage.sync.get(null)).toEqual({
				savingMethod: method,
			});
		}
	);

	it('shows the setup when another device moves the shared vault away', async () => {
		const first = await openVault('browsercloud');
		// An earlier vault of this device
		const own = {
			'auth:vaultKey:password': 'own vault',
			'items:index': ['own'],
			'item:own': 'sealed',
		};
		await browser.storage.local.set(own);
		const shared = await browser.storage.sync.get(null);
		await onOtherDevice(async () => {
			const other = await openPage();
			expect(
				await other.app.completeSetup('browsercloud', PASSWORD)
			).toBe('exists');
			await other.auth.unlock(PASSWORD, other.app.area());
			await other.app.changeMethod('local');
			expect(other.app.state.value).toBe('open');
		});
		expect(await browser.storage.sync.get(null)).toEqual({});
		expect((await openPage()).app.state.value).toBe('setup');
		expect(await session()).toEqual({});

		// The same while a page is open
		await browser.storage.sync.set(shared);
		const page = await openPage();
		expect(page.app.state.value).toBe('locked');
		await page.auth.unlock(PASSWORD, page.app.area());
		expect(page.app.state.value).toBe('open');
		await browser.storage.sync.remove(Object.keys(shared));
		await state(page, 'setup');

		expect(first.app.savingMethod.value).toBe('browsercloud');
		expect(await browser.storage.local.get(null)).toEqual({
			savingMethod: 'browsercloud',
			...own,
		});
		// Its own vault can still be chosen, and is not overwritten
		expect(await page.app.completeSetup('local', PASSWORD)).toBe('exists');
		expect(page.app.state.value).toBe('locked');
		expect(await browser.storage.local.get(null)).toEqual({
			savingMethod: 'local',
			...own,
		});
	});

	// Lets the checks which a storage event has queued finish
	const checked = () => navigator.locks.request('wirelock-vault', () => {});

	// One signature only, so that an async implementation type-checks
	const localArea = () =>
		browser.storage.local as { set(values: object): Promise<void> };

	const PASSWORD_WRAP = 'auth:vaultKey:password';
	const RECOVERY_WRAP = 'auth:vaultKey:recovery';

	it.each([
		['password first', PASSWORD_WRAP, RECOVERY_WRAP],
		['recovery key first', RECOVERY_WRAP, PASSWORD_WRAP],
	])(
		'locks when the wraps of another vault arrive one by one, %s',
		async (_, one, two) => {
			const cloud = await otherVault();
			const page = await openVault('browsercloud');
			const items = page.useItems();
			const arrive = async (key: string) => {
				await browser.storage.sync.set({ [key]: cloud[key] });
				await checked();
			};

			await arrive(one);
			await arrive(two);

			expect(page.app.state.value).toBe('locked');
			expect(await session()).toEqual({});
			const foreign = await browser.storage.sync.get(null);
			await expect(items.save(bookmark)).rejects.toThrow('Not unlocked');
			await expect(
				page.auth.createRecoveryKey(page.app.area())
			).rejects.toThrow('Not unlocked');
			expect(await browser.storage.sync.get(null)).toEqual(foreign);
		}
	);

	it('locks when the password was changed on another device', async () => {
		const page = await openVault();

		await browser.storage.local.set({ [PASSWORD_WRAP]: 'changed' });

		await state(page, 'locked');
		expect(await session()).toEqual({});
	});

	it('does not lock while another page is changing the password', async () => {
		const first = await openVault();
		const second = await openPage();
		const items = first.useItems();
		const set = browser.storage.local.set.bind(browser.storage.local);
		let saved: Promise<void> | undefined;
		vi.spyOn(localArea(), 'set').mockImplementation(
			async (values: object) => {
				await set(values as Record<string, unknown>);
				if (PASSWORD_WRAP in values && !saved) {
					// A check right after the write, before the change is done
					saved = items.save(bookmark);
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
			}
		);

		await second.auth.changePassword(
			PASSWORD,
			'another password',
			second.app.area()
		);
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
			new Error('QUOTA')
		);

		await expect(
			page.auth.changePassword(
				PASSWORD,
				'another password',
				page.app.area()
			)
		).rejects.toThrow('QUOTA');

		await page.useItems().save(bookmark);
		expect(page.app.state.value).toBe('open');
	});

	it('writes no recovery key over a vault that arrives meanwhile', async () => {
		const page = await openVault();
		const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
		vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(
			async (...args) => {
				await browser.storage.local.set({
					[PASSWORD_WRAP]: 'foreign',
					[RECOVERY_WRAP]: 'foreign',
				});
				return encrypt(...args);
			}
		);

		await expect(
			page.auth.createRecoveryKey(page.app.area())
		).rejects.toThrow('Not unlocked');

		expect(await browser.storage.local.get(RECOVERY_WRAP)).toEqual({
			[RECOVERY_WRAP]: 'foreign',
		});
	});

	it('shows unlock when the setup fails after the method was stored', async () => {
		const page = await openPage();
		const set = browser.storage.local.set.bind(browser.storage.local);
		const spy = vi
			.spyOn(localArea(), 'set')
			.mockImplementation(async (values: object) => {
				if (RECOVERY_WRAP in values) throw new Error('QUOTA');
				await set(values as Record<string, unknown>);
			});

		await expect(page.app.completeSetup('local', PASSWORD)).rejects.toThrow(
			'QUOTA'
		);

		expect(page.app.savingMethod.value).toBe('local');
		expect(page.app.state.value).toBe('locked');
		spy.mockRestore();
		expect(await page.auth.unlock(PASSWORD, page.app.area())).toBe(true);
	});
});
