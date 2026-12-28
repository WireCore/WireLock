// The storage area `server`: an encrypted copy in `storage.local` with the
// queue of what the server does not have yet. The sync fills and empties both.
//
//   srv:wl1:…          a record; `null`: removed here, the server does not know yet
//   srv:rev:wl1:…      its revision on the server, written by the sync only
//   srv:mark:wl1:…     what of it the server does not have yet: the queue
//   srv:vaults         what of each vault was synced last, by id
//   srv:orgs           the organisations of the account with their pins and teams
//   srv:orgKeys        by organisation: the pins of this device (`sharedKeys.ts`)
//   srv:keyed          ids of the teams which this device has seen with a key
//   srv:vaultKeys      by organisation: the vault keys it has accepted (`anchors.ts`)
//   srv:access:<org>   the secret of the access of a provisioner (`provisioner.ts`)
//   srv:ticked         after an exit: the entries which are done (`useExposed.ts`)
//   srv:orgReport      what the last pass over the keys has found (`orgKeys.ts`)
//   srv:kept           by id of a shared vault: old grants, and access that was lost
//   srv:sealed         account records of before a recovery
//   srv:next           what this device has made to ask for a recovery (`recovery.ts`)
//   srv:offered        a later account record of the server, which nothing has opened here
//   srv:old            user keys of before a recovery, sealed to the one of today
//   srv:mine           the public keys of the accounts which were in use here before a
//                      recovery, or which the user has recognised, by `keyId`
//   srv:trusted        the public key of an account after a recovery which this device has
//                      made, or whose fingerprint the user has compared
//   srv:unmoved        moves that left the entry where it was, until a sync tells
//   srv:stamp          another value after each write of what is above
//   srv:before:<id>    the account record before the last change from outside
//   srv:conflict:<id>  only the user can merge this entry or vault
//   srv:status         how the last sync ended (`syncRunner.ts`)
//   srv:session        the login (`server.ts`); stays when the copy goes
//   srv:move           a move which is not finished (`serverMove.ts`); stays too
//   srv:moved          what it has taken from the other place
import {
	MAX_CONTENT,
	besideKnown,
	isHidden,
	isStorable,
	type Kept,
	type KeysDto,
	type Mark,
	type OrgDto,
	type Replica,
	type ReplicaPatch,
	type ReplicaStore,
	type SealedKeys,
	type StoredRecord,
	type Unmoved,
	type VaultState,
} from '@wirelock/client';
import { randomId, type AccountRecord } from '@wirelock/core';
import { storage } from 'wxt/utils/storage';
import type { OpenVaults } from './open';
import { StorageError, isShared, type AnyVault } from './records';
import { report } from './report';
import { may, rightsOf } from './rights';
import {
	withAnchorsLock,
	withItemsLock,
	withVaultLock,
	type StorageArea,
} from './vault';

const COPY = 'srv:';
const RECORD = 'srv:wl1:';
const VAULT = 'srv:wl1:vault:';
const VAULT_KEY = VAULT.slice(COPY.length);
const ACCOUNT = 'wl1:account:';
const REVISION = 'srv:rev:';
const VAULTS = 'srv:vaults';
const ORGS = 'srv:orgs';
const KEYED = 'srv:keyed';
const KEPT = 'srv:kept';
const SEALED = 'srv:sealed';
const UNMOVED = 'srv:unmoved';
const STAMP = 'srv:stamp';
const NEXT = 'srv:next';
const OFFERED = 'srv:offered';
const OLD = 'srv:old';
const MINE = 'srv:mine';
const TRUSTED = 'srv:trusted';
const LOGIN = 'srv:session';
const STATUS = 'srv:status';
export const MOVE = 'srv:move';
const CONFLICT = 'srv:conflict:';
const MARK = 'srv:mark:';
// Stored before anything is sent. The user key in `record` is sealed by the new master
// password and the new recovery key only. `requests`: the open ones, as the server has named
// them; `at`: when this device has asked.
export interface NextAccess {
	accountId: string;
	record: AccountRecord;
	requests: { id: string; org: string; at: number }[];
}
export const nextItem = storage.defineItem<NextAccess>(`local:${NEXT}`);
// Of the last sync which has found it: `takeKeys`
export const offeredItem = storage.defineItem<KeysDto>(`local:${OFFERED}`);
// `oldKeys.ts`
export const oldKeysItem = storage.defineItem<
	{ keyId: number; publicKey: string; sealed: string }[]
