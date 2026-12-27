// The storage area `server`: an encrypted copy in `storage.local` with the
// queue of what the server does not have yet. The sync fills and empties both.
//
//   srv:wl1:…          a record; `null`: removed here, the server does not know yet
//   srv:rev:wl1:…      its revision on the server, written by the sync only
//   srv:mark:wl1:…     what of it the server does not have yet: the queue
//   srv:vaults         what of each vault was synced last, by id
//   srv:orgs           the organisations of the account with their pins and teams
//   srv:orgKeys        by organisation: the pins of this device (`sharedKeys.ts`)
//   srv:vaultKeys      by organisation: the vault keys it has accepted (`anchors.ts`)
//   srv:orgReport      what the last pass over the keys has found (`orgKeys.ts`)
//   srv:kept           by id of a shared vault: old grants, and access that was lost
//   srv:sealed         account records of before a recovery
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
	type Kept,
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
import { StorageError, isShared } from './records';
import { report } from './report';
import {
	withAnchorsLock,
	withItemsLock,
	withVaultLock,
	type StorageArea,
} from './vault';

const COPY = 'srv:';
const RECORD = 'srv:wl1:';
const VAULT = 'srv:wl1:vault:';
const ACCOUNT = 'wl1:account:';
const REVISION = 'srv:rev:';
const VAULTS = 'srv:vaults';
const ORGS = 'srv:orgs';
const KEPT = 'srv:kept';
const SEALED = 'srv:sealed';
const UNMOVED = 'srv:unmoved';
const STAMP = 'srv:stamp';
const LOGIN = 'srv:session';
const STATUS = 'srv:status';
export const MOVE = 'srv:move';
const CONFLICT = 'srv:conflict:';
const MARK = 'srv:mark:';
export const markKey = (key: string) => MARK + key;
export const revisionKey = (key: string) => REVISION + key;
export const beforeKey = (accountId: string) => `srv:before:${accountId}`;
export const conflictKey = (key: string) =>
	CONFLICT + key.slice(key.lastIndexOf(':') + 1);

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
// `back` are as they were synced last instead.
async function change(
	data: Map<string, unknown>,
	back = new Set<string>()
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
	await refuseShared(data, stored);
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

// Every change by the user comes through here: none touches a vault of an
// organisation, or puts something into one.
// shortcut: these vaults are only for reading, until the forms know their rights and
// seal with the version of their key
async function refuseShared(
	data: Map<string, unknown>,
	stored: Map<string, unknown>
): Promise<void> {
	const records = [...data].flatMap(([key, value]) => [
		value,
		stored.get(COPY + key),
	]);
	const places = records.flatMap((record) => {
		const { v } = (record ?? {}) as StoredRecord;
		return v === undefined ? [] : [VAULT + v];
	});
	const vaults = await local().get<Record<string, unknown>>([
		...new Set(places),
	]);
	if ([...records, ...Object.values(vaults)].some(isShared))
		throw new StorageError('shared');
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
		if (patch.orgs) set.set(ORGS, orgs);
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
