// Where the vaults live in storage and who may write them
import { storage } from 'wxt/utils/storage';
import type { SavingMethod } from '../types/items';

export type StorageArea =
	typeof browser.storage.sync | typeof browser.storage.local;

// Chosen per device: another one may keep its vaults elsewhere
export const savingMethodItem =
	storage.defineItem<SavingMethod>('local:savingMethod');

// The account opened last on this device, tried first when unlocking
export const accountIdItem = storage.defineItem<string>('local:accountId');

// The method as stored; another page may have changed it just now
export async function storedMethod(): Promise<SavingMethod> {
	return (await savingMethodItem.getValue()) ?? 'local';
}

export const areaName = (method: SavingMethod | null) =>
	method === 'browsercloud' ? 'sync' : 'local';
export const areaOf = (method: SavingMethod | null): StorageArea =>
	method === 'browsercloud' ? browser.storage.sync : browser.storage.local;

// Data of versions before `wl1` is none
export const isVaultData = (key: string) => key.startsWith('wl1:');

// Locks across all pages and the background. Always taken in this order, never
// the other way round: vault (accounts, vaults, method), items (entries),
// session (`withSessionLock`). None of them is reentrant.
export function withVaultLock<T>(task: () => Promise<T>): Promise<T> {
	return navigator.locks.request('wirelock-vault', task);
}

export function withItemsLock<T>(task: () => Promise<T>): Promise<T> {
	return navigator.locks.request('wirelock-items', task);
}