>(`local:${OLD}`);
// `seen`: the account was never in use here. The user has recognised it by these vaults, and
// nothing else which hangs on it counts: `hangingOn`.
export const mineItem = storage.defineItem<
	{ keyId: number; publicKey: string; seen?: string[] }[]
>(`local:${MINE}`, { fallback: [] });
export const trustedItem = storage.defineItem<string>(`local:${TRUSTED}`);

export const markKey = (key: string) => MARK + key;
export const revisionKey = (key: string) => REVISION + key;
export const beforeKey = (accountId: string) => `srv:before:${accountId}`;
export const conflictKey = (key: string) =>
	CONFLICT + key.slice(key.lastIndexOf(':') + 1);

// Nobody makes a key by itself for a team which had one, whatever the server says now. So
// these stay, also when the team is missing in a list, until `removeCopy`.
export async function readKeyed(): Promise<string[]> {
	const stored: unknown = Reflect.get(await local().get(KEYED), KEYED);
	return (stored ?? []) as string[];
}
const withKeyed = async (ids: string[]) => [
	...new Set([...(await readKeyed()), ...ids]),
];
export const noteKeyed = async (id: string) => ({
	[KEYED]: await withKeyed([id]),
});
export const keyedIn = (orgs: OrgDto[]): string[] =>
	orgs.flatMap(({ teams = [] }) =>
		teams.flatMap(({ id, key, own, org }) =>
			key || own || org ? [id] : []
		)
	);

// By `wl1:` key. `revision` and `base` are the record as it was synced last,
// however often it has changed since. `base` is `null` as long as the record
// is new, `revision` 0 until the server has confirmed one. `sent` belongs to
// the sync: what it has sent (`null`: a removal), until it knows the answer.
// `theirs` too: what the server has, until both are merged. A new record without
// either has never left this device.
export type Pending = Record<string, Mark>;

const local = () => browser.storage.local;

// Call inside the items lock, as every write of the queue. Records and marks go
// in one write, so none is ever without the other. `null` removes. Those of
// `back` are as they were synced last instead. `vaults`: with whose keys the entries
// were sealed.
async function change(
	data: Map<string, unknown>,
	back = new Set<string>(),
	vaults: OpenVaults = new Map()
): Promise<void> {
	// They have no place in the queue: `storeAccount`
	if ([...data.keys()].some((key) => key.startsWith(ACCOUNT)))
		throw new Error('Accounts change on the server first');
	const stored = new Map(
		Object.entries(
			await local().get<Record<string, unknown>>(
				[...data.keys()].flatMap((key) => [
					COPY + key,
					revisionKey(key),
					markKey(key),
				])
			)
		)
	);
	await checkShared(data, stored, vaults);
	const written = new Map<string, unknown>();
	const gone: string[] = [];
	for (const [key, value] of data) {
		const before = stored.get(COPY + key) ?? null;
		if (value === null && before === null) continue;
		const mark = stored.get(markKey(key)) as Mark | null | undefined;
		if (back.has(key)) {
			written.set(COPY + key, mark!.base);
			written.set(revisionKey(key), mark!.revision);
			written.set(markKey(key), null);
			gone.push(markKey(key));
			continue;
		}
		written.set(COPY + key, value);
		if (!mark) {
			const revision = (stored.get(revisionKey(key)) ?? 0) as number;
			written.set(markKey(key), { revision, base: before });
		} else if (
			value === null &&
			mark.base === null &&
			mark.sent === undefined &&
			mark.theirs === undefined
		) {
			// The server has never heard of it
			written.set(markKey(key), null);
			gone.push(COPY + key, markKey(key));
		}
	}
	if (written.size === 0) return;
	await local().set({
		...Object.fromEntries(written),
		[STAMP]: randomId(),
	});
	// Removed already: what stays behind is not shown
	if (gone.length > 0) await local().remove(gone).catch(report);
}

