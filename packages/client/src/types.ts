import type { AccountRecord } from '@wirelock/core';

// What the server and the store of the host exchange: docs/protocol.md

export interface KeysDto {
	accountId: string;
	record: AccountRecord;
	revision: number;
	// From before a recovery, as long as something is sealed to them
	sealed?: SealedKeys[];
}

export interface SealedKeys {
	keyId: number;
	record: AccountRecord;
	// Only on a device: it was the one in use there, and stays whatever the server names
	own?: true;
}

export type Right = 'read' | 'write' | 'manage';

// How the person comes to a vault of an organisation
export interface Shared {
	org: string;
	right: Right;
	// Whose key opens the wrap: the own membership key, a team's or the org key
	via: 'member' | 'team' | 'org';
	team?: string;
	// The public key of who made the wrap: to be compared with the pin
	from: string;
	// Of the vault key in it
	version: number;
	// The hashes of the keys before, under that key; missing with version 1
	lineage?: string;
	stale: boolean;
	exposedAt?: number;
}

export interface Sent {
	from: string;
	wrap: string;
}

export interface TeamDto {
	id: string;
	name: string;
	members: string[];
	key: { keyId: number; publicKey: string; stale: boolean } | null;
	own: Sent | null;
	org: Sent | null;
}

export interface OrgDto {
	id: string;
	name: string;
	role: 'owner' | 'admin' | 'member';
	memberId: string;
	// Without access for now: the device keeps what it knew of the rest
	resting: boolean;
	key?: {
		keyId: number;
		publicKey: string;
		wrap: string;
		stale: boolean;
		from?: string;
		userKeyId?: number;
	} | null;
	nextKeyId?: number;
	pinsRevision?: number;
	pins?: string;
	orgKey?: {
		keyId: number;
		publicKey: string;
		stale: boolean;
		own: Sent | null;
	} | null;
	adminsSeeAll?: boolean;
	recovery?: true;
	recoverable?: boolean;
	recoveryRequests?: number;
	teamsRevision?: string;
	teams?: TeamDto[];
	requests?: number;
	vouches?: number;
	// Only for managers, and only with such a limit
	vaultPlan?: { used: number; limit: number };
}

export interface MemberDto {
	// Of the membership
	id: string;
	userId: string;
	name: string;
	email: string;
	role: OrgDto['role'];
	resting: boolean;
	ending: boolean;
	key: { keyId: number; publicKey: string } | null;
	// The provisioner: no person, without a name and an address
	service?: true;
}

// What managers see of the provisioner
export interface ProvisionerDto {
	memberId: string;
	// Of its access, in ms; null: it is set up
	expiresAt: number | null;
	// See `provisionerTag` of the core
	tag: string | null;
	// When its last session began
	seenAt: number | null;
	// Whether somebody has given it the org key
	hasKey: boolean;
}

// Who renewed a key tells it to each member: `subject` is a member id or `org`
export interface VouchDto {
	id: string;
	subject: string;
	keyId: number;
	from: string;
	wrap: string;
}

// What a renewal takes now. `keyId`, `version` on top: of the new key. The wraps are
// those of the old one, with the public key of what is in them.
export interface Recipient {
	memberId: string;
	keyId: number;
	publicKey: string;
}
export interface GranteeKey {
	granteeType: 'member' | 'team' | 'org';
	granteeId: string;
	keyId: number;
	publicKey: string;
	// Of a grant for a vault, except for that of the org: under the old vault key
	proof?: string;
}
export type OldTeam = Sent & {
	teamId: string;
	keyId: number;
	publicKey: string;
};
// `proof`: only with those of a team, of its grant
export type OldVault = Sent & {
	vaultId: string;
	keyVersion: number;
	lineage?: string;
	proof?: string;
};

export interface MembershipKeySet {
	keyId: number;
	org: (Sent & { keyId: number; publicKey: string }) | null;
	teams: OldTeam[];
	vaults: OldVault[];
	vouches: Recipient[];
}
export interface OrgKeySet {
	keyId: number;
	grants: Recipient[];
	teams: OldTeam[];
	vaults: OldVault[];
	vouches: Recipient[];
	recoveries: (Recipient & { wrap: string })[];
}
export interface TeamKeySet {
	keyId: number;
	grants: GranteeKey[];
	vaults: OldVault[];
}
export interface VaultSet {
	version: number;
	grants: GranteeKey[];
}

// Somebody needs a key. `keyId` and `publicKey` are those it is to be sealed to.
export type KeyRequest = {
	id: string;
	keyId: number;
	publicKey: string;
} & (
	| { kind: 'org_key'; memberId: string; orgKeyId: number }
	| { kind: 'vault_org'; vaultId: string; keyVersion: number }
	| {
			kind: 'team_key';
			teamId: string;
			memberId: string;
			teamKeyId: number;
	  }
	| { kind: 'team_org'; teamId: string; teamKeyId: number }
);

export interface ItemDto {
	id: string;
	v: string;
	k: string | null; // null: a tombstone
	d: string | null;
	t: number | null;
	revision: number;
	// Only in vaults of organisations: the version of the vault key that sealed
	// `k`, and when `d` last changed
	kv?: number;
	editedAt?: number;
}

