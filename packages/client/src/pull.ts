import type { AccountRecord } from '@wirelock/core';
import type { Api } from './api.ts';
import { isId } from './check.ts';
import { ACCOUNT, Draft, ITEM, VAULT } from './draft.ts';
import { ApiError, INVALID } from './http.ts';
import { isTrashed, settle, type Local } from './settle.ts';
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

// Everything that is newer on the server
export interface Pass {
	reset: boolean;
	keys: KeysDto | null | undefined;
	vaults: Map<string, VaultDto>;
	items: Map<string, ItemDto>;
	deleted: Set<string>;
	unknown: Set<string>;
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
		},
		new Map(
			named.map((id) => [
				id,
				now.vaults.get(id) ?? { seq: 0, epoch: NO_EPOCH },
			])
		),
	];
	let [pass, reached] = start();
	let restarted = false;
	for (;;) {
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
			if (restarted) throw new ApiError(INVALID, 200);
			restarted = true;
			[pass, reached] = start();
			continue;
		}
		const further = answer.vaults.some(
			({ id, seq, full }) => full || seq > reached.get(id)!.seq
		);
		if (answer.more && !further) throw new ApiError(INVALID, 200);
		for (const vault of answer.vaults) {
			const { id, seq, epoch, items } = vault;
			const full = vault.full || (pass.vaults.get(id)?.full ?? false);
			pass.vaults.set(id, { ...vault, full });
			reached.set(id, { seq, epoch });
			// A later page is newer
			for (const item of items) pass.items.set(item.id, item);
		}
		if (!answer.more) {
			pass.deleted = new Set(answer.deletedVaults);
			pass.unknown = new Set(answer.unknownVaults);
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
const homeOf = ({ record, mark }: Local): string | undefined =>
	mark
		? (mark.theirs?.record ?? mark.base ?? mark.sent)?.v
		: (record?.v ?? undefined);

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
		if (next.record !== before.record) pulled++;
		draft.set(key, next);
	};
	const { keys, vaults, items, deleted, unknown } = pass;
	const account = accountOf(now) ?? keys!.accountId;

	const problem = checkKeys(now, keys);
	const known = now.revisions.get(ACCOUNT + account) ?? 0;
	if (keys && !problem && keys.revision > known) {
		const { record, revision } = keys;
		const stored = { record: record as StoredRecord, revision };
		put(ACCOUNT + account, draft.local(ACCOUNT + account), stored);
	}

	for (const {
		id,
		key,
		name,
		revision,
		seq,
		epoch,
		full,
	} of vaults.values()) {
		const local = draft.local(VAULT + id);
		const theirs = { record: { account, key, name }, revision };
		put(VAULT + id, local, settle(local, theirs, !full));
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

	// What the device knew of a vault means nothing any more
	const isStale = (id: string) =>
		unknown.has(id) || (vaults.get(id)?.full ?? false);
	const isRenewed = (id: string) => now.vaults.has(id) && isStale(id);
	// Then who deleted a vault may never have seen what is in it here
	const wasRestored = [...now.vaults.keys()].some(isStale);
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
		const { record, mark } = local;
		const home = homeOf(local);
		const item = items.get(key.slice(ITEM.length));
		let next = local;
		if (item) {
			const theirs = {
				record: itemRecord(item),
				revision: item.revision,
			};
			const isFromBefore =
				home !== undefined &&
				(isStale(home) || (wasRestored && deleted.has(home)));
			const continuous = !isRenewed(item.v) && !isFromBefore;
			next = settle(local, theirs, continuous);
		} else if (
			home !== undefined &&
			deleted.has(home) &&
			!(wasRestored && !mark && record && !isTrashed(record))
		) {
			// Gone with its vault. What was under way cannot arrive any more.
			const open =
				mark?.base === null
					? { revision: mark.revision, base: null }
					: mark;
			next = settle(
				{ ...local, mark: open },
				{ record: null, revision: 0 },
				true
			);
		} else if (home !== undefined && (isStale(home) || deleted.has(home))) {
			next = settle(local, null, false);
		} else if (missing.has(key) && !isGone((mark?.sent ?? record)?.v)) {
			next = settle(local, null, false);
		} else if (mark?.theirs) {
			// The device may have changed it since
			next = settle(local, mark.theirs, true);
		} else if (!mark && record === null) {
			next = { record, revision: 0 };
		}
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
	function isGone(vault: string | undefined): boolean {
		return (
			vault !== undefined && (deleted.has(vault) || unknown.has(vault))
		);
	}

	// Vaults with something in them, or which a merge may choose
	const inUse = new Set<string | undefined>();
	const { marks } = draft;
	for (const [key, record] of draft.records) {
		if (!key.startsWith(ITEM) || !record) continue;
		inUse.add(record.v);
		inUse.add(marks.get(key)?.theirs?.record?.v);
	}
	const lostVaults: string[] = [];
	for (const id of deleted) {
		const local = draft.local(VAULT + id);
		const { record, mark } = local;
		const isNew = mark?.base === null && mark.sent === undefined;
		if (inUse.has(id) || (isNew && record !== null)) {
			lostVaults.push(id);
			// Its key is still needed
			if (record === null && mark?.base)
				draft.set(VAULT + id, { record: mark.base, revision: 0 });
			continue;
		}
		put(VAULT + id, local, { record: null, revision: 0 });
	}

	return { pulled, lostVaults, inUse };
}