// Every change by the user of what is stored already comes through here. In a vault of an
// organisation it has to be allowed, and sealed with the key which this device has
// accepted, both as they are now. Only a move crosses its border: `writeMove`.
async function checkShared(
	data: Map<string, unknown>,
	stored: Map<string, unknown>,
	opened: OpenVaults
): Promise<void> {
	type Stored = StoredRecord | null | undefined;
	const changes = [...data].map(([key, value]) => ({
		key,
		value: value as Stored,
		before: stored.get(COPY + key) as Stored,
	}));
	const places = changes.flatMap(({ value, before }) =>
		[value?.v, before?.v].flatMap((v) =>
			v === undefined ? [] : [VAULT + v]
		)
	);
	const names = [...new Set(places)];
	const { now } = parse(
		await local().get([
			...[...names, ...changes.map(({ key }) => COPY + key)],
			...names.map((name) => markKey(name.slice(COPY.length))),
			...[VAULTS, KEPT],
		])
	);
	const vaultOf = (v = '') =>
		(now.records.get(VAULT_KEY + v) ?? undefined) as AnyVault | undefined;
	for (const { key, value, before } of changes) {
		if (key.startsWith(VAULT_KEY)) {
			if (![value, before].some(isShared)) {
				if (value && before?.sealed !== undefined)
					throw new StorageError('sealed');
				continue;
			}
			const id = key.slice(VAULT_KEY.length);
			const isThere = now.vaults.has(id);
			// One which the server has no more may go
			if (!value && !isThere) continue;
			// It is made and shared on the server, and never turns into a private one
			if (!isThere || !isShared(before) || (value && !isShared(value)))
				throw new StorageError('shared');
			if (!may(rightsOf(before as AnyVault, isThere), 'manage'))
				throw new StorageError('right');
			if (value && !isRenamed(before!, value, opened.get(id)?.wrap))
				throw new StorageError('changed');
			continue;
		}
		const isWaiting = [value, before].some(
			(record) =>
				vaultOf(record?.v)?.sealed !== undefined &&
				// With its vault, which the server allows
				data.get(VAULT_KEY + record!.v) !== null
		);
		if (isWaiting) throw new StorageError('sealed');
		const isOrg = (record: Stored) =>
			isShared(record) || isShared(vaultOf(record?.v));
		if (!isOrg(value) && !isOrg(before)) continue;
		if (value && before && value.v !== before.v)
			throw new Error('A move is a copy');
		const v = (value ?? before)!.v!;
		const vault = vaultOf(v);
		if (!vault) throw new StorageError('noVault');
		const rights = rightsOf(vault, now.vaults.has(v));
		// With its vault, which nobody has any more
		if (!value && rights.gone && data.get(VAULT_KEY + v) === null) continue;
		if (!may(rights, value ? 'write' : 'manage'))
			throw new StorageError('right');
		// Only its time is another one: it opens as before
		const isAsBefore =
			!!before &&
			value?.k === before.k &&
			value?.d === before.d &&
			value?.kv === before.kv;
		if (
			value &&
			!isAsBefore &&
			!isStorable(now, value, opened.get(v)?.wrap)
		)
			throw new StorageError('changed');
	}
}

// Whether only the name is another one, sealed with the key which the vault has now
function isRenamed(
	before: StoredRecord,
	after: StoredRecord,
	wrap: string | undefined
): boolean {
	const next = { ...before, name: after.name };
	delete next.nameVersion;
	return (
		wrap === before.key && JSON.stringify(after) === JSON.stringify(next)
	);
}

// The ids of the vaults which the server has
export async function syncedVaults(): Promise<Set<string>> {
	const stored = await local().get<Record<string, object>>(VAULTS);
	// eslint-disable-next-line security/detect-object-injection -- a constant key
	return new Set(Object.keys(stored[VAULTS] ?? {}));
}

// Of organisations: those whose grant or lost access is remembered
export async function keptVaults(): Promise<string[]> {
	const stored = await local().get<Record<string, object>>(KEPT);
	// eslint-disable-next-line security/detect-object-injection -- a constant key
	return Object.keys(stored[KEPT] ?? {});
}

