import type { AccountRecord } from '@wirelock/core';
import type { Api } from './api.ts';
import { isId } from './check.ts';
import { ACCOUNT, Draft, ITEM, VAULT } from './draft.ts';
import { ApiError, INVALID } from './http.ts';
import { isTrashed, same, settle, type Local } from './settle.ts';
import type {
	ItemDto,
	KeysDto,
	Replica,
	StoredRecord,
	SyncRequest,
	VaultDto,
	VaultState,
} from './types.ts';

// An epoch no vault has: for those whose creation is not confirmed
const NO_EPOCH = 'A'.repeat(22);

// `missing`: the server has none. `older`: from a restored backup. `other`:
// this login belongs to another account; nothing is synced then. `waiting`: the
// server has newer ones, but those of the device wait in the queue.
export type KeysProblem = 'missing' | 'older' | 'other' | 'waiting';

export const accountOf = ({ records }: Replica): string | undefined =>
	[...records]
		.find(([key, record]) => key.startsWith(ACCOUNT) && record)?.[0]
		.slice(ACCOUNT.length);

// Each has at least one entry, usually 1,000 or 4 MB: more than any account has
const MAX_PAGES = 1_000;

// Everything that is newer on the server
export interface Pass {
	reset: boolean;
	keys: KeysDto | null | undefined;
	vaults: Map<string, VaultDto>;
	items: Map<string, ItemDto>;
	deleted: Set<string>;
	unknown: Set<string>;
	// Vaults which came in full, also if they are gone by now
	full: Set<string>;
}

// shortcut: a pass is in memory until it is complete and starts again if it is
// interrupted; store pages as they come once accounts are too large for that
export async function fetchPass(api: Api, now: Replica): Promise<Pass> {
	const accountId = accountOf(now);
	const names = [...now.records.keys()]
		.filter((key) => key.startsWith(VAULT))
		.map((key) => key.slice(VAULT.length));
	const named = [...new Set([...names, ...now.vaults.keys()])].filter(isId);
	const start = (): [Pass, Map<string, VaultState>] => [
		{
			reset: false,
			keys: undefined,
			vaults: new Map(),
			items: new Map(),
			deleted: new Set(),
			unknown: new Set(),
			full: new Set(),
		},
		new Map(
			named.map((id) => [
				id,
				now.vaults.get(id) ?? { seq: 0, epoch: NO_EPOCH },
			])
		),
	];
	let [pass, reached] = start();
	for (let page = 1; ; page++) {
		if (page > MAX_PAGES) throw new ApiError(INVALID, 200);
		const request: SyncRequest = {
			accountId,
			keys: now.revisions.get(ACCOUNT + accountId) ?? 0,
			vaults: Object.fromEntries(reached),
		};
		const answer = await api.sync(request);
		pass.keys = answer.keys;
		if (answer.reset) return { ...pass, reset: true };
		if (answer.keys === null) return pass;
		// The history has changed since the first page
		if (answer.vaults.some(({ id, full }) => full && pass.vaults.has(id))) {
			[pass, reached] = start();
			continue;
		}
		for (const vault of answer.vaults) {
			const { id, seq, epoch, items, full } = vault;
			if (full) pass.full.add(id);
			pass.vaults.set(id, vault);
			reached.set(id, { seq, epoch });
			// A later page is newer
			for (const item of items) pass.items.set(item.id, item);
		}
		if (!answer.more) {
			pass.deleted = new Set(answer.deletedVaults);
			pass.unknown = new Set(answer.unknownVaults);
			// Deleted since an earlier page
			for (const id of [...pass.deleted, ...pass.unknown]) {
				pass.vaults.delete(id);
				for (const { v, id: item } of pass.items.values())
					if (v === id) pass.items.delete(item);
			}
			return pass;
		}
	}
}

// Whether the keys of the server are for this device
export function checkKeys(
	now: Replica,
	keys: Pass['keys']
): KeysProblem | undefined {
	const id = accountOf(now);
	if (keys === null) return 'missing';
	if (!keys) {
		// Nobody can have the current ones without an account
		if (id === undefined) throw new ApiError(INVALID, 200);
		return undefined;
	}
	if (id === undefined) return undefined;
	const key = ACCOUNT + id;
	const mine = now.records.get(key) as unknown as AccountRecord;
	if (keys.accountId !== id || keys.record.publicKey !== mine.publicKey)
		return 'other';
	const known = now.revisions.get(key) ?? 0;
	if (keys.revision < known) return 'older';
	return now.marks.has(key) && keys.revision > known ? 'waiting' : undefined;
}

