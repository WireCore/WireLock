import type { Api } from './api.ts';
import { Draft, ITEM, VAULT } from './draft.ts';
import {
	accountOf,
	applyPass,
	checkKeys,
	fetchPass,
	type KeysProblem,
	type Pulled,
} from './pull.ts';
import { push, type Apply, type Progress } from './push.ts';
import { merged as settled, same, sameContent } from './settle.ts';
import { dropGrants, isSealedFor, lostOf, toSeal } from './shared.ts';
import type {
	KeysDto,
	Mark,
	RefusalCode,
	ReplicaStore,
	StoredRecord,
	SyncAnswer,
	Unmoved,
} from './types.ts';

export interface SyncResult {
	// Records which look different on the device now
	pulled: number;
	// Changes the server has taken
	pushed: number;
	// Records changed on both sides, by `wl1:` key: `writeMerge`
	toMerge: string[];
	// The user deleted the account on purpose. Nothing else was done.
	reset: boolean;
	keys?: KeysProblem;
	// With `recovered`: what the server names instead
	offered?: KeysDto;
	// What waits for the person: a new record, and where help was asked for
	recovery?: SyncAnswer['recovery'];
	// Unsent, by `wl1:` key. `S-FL`: the account is full. `EX`: the id belongs
	// to someone else and has to be replaced. `V-IP`: too large or damaged.
	// `A-NATR`: the right to the vault is too weak. A change waits for a higher
	// one, but what was removed for good is back. `S-CF`, only of a vault: it was
	// deleted here and is back, because it has an entry that is not shown as long as a
	// change with the same id waits. `S-SL`: in a private vault from
	// before a recovery.
	refused: Map<string, RefusalCode>;
	// Ids of vaults which exist on the server with another key: what is sealed
	// with the old one has to be sealed again before their record is replaced
	toReseal: string[];
	// Ids of vaults deleted on another device, with unsent entries here
	lostVaults: string[];
	// Ids of vaults deleted here which are back, because another device has
	// changed something in them. Nothing was sent; tell the user, then sync.
	toConfirm: string[];
	// Vaults of organisations without access any more, each told once. `unsent`:
	// changes which wait for its return, see `isHidden`.
	lost: { vault: string; unsent: number }[];
	// Changes sealed with a key of their vault that was renewed, by `wl1:` key:
	// `writeSealed`
	toSeal: string[];
	// Moves whose copy has arrived while the entry stays, each told once
	unmoved: Unmoved[];
}

// Enough for: moves out of a vault, its deletion, the pull after it, and some
// changes of other devices in between
const MAX_ROUNDS = 8;

// Only one at a time per device
export async function syncOnce(
	api: Api,
	store: ReplicaStore,
	// Of the caller, who has them also if the sync fails
	refused: SyncResult['refused'] = new Map()
): Promise<SyncResult> {
	const result: SyncResult = {
		pulled: 0,
		pushed: 0,
		toMerge: [],
		reset: false,
		refused,
		toReseal: [],
		lostVaults: [],
		toConfirm: [],
		lost: [],
		toSeal: [],
		unmoved: [],
	};
	let missing = new Set<string>();
	for (let round = 1; round <= MAX_ROUNDS; round++) {
		const start = await store.read();
		const account = accountOf(start);
		const pass = await fetchPass(api, start);
		if (pass.reset) return { ...result, reset: true };
		result.keys = checkKeys(start, pass.keys);
		result.recovery = pass.recovery;
		if (result.keys === 'missing' || result.keys === 'other') return result;
		if (result.keys === 'recovered')
			return { ...result, offered: pass.keys! };

		// The user can sign out while a request is under way
		const applyFor =
			(id: string | undefined): Apply =>
			(change) =>
				store.apply((now) => {
					if (accountOf(now) !== id)
						throw new Error('another account by now');
					return change(now);
				});
		let pulled!: Pulled;
		await applyFor(account)((now) => {
			pulled = applyPass(now, pass, missing);
			return pulled.draft.patch;
		});
		result.pulled += pulled.pulled;
		result.lostVaults = pulled.lostVaults;
		result.toConfirm = pulled.toConfirm;
		for (const [key, code] of pulled.denied) refused.set(key, code);
		for (const key of pulled.taken) refused.set(key, 'EX');
		if (pulled.toConfirm.length > 0) break;

		missing = new Set();
		const progress: Progress = {
			pushed: 0,
			waiting: new Set(),
			refused,
			missing,
			again: false,
		};
		await push(
			api,
			applyFor(account ?? pass.keys?.accountId),
			pass.deleted,
			progress
		);
		result.pushed += progress.pushed;
		if (!progress.again) break;
	}
	const now = await store.read();
	const { records, marks, kept, unmoved } = now;
	const draft = new Draft(now);
	result.toSeal = toSeal(now);
	for (const [key, { theirs }] of marks) {
		const record = records.get(key);
		if (!theirs || !record) continue;
		if (key.startsWith(ITEM) && draft.isHidden(record.v!)) continue;
		if (record.key === theirs.record?.key) result.toMerge.push(key);
		else result.toReseal.push(key.slice(VAULT.length));
	}
	result.lost = lostOf(kept);
	// Only now: a sync that fails before leaves it to the next one
	result.unmoved = unmoved;
	if (result.lost.length > 0 || unmoved.length > 0)
		await store.apply((now) => {
			const draft = new Draft(now);
			for (const { vault } of result.lost) {
				const old = now.kept.get(vault);
				if (!old) continue;
				const rest = { ...old };
				delete rest.lost;
				draft.patch.kept.set(vault, rest);
			}
			dropGrants(draft);
			if (unmoved.length > 0)
				draft.patch.unmoved = now.unmoved.slice(unmoved.length);
			return draft.patch;
		});
	return result;
}

// Writes what an unlocked page made of a record in `toMerge`, if the record and
// its mark are still the ones it has read; otherwise it has to start again.
// `opened`: the `key` of the vault as the page has sealed with it, see `isStorable`.
// `added`: new records in the same write, if nothing has taken their keys.
export async function writeMerge(
	store: ReplicaStore,
	key: string,
	seen: { record: StoredRecord; mark: Mark },
	merged: StoredRecord,
	opened: string | undefined,
	added: Map<string, StoredRecord> = new Map()
): Promise<boolean> {
	// One of the two sides as it is: the page has not sealed that
	const isSide = (record: StoredRecord) =>
		[seen.record, seen.mark.theirs?.record].some(
			(side) =>
				!!side && side.kv === record.kv && sameContent(side, record)
		);
	let done = false;
	await store.apply((now) => {
		const draft = new Draft(now);
		const { record, mark } = draft.local(key);
		done =
			same(record, seen.record) &&
			JSON.stringify(mark) === JSON.stringify(seen.mark) &&
			[[key, merged] as const, ...added].every(
				([to, entry]) =>
					isSide(entry) || isSealedFor(now, to, entry, opened)
			) &&
			[...added.keys()].every(
				(other) =>
					!draft.local(other).record && !draft.local(other).mark
			);
		if (!done) return {};
		draft.set(key, settled(merged, seen.mark.theirs!));
		for (const [other, copy] of added)
			draft.set(other, {
				record: copy,
				mark: { revision: 0, base: null },
				revision: 0,
			});
		return draft.patch;
	});
	return done;
}