export const serverArea: StorageArea = {
	async get(keys) {
		const stored = await local().get<Record<string, unknown>>(
			keys && [keys].flat().map((key) => COPY + key)
		);
		return Object.fromEntries(
			Object.entries(stored)
				.filter(
					([key, value]) => key.startsWith(RECORD) && value != null
				)
				.map(([key, value]) => [key.slice(COPY.length), value])
		);
	},
	set: (data) => change(new Map(Object.entries(data))),
	remove: (keys) => change(new Map(keys.map((key) => [key, null]))),
};

// As `serverArea.set`, with entries of vaults of organisations
export const writeCopy = (
	data: Record<string, unknown>,
	vaults: OpenVaults
): Promise<void> => change(new Map(Object.entries(data)), undefined, vaults);

// With a vault which the server has no more. `back`: from `checkRemovable`. Call
// inside the items lock.
export const removeRecords = (
	keys: string[],
	back: Set<string>
): Promise<void> => change(new Map(keys.map((key) => [key, null])), back);

// Of a change of `storage.local`: the records which look different by it
export const changedRecords = (
	changes: Record<string, { oldValue?: unknown; newValue?: unknown }>
): string[] =>
	Object.entries(changes)
		.filter(
			([key, { oldValue, newValue }]) =>
				key.startsWith(RECORD) && (oldValue ?? newValue) != null
		)
		.map(([key]) => key.slice(COPY.length));

export const isTooLarge = (record: unknown): boolean =>
	String((record as StoredRecord | null)?.d ?? '').length > MAX_CONTENT;

function parse(stored: Record<string, unknown>) {
	const marks = new Map(Object.entries(marksIn(stored)));
	const now: Replica = {
		records: new Map(),
		revisions: new Map(),
		marks,
		vaults: new Map(
			// eslint-disable-next-line security/detect-object-injection -- a constant key
			Object.entries((stored[VAULTS] ?? {}) as Record<string, VaultState>)
		),
		// eslint-disable-next-line security/detect-object-injection -- a constant key
		orgs: (stored[ORGS] ?? []) as OrgDto[],
		kept: new Map(
			// eslint-disable-next-line security/detect-object-injection -- a constant key
			Object.entries((stored[KEPT] ?? {}) as Record<string, Kept>)
		),
		// eslint-disable-next-line security/detect-object-injection -- a constant key
		sealed: (stored[SEALED] ?? []) as SealedKeys[],
		// eslint-disable-next-line security/detect-object-injection -- a constant key
		unmoved: (stored[UNMOVED] ?? []) as Unmoved[],
	};
	// Left behind by a removal or a merge which was interrupted
	const leftover: string[] = [];
	const merging = new Set(
		[...marks]
			.filter(([, { theirs }]) => theirs)
			.map(([k]) => conflictKey(k))
	);
	for (const [name, value] of Object.entries(stored)) {
		if (name.startsWith(RECORD)) {
			const key = name.slice(COPY.length);
			if (value === null && !marks.has(key)) leftover.push(name);
			else now.records.set(key, value as StoredRecord | null);
		} else if (name.startsWith(REVISION)) {
			const key = name.slice(REVISION.length);
			if (value === null) leftover.push(name);
			else now.revisions.set(key, value as number);
		} else if (
			(name.startsWith(MARK) && value === null) ||
			(name.startsWith(CONFLICT) && !merging.has(name))
		)
			leftover.push(name);
	}
	return { now, leftover };
}

function update<T>(
	map: Map<string, T>,
	changes: Map<string, T | undefined> = new Map()
) {
	for (const [key, value] of changes)
		if (value === undefined) map.delete(key);
		else map.set(key, value);
}