export interface VaultState {
	seq: number;
	epoch: string;
}

export interface VaultDto extends VaultState {
	id: string;
	// Empty: a shared one is closed, the wrap for this person did not open and is gone
	key: string;
	name: string;
	revision: number;
	items: ItemDto[];
	full: boolean;
	// Missing: a private vault
	shared?: Shared;
	// The `keyId` of the old user key that `key` is sealed to
	sealed?: number;
}

export interface SyncRequest {
	accountId?: string;
	keys: number;
	vaults: Record<string, VaultState>;
	// The known revisions, by organisation
	pins?: Record<string, number>;
	teams?: Record<string, string>;
}

export interface SyncAnswer {
	reset?: true;
	keys?: KeysDto | null;
	vaults: VaultDto[];
	deletedVaults: string[];
	unknownVaults: string[];
	// Missing, also from an older server: nothing is known of them
	lostVaults?: string[];
	orgs?: OrgDto[];
	recovery?: {
		next: { keyId: number; publicKey: string; since: number } | null;
		requests: { id: string; org: string; since: number }[];
	};
	more: boolean;
}

export type Change =
	| {
			kind: 'vault';
			id: string;
			revision: number;
			// Only of a private one, with the user key it is sealed to; missing: 1
			key?: string;
			keyId?: number;
			name: string;
	  }
	| {
			kind: 'item';
			id: string;
			revision: number;
			v: string;
			k: string;
			d: string;
			t: number | null;
			kv?: number;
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
	// Of an entry in a vault of an organisation, as in `ItemDto`. Below 0: the
	// `kv` of a grant in `Kept`.
	kv?: number;
	editedAt?: number;
	// Of a vault of an organisation, as in `Shared`. `org` tells it from a
	// private one.
	org?: string;
	right?: Right;
	via?: Shared['via'];
	team?: string;
	from?: string;
	version?: number;
	lineage?: string;
	stale?: boolean;
	exposedAt?: number;
	// What sealed `name`, if not `version`: like `kv` of an entry
	nameVersion?: number;
	// Of a private vault from before a recovery, as in `VaultDto`
	sealed?: number;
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
	// A new entry which is a copy of `record`, stored under `key`: that one goes
	// once the server has this one (`moveAcross`)
	moved?: { key: string; record: StoredRecord };
	// A removal by such a move
	copied?: true;
}

// A move which was not made, or which has left the entry beside its copy.
// `moving`: on its way already. `exists`: the copy is there. `changed`: it is not
// what was copied any more. `conflict`: it has to be merged first. `lost`: its vault
// is out of reach. `A-NATR`: the right does not allow the deletion. `key`: the target
// vault has another key by now.
export interface Unmoved {
	key: string;
	reason:
		| ('moving' | 'exists' | 'changed')
		| ('conflict' | 'lost' | 'A-NATR' | 'key');
}

// An earlier way to the key of a vault of an organisation, complete from the
// user key on: the keys in `orgs` can be others by now
export interface OldGrant {
	// What the entries sealed with it have as `kv`: `version`, or below 0 if the
	// server was restored since and may have another key of that version
	kv: number;
	version: number;
	org: string;
	memberId?: string;
	key: string;
	from: string;
	via: Shared['via'];
	team?: string;
	// With the `userKeyId` in any case: the active user key can change
	member?: OrgDto['key'];
	// Of the team or the org, with the wrap for the person
	group?: { keyId: number; publicKey: string } & Sent;
}

// Of a vault of an organisation: what changes which wait still need, though the
// key was renewed or the access is lost
export interface Kept {
	// The versions above 0 are of this one
	epoch: string;
	grants: OldGrant[];
	// Without access: the vault, if a new name of it waits
	vault?: { record: StoredRecord; mark: Mark };
	// The access was lost with so many changes, and nobody was told yet
	lost?: number;
}

// The copy on the device. Records, revisions and marks by `wl1:` key
export interface Replica {
	// null: removed here, not confirmed yet
	records: Map<string, StoredRecord | null>;
	revisions: Map<string, number>;
	marks: Map<string, Mark>;
	// By id, only vaults which the server has
	vaults: Map<string, VaultState>;
	orgs: OrgDto[];
	// By the id of the vault
	kept: Map<string, Kept>;
	sealed: SealedKeys[];
	// Nobody was told yet
	unmoved: Unmoved[];
}

// What to write, all of it or nothing; `undefined` removes
export interface ReplicaPatch {
	records?: Map<string, StoredRecord | null | undefined>;
	revisions?: Map<string, number | undefined>;
	marks?: Map<string, Mark | undefined>;
	vaults?: Map<string, VaultState | undefined>;
	orgs?: OrgDto[];
	kept?: Map<string, Kept | undefined>;
	sealed?: SealedKeys[];
	unmoved?: Unmoved[];
}

export interface ReplicaStore {
	read(): Promise<Replica>;
	// Under the lock of the host: `now` is what is stored at that moment
	apply(change: (now: Replica) => ReplicaPatch): Promise<void>;
}
