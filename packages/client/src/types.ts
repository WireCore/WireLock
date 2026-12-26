import type { AccountRecord } from '@wirelock/core';

// What the server and the store of the host exchange: docs/protocol.md

export interface KeysDto {
	accountId: string;
	record: AccountRecord;
	revision: number;
}

export interface ItemDto {
	id: string;
	v: string;
	k: string | null; // null: a tombstone
	d: string | null;
	t: number | null;
	revision: number;
}

export interface VaultState {
	seq: number;
	epoch: string;
}

export interface VaultDto extends VaultState {
	id: string;
	key: string;
	name: string;
	revision: number;
	items: ItemDto[];
	full: boolean;
}

export interface SyncRequest {
	accountId?: string;
	keys: number;
	vaults: Record<string, VaultState>;
}

export interface SyncAnswer {
	reset?: true;
	keys?: KeysDto | null;
	vaults: VaultDto[];
	deletedVaults: string[];
	unknownVaults: string[];
	more: boolean;
}

export type Change =
	| { kind: 'vault'; id: string; revision: number; key: string; name: string }
	| {
			kind: 'item';
			id: string;
			revision: number;
			v: string;
			k: string;
			d: string;
			t: number | null;
	  }
	| { kind: 'deleteItem'; id: string; revision: number }
	| { kind: 'deleteVault'; id: string; revision: number; seq: number };

export interface ChangesRequest {
	epochs: Record<string, string>;
	changes: Change[];
	// Only while the keys have this revision, else `S-CF` for all of it
	keys?: number;
}

export type RefusalCode =
	| 'S-CF'
	| 'S-EP'
	| 'S-KV'
	| 'S-SL'
	| 'S-FL'
	| 'NF'
	| 'EX'
	| 'V-IP'
	| 'A-NATR';

export type ChangeResult =
	| { id: string; ok: true; revision: number; epoch?: string }
	| { id: string; ok: false; code: RefusalCode; current?: ItemDto | null };

// A `wl1:` record of an entry (v, k, d, t) or of a vault (account, key, name).
// Accounts are stored beside them, but do not go through the queue.
export interface StoredRecord {
	v?: string;
	k?: string;
	d?: string;
	t?: number | null;
	account?: string;
	key?: string;
	name?: string;
}

// `null` stands for no record: a tombstone on the server, a removal here
export interface Theirs {
	record: StoredRecord | null;
	revision: number;
	// After a restored backup: what the server has now instead of `record`, which
	// only this device may still know
	server?: Theirs;
}

// Of a record with changes the server has not confirmed
export interface Mark {
	revision: number;
	// As last known to both sides; null: new, or both sides share nothing
	base: StoredRecord | null;
	// As in a request without an answer yet
	sent?: StoredRecord | null;
	// What the server has, if it has to be merged with the record here
	theirs?: Theirs;
}

// The copy on the device. Records, revisions and marks by `wl1:` key
export interface Replica {
	// null: removed here, not confirmed yet
	records: Map<string, StoredRecord | null>;
	revisions: Map<string, number>;
	marks: Map<string, Mark>;
	// By id, only vaults which the server has
	vaults: Map<string, VaultState>;
}

// What to write, all of it or nothing; `undefined` removes
export interface ReplicaPatch {
	records?: Map<string, StoredRecord | null | undefined>;
	revisions?: Map<string, number | undefined>;
	marks?: Map<string, Mark | undefined>;
	vaults?: Map<string, VaultState | undefined>;
}

export interface ReplicaStore {
	read(): Promise<Replica>;
	// Under the lock of the host: `now` is what is stored at that moment
	apply(change: (now: Replica) => ReplicaPatch): Promise<void>;
}
