// Where a vault lives in storage, what identifies it and who may write it
import { storage } from 'wxt/utils/storage';
import type { SavingMethod } from '../types/items';

// Vault key, encrypted with the master password
export const PASSWORD_WRAP_KEY = 'auth:vaultKey:password';
// Vault key, encrypted with the recovery key
export const RECOVERY_WRAP_KEY = 'auth:vaultKey:recovery';
// Not yet acknowledged recovery key, encrypted with the vault key,
// so it is shown again after the popup was closed
export const RECOVERY_PENDING_KEY = 'auth:recoveryPending';
// Legacy (v1): items encrypted directly with the master password
export const VERIFICATION_KEY = 'auth:verification';
export const INDEX_KEY = 'items:index';

export type StorageArea =
	typeof browser.storage.sync | typeof browser.storage.local;

export const savingMethodItem =
	storage.defineItem<SavingMethod>('sync:savingMethod');

export const areaName = (method: SavingMethod | null) =>
	method === 'browsercloud' ? 'sync' : 'local';
export const areaOf = (method: SavingMethod | null): StorageArea =>
	method === 'browsercloud' ? browser.storage.sync : browser.storage.local;

// The area of the stored method, which a move may just have changed
export async function storedArea(fallback: StorageArea): Promise<StorageArea> {
	const method = await savingMethodItem.getValue();
	return method ? areaOf(method) : fallback;
}

export function isVaultData(key: string): boolean {
	return (
		key === INDEX_KEY || key.startsWith('item:') || key.startsWith('auth:')
	);
}

// The wrapped keys identify a vault: they are random for each one
export interface Wraps {
	password?: string;
	recovery?: string;
}

export async function readWraps(area: StorageArea): Promise<Wraps> {
	const result = await area.get<Record<string, unknown>>([
		PASSWORD_WRAP_KEY,
		RECOVERY_WRAP_KEY,
	]);
	return {
		password: result['auth:vaultKey:password'] as string | undefined,
		recovery: result['auth:vaultKey:recovery'] as string | undefined,
	};
}

// One wrap may have been replaced by a new password or recovery key
export function sameVault(a: Wraps, b: Wraps): boolean {
	return (
		(!!a.password && a.password === b.password) ||
		(!!a.recovery && a.recovery === b.recovery)
	);
}

// Locks across all pages and the background. Always taken in this order, never
// the other way round: vault (keys, method), items (entries, index), session
// (`withSessionLock`). None of them is reentrant.
export function withVaultLock<T>(task: () => Promise<T>): Promise<T> {
	return navigator.locks.request('wirelock-vault', task);
}

export function withItemsLock<T>(task: () => Promise<T>): Promise<T> {
	return navigator.locks.request('wirelock-items', task);
}