export const itemRecord = ({ v, k, d, t }: ItemDto): StoredRecord | null =>
	k === null || d === null ? null : { v, k, d, ...(t !== null && { t }) };

// The vault in which the server has the entry, as far as the device knows
function homeOf({ record, mark }: Local): string | undefined {
	if (!mark) return record?.v;
	const { base, sent, theirs } = mark;
	if (theirs?.server) return theirs.server.record?.v;
	return (theirs?.record ?? base ?? sent)?.v;
}

// The record of a vault with its key, also if it was removed here
const keyOf = ({ record, mark }: Local): StoredRecord | null =>
	record ?? mark?.theirs?.record ?? mark?.base ?? null;

export interface Pulled {
	draft: Draft;
	// Records which look different now
	pulled: number;
	// Deleted here, but with something from another device in them: they are
	// back, and only the user can decide
	toConfirm: string[];
	// Deleted on another device, but with unsent entries here
	lostVaults: string[];
}

// `missing`: entries the server said it does not have
export function applyPass(
	now: Replica,
	pass: Pass,
	missing: Set<string>
): Pulled {
	const back = new Set<string>();
	for (;;) {
		const draft = new Draft(now);
		for (const id of back) bringBack(draft, id);
		const { inUse, ...result } = applyTo(draft, pass, missing);
		const contested = [...now.records].filter(([key, before]) => {
			if (!key.startsWith(VAULT) || before !== null) return false;
			const id = key.slice(VAULT.length);
			if (back.has(id) || pass.deleted.has(id)) return false;
			const { record, mark } = draft.local(key);
			return record !== null || (!!mark?.base && inUse.has(id));
		});
		if (contested.length === 0)
			return { draft, toConfirm: [...back], ...result };
		// As if the vault had not been deleted: what is in it is merged then
		for (const [key] of contested) back.add(key.slice(VAULT.length));
	}
}

// With its entries, as they were known to the server or sent last
function bringBack(draft: Draft, vault: string): void {
	for (const [key, mark] of draft.now.marks) {
		const { base, sent, theirs, revision } = mark;
		const last = sent ?? base;
		const isInside = key === VAULT + vault || last?.v === vault;
		if (!isInside || !last || draft.local(key).record !== null) continue;
		// A single one which was removed for good stays that
		if (key.startsWith(ITEM) && sent === null) continue;
		const isOpen = !!sent || !!theirs;
		draft.set(key, { record: last, ...(isOpen && { mark }), revision });
	}
}