// The copy as the sync needs it. Reads it as a whole once, and again only after
// somebody else has written, which the stamp tells: one of these per sync.
// `update`: as `apply`, for a change which reads more under the locks. `extra`
// goes in the same write.
export function createReplicaStore(): ReplicaStore & {
	update(
		change: (
			now: Replica
		) => Promise<{ patch: ReplicaPatch; extra?: Record<string, unknown> }>
	): Promise<void>;
} {
	let stamp: unknown;
	let copy: ReturnType<typeof parse> | undefined;

	async function current() {
		if (copy && stamp !== undefined) {
			const stored = await local().get<Record<string, unknown>>(STAMP);
			// eslint-disable-next-line security/detect-object-injection -- a constant key
			if (stored[STAMP] === stamp) return copy;
		}
		const all = await local().get<Record<string, unknown>>(null);
		// eslint-disable-next-line security/detect-object-injection -- a constant key
		stamp = all[STAMP];
		return (copy = parse(all));
	}

	async function write(
		{ now, leftover }: ReturnType<typeof parse>,
		patch: ReplicaPatch,
		extra: Record<string, unknown> = {}
	) {
		const { records, revisions, marks, vaults, kept } = patch;
		const { orgs = now.orgs, sealed = now.sealed } = patch;
		const { unmoved = now.unmoved } = patch;
		const set = new Map<string, unknown>(Object.entries(extra));
		const gone = [...leftover];
		for (const [key, value] of records ?? []) {
			if (value !== undefined) {
				set.set(COPY + key, value);
				if (value && key.startsWith(ACCOUNT)) {
					const before = now.records.get(key);
					const id = key.slice(ACCOUNT.length);
					// Until a secret has opened the new one: `dropBefore`
					if (
						before &&
						JSON.stringify(before) !== JSON.stringify(value) &&
						!(await readBefore(id))
					)
						set.set(beforeKey(id), before);
				}
			} else if (now.records.has(key)) {
				set.set(COPY + key, null);
				gone.push(COPY + key);
			}
		}
		for (const [key, value] of revisions ?? []) {
			if (value === undefined && !now.revisions.has(key)) continue;
			set.set(revisionKey(key), value ?? null);
			if (value === undefined) gone.push(revisionKey(key));
		}
		for (const [key, mark] of marks ?? []) {
			if (!mark?.theirs && now.marks.get(key)?.theirs)
				gone.push(conflictKey(key));
			if (!mark && !now.marks.has(key)) continue;
			set.set(markKey(key), mark ?? null);
			if (!mark) gone.push(markKey(key));
		}
		const nextMarks = new Map(now.marks);
		update(nextMarks, marks);
		const nextVaults = new Map(now.vaults);
		update(nextVaults, vaults);
		if (vaults?.size) set.set(VAULTS, Object.fromEntries(nextVaults));
		const nextKept = new Map(now.kept);
		update(nextKept, kept);
		if (kept?.size) set.set(KEPT, Object.fromEntries(nextKept));
		if (patch.orgs) {
			set.set(ORGS, orgs);
			set.set(KEYED, await withKeyed(keyedIn([...now.orgs, ...orgs])));
		}
		if (patch.sealed) set.set(SEALED, sealed);
		if (patch.unmoved) set.set(UNMOVED, unmoved);
		if (set.size > 0) {
			const next = randomId();
			await local().set({ ...Object.fromEntries(set), [STAMP]: next });
			stamp = next;
			update(now.records, records);
			update(now.revisions, revisions);
			copy = {
				now: {
					...now,
					...{ marks: nextMarks, vaults: nextVaults },
					...{ orgs, kept: nextKept, sealed, unmoved },
				},
				leftover: [],
			};
		}
		// Removed already: what stays behind counts as nothing
		if (gone.length > 0) await local().remove(gone).catch(report);
	}

	const writeWith: ReturnType<typeof createReplicaStore>['update'] = (
		change
	) =>
		withVaultLock(() =>
			withItemsLock(async () => {
				const before = await current();
				const { patch, extra } = await change(before.now);
				await write(before, patch, extra);
			})
		);
	return {
		read: async () => (await current()).now,
		apply: (change) => writeWith(async (now) => ({ patch: change(now) })),
		update: writeWith,
	};
}

// Of `stored`, whatever else is in it
const marksIn = (stored: Record<string, unknown>): Pending =>
	Object.fromEntries(
		Object.entries(stored)
			.filter(([key, value]) => key.startsWith(MARK) && value != null)
			.map(([key, value]) => [key.slice(MARK.length), value as Mark])
	);

// The whole queue, or what is in it of `keys`
export const readPending = async (keys?: string[]): Promise<Pending> =>
	marksIn(await local().get(keys?.map(markKey) ?? null));

