import type { Api } from './api.ts';
import { Draft, VAULT } from './draft.ts';
import {
	accountOf,
	applyPass,
	checkKeys,
	fetchPass,
	type KeysProblem,
	type Pulled,
} from './pull.ts';
import { push, type Apply, type Progress } from './push.ts';
import { same } from './settle.ts';
import type { Mark, RefusalCode, ReplicaStore, StoredRecord } from './types.ts';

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
	// Unsent, by `wl1:` key. `S-FL`: the account is full. `EX`: the id belongs
	// to someone else and has to be replaced. `V-IP`: too large or damaged.
	refused: Map<string, RefusalCode>;
	// Ids of vaults which exist on the server with another key: what is sealed
	// with the old one has to be sealed again before their record is replaced
	toReseal: string[];
	// Ids of vaults deleted on another device, with unsent entries here
	lostVaults: string[];
	// Ids of vaults deleted here which are back, because another device has
	// changed something in them. Nothing was sent; tell the user, then sync.
	toConfirm: string[];
}

// Enough for: moves out of a vault, its deletion, the pull after it, and some
// changes of other devices in between
const MAX_ROUNDS = 8;

// Only one at a time per device
export async function syncOnce(
	api: Api,
	store: ReplicaStore
): Promise<SyncResult> {
	const result: SyncResult = {
		pulled: 0,
		pushed: 0,
		toMerge: [],
		reset: false,
		refused: new Map(),
		toReseal: [],
		lostVaults: [],
		toConfirm: [],
	};
	const { refused } = result;
	let missing = new Set<string>();
	for (let round = 1; round <= MAX_ROUNDS; round++) {
		const start = await store.read();
		const account = accountOf(start);
		const pass = await fetchPass(api, start);
		if (pass.reset) return { ...result, reset: true };
		result.keys = checkKeys(start, pass.keys);
		if (result.keys === 'missing' || result.keys === 'other') return result;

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
	const { records, marks } = await store.read();
	for (const [key, { theirs }] of marks) {
		const record = records.get(key);
		if (!theirs || !record) continue;
		if (record.key === theirs.record?.key) result.toMerge.push(key);
		else result.toReseal.push(key.slice(VAULT.length));
	}
	return result;
}

// Writes what an unlocked page made of a record in `toMerge`, if the record and
// its mark are still the ones it has read; otherwise it has to start again.
export async function writeMerge(
	store: ReplicaStore,
	key: string,
	seen: { record: StoredRecord; mark: Mark },
	merged: StoredRecord
): Promise<boolean> {
	const theirs = seen.mark.theirs!;
	let done = false;
	await store.apply((now) => {
		const draft = new Draft(now);
		const { record, mark, revision } = draft.local(key);
		done =
			same(record, seen.record) &&
			JSON.stringify(mark) === JSON.stringify(seen.mark);
		if (!done) return {};
		draft.set(
			key,
			same(merged, theirs.record)
				? { record: merged, revision: theirs.revision }
				: {
						record: merged,
						mark: {
							revision: theirs.revision,
							base: theirs.record,
						},
						revision,
					}
		);
		return draft.patch;
	});
	return done;
}
