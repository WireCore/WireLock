// The `wl1:` records of docs/format.md in a storage area
import type { StoredRecord } from '@wirelock/client';
import type { AccountRecord, ItemRecord, VaultRecord } from '@wirelock/core';
import type { SavingMethod } from '../types/items';
import type { OpenVaults } from './open';
import { isTooLarge, writeCopy } from './serverArea';
import { areaOf, type StorageArea } from './vault';

export const ACCOUNT = 'wl1:account:';
export const VAULT = 'wl1:vault:';
export const ITEM = 'wl1:item:';

// The limits of the browser cloud, in bytes
export const SYNC_QUOTA = 102_400;
export const SYNC_ITEM_QUOTA = 8_192;
// Kept free for changes of an account: a full cloud must not block recovery
export const SYNC_RESERVE = 1_024;

type StorageErrorCode =
	| 'full'
	| 'deviceFull'
	| 'itemTooLarge'
	| 'locked'
	| 'cycle'
	| 'occupied'
	// Of a move: entries which the user can choose between
	| 'conflicts'
	| 'inUse'
	| 'noVault'
	| 'tagExists'
	| 'differs'
	| 'changed'
	// This needs the server, but nobody is signed in there
	| 'noServer'
	// Of a vault with something in it which the server lacks
	| 'unsent'
	// Of a vault which the server has no more: an entry in it could not go back
	// to where the server has it, as that vault was deleted here
	| 'moveFirst'
	// The login does not belong to the copy on this device
	| 'otherAccount'
	// Of a vault which a merge still needs
	| 'unmerged'
	// More than the server takes for one entry
	| 'tooLarge'
	// The vaults were deleted on the server: `keepHere`
	| 'stopped'
	// A move to or from the server has to end first
	| 'moving'
	// The password was changed on another device, and has not opened here yet
	| 'notOpened'
	// Private vaults are still sealed to the user key from before a recovery
	| 'sealed'
	// Another device has made the new access, and nobody has compared its fingerprint here
	| 'notCompared'
	// Of a vault of an organisation: it is made on the server, and never a private one
	| 'shared'
	// Of one, too: the person may not do that there, or not any more
	| 'right'
	// The person has no access to it any more
	| 'noAccess'
	// It is there, but its key does not open or was not accepted
	| 'closed'
	// The entry is in the vault of an organisation by now: the user says where to save
	| 'movedShared'
	// The entry is on its way into another vault
	| 'onTheWay'
	// The person manages the vault only by the access which would be given anew
	| 'onlyWay'
	// It was taken away to be given anew, and that has failed
	| 'notGiven'
	// The same, and nobody knows whether it was taken away
	| 'maybeGone';

export class StorageError extends Error {
	readonly code: StorageErrorCode;

	// With `full`: the bytes which were missing, unless the browser refused
	readonly missing?: number;

	// With `itemTooLarge`: the keys of these records, unless the browser refused
	readonly keys?: string[];

	constructor(code: StorageErrorCode, missing?: number, keys?: string[]) {
		super(code);
		this.missing = missing;
		this.keys = keys;
		this.name = 'StorageError';
		this.code = code;
	}
}

// The secret opens a later account which the server names, and which this device has not
// made: the user has to compare the fingerprint of `publicKey` first
export class CompareError extends Error {
	constructor(readonly publicKey: string) {
		super('notCompared');
		this.name = 'CompareError';
	}
}

// With `org`: of an organisation, see `StoredRecord`
export type AnyVault = VaultRecord &
	Pick<
		StoredRecord,
		| 'org'
		| 'right'
		| 'via'
		| 'team'
		| 'from'
		| 'version'
		| 'lineage'
		| 'nameVersion'
		| 'stale'
		| 'exposedAt'
		| 'sealed'
	>;

export interface Records {
	accounts: Map<string, AccountRecord>;
	vaults: Map<string, AnyVault>;
	items: Map<string, ItemRecord & Pick<StoredRecord, 'kv' | 'editedAt'>>;
}

// Of a vault of an organisation, or an entry in one
export const isShared = (record?: unknown): boolean =>
	field(record, 'org') !== undefined || field(record, 'kv') !== undefined;

const field = (value: unknown, name: string): unknown =>
	typeof value === 'object' && value !== null
		? Reflect.get(value, name)
		: undefined;

