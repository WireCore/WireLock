// Where the vaults live in storage and who may write them
import { storage } from 'wxt/utils/storage';
import type { SavingMethod } from '../types/items';
import { changedRecords, serverArea } from './serverArea';

// What all places have in common. Write only inside the items lock: the server
// area keeps its queue by it.
export interface StorageArea {
	get(keys: string | string[] | null): Promise<Record<string, unknown>>;
	set(data: Record<string, unknown>): Promise<void>;
	remove(keys: string[]): Promise<void>;
}

// Chosen per device: another one may keep its vaults elsewhere
export const savingMethodItem =
	storage.defineItem<SavingMethod>('local:savingMethod');

// The account opened last on this device, tried first when unlocking
export const accountIdItem = storage.defineItem<string>('local:accountId');

// The method as stored; another page may have changed it just now
export async function storedMethod(): Promise<SavingMethod> {
	return (await savingMethodItem.getValue()) ?? 'local';
}

export function areaOf(method: SavingMethod): StorageArea {
	if (method === 'server') return serverArea;
	return method === 'browsercloud'
		? browser.storage.sync
		: browser.storage.local;
}

// Tells the keys which have changed in the area of `method`, for as long as the
// page lives. Without a method it is the local one.
export function watchArea(
	method: () => SavingMethod | null,
	onChange: (keys: string[]) => void
): void {
	browser.storage.onChanged.addListener((changes, changed) => {
		const now = method();
		if (changed !== (now === 'browsercloud' ? 'sync' : 'local')) return;
		const keys =
			now === 'server' ? changedRecords(changes) : Object.keys(changes);
		if (keys.length > 0) onChange(keys);
	});
}

// Data of versions before `wl1` is none
export const isVaultData = (key: string) => key.startsWith('wl1:');

// Locks across all pages and the background. Always taken in this order, never
// the other way round: vault (accounts, vaults, method), items (entries),
// session (`withSessionLock`). None of them is reentrant. Before them come those of
// the sync (`withSyncLock`) and of the keys of organisations (`orgKeys.ts`), which
// nobody holds together. After all of them, for a short write only, the one of the
// accepted vault keys: `withAnchorsLock`.
export function withVaultLock<T>(task: () => Promise<T>): Promise<T> {
	return navigator.locks.request('wirelock-vault', task);
}

export function withAnchorsLock<T>(task: () => Promise<T>): Promise<T> {
	return navigator.locks.request('wirelock-anchors', task);
}

export function withItemsLock<T>(task: () => Promise<T>): Promise<T> {
	return navigator.locks.request('wirelock-items', task);
}
