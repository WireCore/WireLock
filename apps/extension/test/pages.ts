import { expect, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { ReadableItem, SavingMethod } from '../types/items';

export const PASSWORD = 'correct horse';
export const NEW_PASSWORD = 'battery staple';

type Fields<T> = T extends unknown ? Omit<T, 'vaultId'> : never;
export type NewItem = Fields<ReadableItem>;

export const bookmark = (
	id = 'b1',
	parentId: string | null = null
): NewItem => ({
	id,
	type: 'bookmark',
	title: `Title of ${id}`,
	url: 'https://example.com',
	parentId,
	createdAt: 1,
});
export const folder = (
	id: string,
	parentId: string | null = null
): NewItem => ({ id, type: 'folder', name: id, parentId, createdAt: 1 });

// An extension page: own module singletons and own window
export async function openPage() {
	vi.resetModules();
	const win = new EventTarget();
	vi.stubGlobal('window', win);
	const { useApp } = await import('../composables/useApp');
	const { useAuth } = await import('../composables/useAuth');
	const { useItems } = await import('../composables/useItems');
	const { useStorageMove } = await import('../composables/useStorageMove');
	const app = useApp();
	await app.start();
	const store = useItems();
	return {
		app,
		auth: useAuth(),
		move: useStorageMove(),
		store,
		win,
		// Into the only vault, as the forms do
		add: async (item: NewItem = bookmark()) => {
			await store.load();
			return store.save({ ...item, vaultId: store.vaults.value[0].id });
		},
		// The entries as stored now, without the vault
		list: async () => {
			await store.load();
			return store.items.value
				.map(({ vaultId, ...item }) => {
					expect(vaultId).toEqual(expect.any(String));
					return item;
				})
				.sort((a, b) => (a.id < b.id ? -1 : 1));
		},
	};
}

export type Page = Awaited<ReturnType<typeof openPage>>;

// A page with a fresh, open vault (recovery key acknowledged)
export async function openVault(
	method: SavingMethod = 'local',
	password = PASSWORD
) {
	const page = await openPage();
	await page.app.completeSetup(method, password, 'Private');
	await page.auth.acknowledgeRecoveryKey();
	return page;
}

// WXT watches its items on the area itself
export function closePages() {
	const { onChanged, local, session } = fakeBrowser.storage;
	for (const event of [onChanged, local.onChanged, session.onChanged])
		event.removeAllListeners();
}

// Runs `task` on another device: own local storage and session, the same
// sync storage. The pages of both devices are closed at the change.
export async function onOtherDevice<T>(task: () => Promise<T>): Promise<T> {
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

export const state = (page: Page, expected: string) =>
	vi.waitFor(() => expect(page.app.state.value).toBe(expected));

// What the user has to choose, of the server, on the page opened last
export async function openConflicts() {
	const { useConflicts } = await import('../composables/useConflicts');
	const view = useConflicts();
	await view.refresh();
	return view;
}

// Lets the checks which a storage event has queued finish
export const checked = () =>
	navigator.locks.request('wirelock-vault', () => {});

export const session = () => browser.storage.session.get(null);

export const vaultData = async (area: 'local' | 'sync') =>
	Object.fromEntries(
		Object.entries(await browser.storage[area].get(null)).filter(([key]) =>
			key.startsWith('wl1:')
		)
	);

export const keyOf = async (area: 'local' | 'sync', prefix: string) =>
	Object.keys(await vaultData(area)).find((key) => key.startsWith(prefix))!;

// One signature only, so that an async implementation type-checks
export const settable = (area: 'local' | 'sync') =>
	browser.storage[area] as { set(values: object): Promise<void> };

// What another device has put into an area
export const OTHER = {
	'wl1:account:other': { keyId: 1, publicKey: 'p' },
	'wl1:vault:other': { account: 'other', key: 'k', name: 'n' },
	'wl1:item:other': { v: 'other', k: 'k', d: 'd' },
};

// What a version before `wl1` has left
export const OLD = {
	'auth:vaultKey:password': 'old',
	'items:index': ['old'],
	'item:old': 'sealed',
};