// By `wl1:` key: the changes in vaults to which this account has lost the access. They
// wait for its return, and nothing shows them: `isHidden`.
export async function hiddenChanges(queue?: Pending): Promise<string[]> {
	const pending = Object.entries(queue ?? (await readPending())).filter(
		([key]) => !key.startsWith(VAULT_KEY)
	);
	if (pending.length === 0) return [];
	const { now } = parse(
		await local().get(pending.map(([key]) => COPY + key))
	);
	const places = pending.map(([key, { base, sent, theirs }]) => {
		const versions = [now.records.get(key), base, sent, theirs?.record];
		return { key, v: versions.find((version) => version)?.v ?? '' };
	});
	const vaults = [...new Set(places.map(({ v }) => VAULT_KEY + v))];
	const { now: there } = parse(
		await local().get([
			...vaults.flatMap((key) => [COPY + key, markKey(key)]),
			...[VAULTS, KEPT],
		])
	);
	return places.filter(({ v }) => isHidden(there, v)).map(({ key }) => key);
}

// By `wl1:` key: what waits here in some vaults, or in those of an organisation
export async function unsentIn(
	place: { vaults: string[] } | { org: string }
): Promise<string[]> {
	const { records, marks } = await createReplicaStore().read();
	const isInside = (record?: StoredRecord | null) =>
		!!record &&
		('vaults' in place
			? place.vaults.includes(record.v ?? '')
			: (record.org ?? records.get(VAULT_KEY + record.v)?.org) ===
				place.org);
	return [...marks].flatMap(([key, { base, sent, theirs }]) =>
		('vaults' in place &&
			place.vaults.some((id) => key === VAULT_KEY + id)) ||
		[records.get(key), base, sent, theirs?.record].some(isInside)
			? [key]
			: []
	);
}

// Gives up changes which cannot be sent: hidden ones with their record, as nobody can
// open them here, others for what the server has. If a request without an answer did
// arrive, the next pull brings that.
export const discardChanges = (keys: string[]): Promise<void> =>
	createReplicaStore().apply((now) => {
		const given = keys.flatMap((key) => {
			const mark = now.marks.get(key);
			const v = (now.records.get(key) ?? mark?.base)?.v ?? '';
			const vault = now.records.get(VAULT_KEY + v) as
				AnyVault | undefined;
			const isOpen =
				mark?.theirs ||
				(mark?.sent !== undefined &&
					may(rightsOf(vault, now.vaults.has(v))));
			// The answer to it, or the choice of the user, is still to come
			if (!mark || (!isHidden(now, v) && isOpen)) return [];
			const base = isHidden(now, v) ? null : mark.base;
			return [{ key, base, revision: base ? mark.revision : undefined }];
		});
		return {
			records: new Map(given.map((i) => [i.key, i.base ?? undefined])),
			revisions: new Map(given.map((i) => [i.key, i.revision])),
			marks: new Map(given.map((i) => [i.key, undefined])),
		};
	});

// Of a change of `storage.local`: the marks as they are now, `null` without one
export const changedMarks = (
	changes: Record<string, { newValue?: unknown }>
): [key: string, mark: Mark | null][] =>
	Object.entries(changes)
		.filter(([key]) => key.startsWith(MARK))
		.map(([key, { newValue }]) => [
			key.slice(MARK.length),
			(newValue ?? null) as Mark | null,
		]);

// The vaults which a merge that is still open may choose, or needs the key of
export const mergingVaults = (pending: Pending): Set<string> =>
	new Set(
		Object.entries(pending).flatMap(([key, { theirs }]) =>
			theirs
				? [
						theirs.record?.v,
						theirs.server?.record?.v,
						key.startsWith('wl1:vault:')
							? key.slice('wl1:vault:'.length)
							: undefined,
					].filter((id) => id !== undefined)
				: []
		)
	);

// The record of the account before another device, or the server, changed it
export async function readBefore(
	accountId: string
): Promise<AccountRecord | undefined> {
	const key = beforeKey(accountId);
	return Reflect.get(await local().get(key), key) as
		AccountRecord | undefined;
}