// Checks only what says to whom a record belongs; packages/core checks the
// rest when it opens one
export function parseRecords(data: Record<string, unknown>): Records {
	const records: Records = {
		accounts: new Map(),
		vaults: new Map(),
		items: new Map(),
	};
	for (const [key, value] of Object.entries(data)) {
		if (key.startsWith(ACCOUNT)) {
			if (
				Number.isSafeInteger(field(value, 'keyId')) &&
				(field(value, 'keyId') as number) >= 1 &&
				typeof field(value, 'publicKey') === 'string'
			)
				records.accounts.set(
					key.slice(ACCOUNT.length),
					value as AccountRecord
				);
		} else if (key.startsWith(VAULT)) {
			if (typeof field(value, 'account') === 'string')
				records.vaults.set(key.slice(VAULT.length), value as AnyVault);
		} else if (key.startsWith(ITEM)) {
			records.items.set(
				key.slice(ITEM.length),
				typeof field(value, 'v') === 'string'
					? (value as ItemRecord)
					: // Damaged: of no vault, and it does not open
						{ v: '', k: '', d: '' }
			);
		}
	}
	return records;
}

export async function readRecords(area: StorageArea): Promise<Records> {
	return parseRecords(await area.get(null));
}

export async function readAccount(
	area: StorageArea,
	id: string
): Promise<AccountRecord | undefined> {
	const data = await area.get(ACCOUNT + id);
	return parseRecords(data).accounts.get(id);
}

// The keys of an account, its vaults and their entries. `known`: vaults of the
// account whose own record may be missing here
export function keysOf(
	{ accounts, vaults, items }: Records,
	accountId: string,
	known: string[] = []
): string[] {
	const own = [...vaults].filter(([, v]) => v.account === accountId);
	const ids = new Set([...known, ...own.map(([id]) => id)]);
	return [
		...(accounts.has(accountId) ? [ACCOUNT + accountId] : []),
		...own.map(([id]) => VAULT + id),
		...[...items]
			.filter(([, item]) => ids.has(item.v))
			.map(([id]) => ITEM + id),
	];
}

// The ids of the accounts whose record is among `keys`, readable or not
export const accountIdsIn = (keys: string[]): string[] =>
	keys
		.filter((key) => key.startsWith(ACCOUNT))
		.map((key) => key.slice(ACCOUNT.length));

const bytes = (text: string) => new TextEncoder().encode(text).length;
// As the browsers count
const sizes = (data: Record<string, unknown>) =>
	Object.entries(data)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => bytes(key) + bytes(JSON.stringify(value)));
export const bytesOf = (data: Record<string, unknown>) =>
	sizes(data).reduce((sum, size) => sum + size, 0);

async function checkQuota(set: Record<string, unknown>): Promise<void> {
	const { sync } = browser.storage;
	const large = Object.entries(set).filter(
		([key, value]) => bytesOf({ [key]: value }) > SYNC_ITEM_QUOTA
	);
	if (large.length > 0)
		throw new StorageError(
			'itemTooLarge',
			undefined,
			large.map(([key]) => key)
		);
	const keys = Object.keys(set);
	const replaced = await sync.get<Record<string, unknown>>(keys);
	const changesAccount =
		keys.length === 1 &&
		keys[0].startsWith(ACCOUNT) &&
		bytesOf(replaced) > 0;
	const limit = changesAccount ? SYNC_QUOTA : SYNC_QUOTA - SYNC_RESERVE;
	// Not every browser can tell
	const used =
		typeof sync.getBytesInUse === 'function'
			? await sync.getBytesInUse(null)
			: bytesOf(await sync.get(null));
	const growth = bytesOf(set) - bytesOf(replaced);
	// A full cloud must not block what makes room in it
	if (growth > 0 && used + growth > limit)
		throw new StorageError('full', used + growth - limit);
}

export function translate(method: SavingMethod, error: unknown): unknown {
	if (method !== 'browsercloud')
		return /quota/i.test(String(error))
			? new StorageError('deviceFull')
			: error;
	const text = error instanceof Error ? error.message : String(error);
	// Too many writes in a short time pass by themselves
	if (!/quota/i.test(text) || /WRITE_?OPERATIONS/i.test(text)) return error;
	return new StorageError(/PER_?ITEM/i.test(text) ? 'itemTooLarge' : 'full');
}

// Call inside the items lock. Writes all of `set` or nothing, and only then
// removes. `vaults`: with whose keys the entries were sealed
export async function writeRecords(
	method: SavingMethod,
	set: Record<string, unknown>,
	remove: string[] = [],
	vaults: OpenVaults = new Map()
): Promise<void> {
	const area = areaOf(method);
	const refused = (error: unknown) => {
		throw translate(method, error);
	};
	if (Object.keys(set).length > 0) {
		if (method === 'browsercloud') await checkQuota(set);
		if (method === 'server' && Object.values(set).some(isTooLarge))
			throw new StorageError('tooLarge');
		await (
			method === 'server' ? writeCopy(set, vaults) : area.set(set)
		).catch(refused);
	}
	// The server area keeps what is removed until the sync, which takes room
	if (remove.length > 0) await area.remove(remove).catch(refused);
}
