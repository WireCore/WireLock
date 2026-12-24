import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
	(await browser.storage.sync.get('savingMethod')).savingMethod;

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
		await browser.storage.sync.set({ savingMethod: 'local' });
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

	it('never overwrites a vault that is already in the target', async () => {
		const first = await openVault('browsercloud');
		await first.app.lock();
		const before = await browser.storage.sync.get(null);
		// The second device: the method has not arrived yet
		await browser.storage.sync.remove('savingMethod');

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

		expect(await savedMethod()).toBe('browsercloud');
		expect(await browser.storage.local.get(null)).toEqual({});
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
		await expect(page.app.changeMethod('browsercloud')).rejects.toThrow(
			'GONE'
		);
		remove.mockRestore();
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
});