export const dropBefore = (accountId: string): Promise<void> =>
	local().remove(beforeKey(accountId));

export async function accountRevision(accountId: string): Promise<number> {
	const key = revisionKey(ACCOUNT + accountId);
	return (Reflect.get(await local().get(key), key) ?? 0) as number;
}

// Call inside the items lock, once the server has taken the change
export async function storeAccount(
	accountId: string,
	now: AccountRecord,
	change: Partial<AccountRecord>,
	revision: number
): Promise<void> {
	const key = ACCOUNT + accountId;
	const before = await readBefore(accountId);
	await local().set({
		[COPY + key]: { ...now, ...change },
		[revisionKey(key)]: revision,
		[STAMP]: randomId(),
		// A secret which was replaced must not go on opening that one
		...(before && { [beforeKey(accountId)]: { ...before, ...change } }),
	});
	// The other part came from the server, and may never have opened
	if (change.password && change.recovery)
		await dropBefore(accountId).catch(report);
}

// Takes `record`, with another user key, for the one here, once a secret has opened it, and
// if this device has made it or the user has compared its fingerprint. In one
// write with that, private vaults count as sealed to the key before, whose record stays:
// no sync may take them for another account's, and what waits in them stays as it is. Call
// inside the vault and the items lock.
export async function takeKeys(
	accountId: string,
	record: AccountRecord,
	{ revision, sealed = [] }: KeysDto
): Promise<void> {
	const { now } = parse(await local().get(null));
	const key = ACCOUNT + accountId;
	const mine = now.records.get(key) as unknown as AccountRecord;
	const { keyId } = mine;
	const before = await readBefore(accountId);
	const own = true as const;
	const old: SealedKeys[] = [{ keyId, record: mine, own }];
	// It may be the only one of the two which opens
	if (before) old.push({ keyId, record: before, own });
	const seal = <T extends StoredRecord | null | undefined>(vault: T): T =>
		vault && vault.org === undefined && vault.sealed === undefined
			? { ...vault, sealed: keyId }
			: vault;
	const mineBefore = await mineItem.getValue();
	const written: Record<string, unknown> = {
		[COPY + key]: record,
		[MINE]: [...mineBefore, { keyId, publicKey: mine.publicKey }],
		[revisionKey(key)]: revision,
		[SEALED]: besideKnown(
			[...old, ...now.sealed],
			sealed.map(({ keyId, record }) => ({ keyId, record }))
		),
		[TRUSTED]: record.publicKey,
		...{ [NEXT]: null, [OFFERED]: null, [OLD]: null },
		[beforeKey(accountId)]: null,
		[STAMP]: randomId(),
	};
	for (const [name, vault] of now.records)
		if (name.startsWith(VAULT_KEY))
			Reflect.set(written, COPY + name, seal(vault));
	for (const [name, mark] of now.marks) {
		if (!name.startsWith(VAULT_KEY)) continue;
		const { base, sent, theirs } = mark;
		Reflect.set(written, markKey(name), {
			...{ ...mark, base: seal(base) },
			...(sent !== undefined && { sent: seal(sent) }),
			...(theirs && {
				theirs: {
					...{ ...theirs, record: seal(theirs.record) },
					...(theirs.server && {
						server: {
							...theirs.server,
							record: seal(theirs.server.record),
						},
					}),
				},
			}),
		});
	}
	await local().set(written);
	await local()
		.remove([NEXT, OFFERED, OLD, beforeKey(accountId)])
		.catch(report);
}

// Whose copy it is
export const copyAccountId = async (): Promise<string | undefined> =>
	Object.keys(await serverArea.get(null))
		.find((key) => key.startsWith(ACCOUNT))
		?.slice(ACCOUNT.length);

// Call inside the items lock. Everything but the login, the status and a move
// which is not finished, with what was not sent. `kept`: more which stays.
export async function removeCopy(kept: string[] = []): Promise<void> {
	await withAnchorsLock(async () => {
		const all = await local().get(null);
		await local().remove(
			Object.keys(all).filter(
				(k) =>
					k.startsWith(COPY) &&
					![LOGIN, STATUS, MOVE, ...kept].includes(k)
			)
		);
	});
}
