import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import v1 from '../test/fixtures/v1.json';
import v2 from '../test/fixtures/v2.json';

const fixtures = { v1, v2 };

// Simulates a freshly opened popup: module singletons are reset
async function openPopup() {
	vi.resetModules();
	const { useAuth } = await import('./useAuth');
	const { useItems } = await import('./useItems');
	return { auth: useAuth(), store: useItems('local') };
}

async function load(name: keyof typeof fixtures) {
	await browser.storage.local.set(fixtures[name].storage);
	return { fixture: fixtures[name], ...(await openPopup()) };
}

describe('vaults written by v0.2.0', () => {
	const area = () => browser.storage.local;

	beforeEach(() => {
		fakeBrowser.reset();
	});

	it.each(['v1', 'v2'] as const)(
		'opens a %s vault with every item',
		async (name) => {
			const { fixture, auth, store } = await load(name);
			expect(await auth.unlock(fixture.password, area())).toBe(true);
			await store.load();
			expect(store.items.value).toEqual(fixture.items);
		}
	);

	it('opens the v2 vault with its recovery key', async () => {
		const { fixture, auth, store } = await load('v2');
		expect(await auth.recover(v2.recoveryKey, 'new password', area())).toBe(
			true
		);
		await store.load();
		expect(store.items.value).toEqual(fixture.items);
	});

	it.each(['v1', 'v2'] as const)(
		'rejects a wrong password for a %s vault and leaves the storage untouched',
		async (name) => {
			const { fixture, auth } = await load(name);
			expect(await auth.unlock('wrong', area())).toBe(false);
			expect(await area().get(null)).toEqual(fixture.storage);
		}
	);
});