function applyTo(draft: Draft, pass: Pass, missing: Set<string>) {
	const { now } = draft;
	let pulled = 0;
	const put = (key: string, before: Local, next: Local) => {
		if (!same(next.record, before.record)) pulled++;
		draft.set(key, next);
	};
	const { keys, vaults, items, deleted, unknown, full } = pass;
	const account = accountOf(now) ?? keys!.accountId;

	const problem = checkKeys(now, keys);
	const known = now.revisions.get(ACCOUNT + account) ?? 0;
	if (keys && !problem && keys.revision > known) {
		const { record, revision } = keys;
		const stored = { record: record as StoredRecord, revision };
		draft.set(ACCOUNT + account, stored);
		pulled++;
	}

	for (const { id, key, name, revision, seq, epoch } of vaults.values()) {
		const local = draft.local(VAULT + id);
		const theirs = { record: { account, key, name }, revision };
		put(VAULT + id, local, settle(local, theirs, !full.has(id)));
		draft.patch.vaults.set(id, { seq, epoch });
	}
	for (const id of unknown) {
		put(
			VAULT + id,
			draft.local(VAULT + id),
			settle(draft.local(VAULT + id), null, true)
		);
		draft.patch.vaults.set(id, undefined);
	}

	for (const [key, { theirs }] of now.marks) {
		const id = key.slice(VAULT.length);
		if (!key.startsWith(VAULT) || !theirs) continue;
		if (vaults.has(id) || unknown.has(id) || deleted.has(id)) continue;
		// The device may have changed it since
		const local = draft.local(key);
		put(key, local, settle(local, theirs, true));
	}
	for (const id of deleted) draft.patch.vaults.set(id, undefined);

	const isStale = (id: string) => unknown.has(id) || full.has(id);
	const past: Past = {
		deleted,
		unknown,
		isStale,
		isRenewed: (id) => now.vaults.has(id) && isStale(id),
		wasRestored: [...now.vaults.keys()].some(isStale),
		canOpen: (id) =>
			!deleted.has(id) || keyOf(draft.local(VAULT + id)) !== null,
	};
	const alive = draft.vaults;
	const itemKeys = new Set(
		[
			...now.records.keys(),
			...now.marks.keys(),
			...[...items.keys()].map((id) => ITEM + id),
		].filter((key) => key.startsWith(ITEM))
	);
	for (const key of itemKeys) {
		const local = draft.local(key);
		const id = key.slice(ITEM.length);
		let next = settleEntry(local, items.get(id), missing.has(key), past);
		// It cannot arrive in a vault which is gone, nor be sent again
		if (
			next.mark?.sent &&
			!next.mark.theirs &&
			!alive.has(next.mark.sent.v!)
		) {
			const { revision, base } = next.mark;
			next = { ...next, mark: { revision, base } };
		}
		if (next !== local) put(key, local, next);
	}
	// Vaults with something in them, or which a merge may choose
	const inUse = new Set<string | undefined>();
	const { marks } = draft;
	for (const [key, record] of draft.records) {
		if (!key.startsWith(ITEM) || !record) continue;
		inUse.add(record.v);
		const { theirs } = marks.get(key) ?? {};
		inUse.add(theirs?.record?.v);
		inUse.add(theirs?.server?.record?.v);
	}
	const lostVaults: string[] = [];
	for (const id of deleted) {
		const local = draft.local(VAULT + id);
		const { record, mark } = local;
		const isNew = mark?.base === null && mark.sent === undefined;
		if (inUse.has(id) || (isNew && record !== null)) {
			lostVaults.push(id);
			// Its key is still needed
			if (record === null && keyOf(local))
				draft.set(VAULT + id, { record: keyOf(local), revision: 0 });
			continue;
		}
		put(VAULT + id, local, { record: null, revision: 0 });
	}

	return { pulled, lostVaults, inUse };
}

// What a pass says about the vaults the device knew
interface Past {
	deleted: Set<string>;
	unknown: Set<string>;
	// What the device knew of it means nothing any more
	isStale: (vault: string) => boolean;
	// Stale, and not only new to the device
	isRenewed: (vault: string) => boolean;
	// Then who deleted a vault may never have seen what is in it here
	wasRestored: boolean;
	// Its key is here, or comes back below
	canOpen: (vault: string) => boolean;
}

// `item`: as the server has it, if the pass names it. `isMissing`: the server
// said that it does not have it
function settleEntry(
	local: Local,
	item: ItemDto | undefined,
	isMissing: boolean,
	{ deleted, unknown, isStale, isRenewed, wasRestored, canOpen }: Past
): Local {
	const { record, mark } = local;
	const { theirs } = mark ?? {};
	if (theirs?.server && !canOpen(theirs.record!.v!)) {
		const { revision, base } = mark!;
		const without = { ...local, mark: { revision, base } };
		const server = item && {
			record: itemRecord(item),
			revision: item.revision,
		};
		return settle(without, server ?? theirs.server, false);
	}
	const home = homeOf(local);
	const isDeleted = home !== undefined && deleted.has(home);
	const isLost = home !== undefined && isStale(home);
	if (item) {
		const { revision } = item;
		const isFromBefore = isLost || (wasRestored && isDeleted);
		const continuous = !isRenewed(item.v) && !isFromBefore;
		return settle(
			local,
			{ record: itemRecord(item), revision },
			continuous
		);
	}
	if (isDeleted) {
		if (wasRestored && !mark && record && !isTrashed(record))
			return settle(local, null, false);
		if (theirs?.server || (theirs && wasRestored && canOpen(home)))
			return settle(local, null, false);
		// Gone with its vault. What was under way cannot arrive any more.
		const open =
			mark?.base === null
				? { revision: mark.revision, base: null }
				: mark;
		const gone = { record: null, revision: 0 };
		return settle({ ...local, mark: open }, gone, true);
	}
	if (isLost) return settle(local, null, false);
	const vault = (mark?.sent ?? record)?.v;
	const isGone =
		vault !== undefined && (deleted.has(vault) || unknown.has(vault));
	if (isMissing && !isGone) return settle(local, null, false);
	// The device may have changed it since
	if (mark?.theirs) return settle(local, mark.theirs, true);
	if (!mark && record === null) return { record, revision: 0 };
	return local;
}
