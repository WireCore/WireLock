import type { AccountRecord } from '@wirelock/core';
import type { Api } from './api.ts';
import { isIntact, MAX_CONTENT } from './check.ts';
import { accountOf, itemRecord } from './pull.ts';
import { ACCOUNT, Draft, ITEM, VAULT } from './draft.ts';
import { ApiError } from './http.ts';
import { confirm, same, settle } from './settle.ts';
import { allows, isForeign, placeOf, sharedVault } from './shared.ts';
import type {
	Change,
	ChangeResult,
	RefusalCode,
	Replica,
	ReplicaPatch,
	StoredRecord,
} from './types.ts';

const MAX_CHANGES = 200;
// Of a request with 4 MiB: the rest is for the epochs and the JSON around
const MAX_SIZE = 3 * 1024 * 1024;

// Refused as a whole, before anything was written
const NOTHING_WRITTEN = ['A-UA', 'K-NF', 'RL', 'V-IP', 'S-CF'];

// What the runs of one sync have in common
export interface Progress {
	pushed: number;
	// Not sent again before the next pull
	waiting: Set<string>;
	// Not sent again in this sync
	refused: Map<string, RefusalCode>;
	// The server said that it does not have them
	missing: Set<string>;
	// Only another pull can tell how it goes on
	again: boolean;
}

export type Apply = (change: (now: Replica) => ReplicaPatch) => Promise<void>;

interface Sending {
	key: string;
	change: Change;
	value: StoredRecord | null;
	// No earlier request with it is without an answer
	first: boolean;
}

// Sends what waits: vaults first, then entries, then deleted vaults
export async function push(
	api: Api,
	apply: Apply,
	deleted: Set<string>,
	progress: Progress
): Promise<void> {
	const { pushed } = progress;
	for (const choose of [chooseVaults, chooseItems]) {
		while (await sendBatch(api, apply, progress, choose, deleted));
	}
	let vaults = new Set<string>();
	await apply((now) => {
		vaults = removable(now, deleted, progress);
		return {};
	});
	if (vaults.size === 0) return;
	// What was sent has raised `seq`: only the next pull tells the new one, and
	// whether somebody else has changed something
	progress.again = true;
	if (progress.pushed > pushed) return;
	for (const key of vaults) {
		await sendBatch(api, apply, progress, (draft) =>
			chooseRemoval(draft, key, deleted, progress)
		);
	}
}

type Choose = (
	draft: Draft,
	progress: Progress,
	deleted: Set<string>
) => Sending[];

// `sent` is stored before the request leaves
async function sendBatch(
	api: Api,
	apply: Apply,
	progress: Progress,
	choose: Choose,
	deleted: Set<string> = new Set()
): Promise<boolean> {
	let batch: Sending[] = [];
	let epochs: Record<string, string> = {};
	await apply((now) => {
		const draft = new Draft(now);
		batch = choose(draft, progress, deleted);
		epochs = Object.fromEntries(
			[...now.vaults].map(([id, { epoch }]) => [id, epoch])
		);
		for (const { key, value, first } of batch) {
			const local = draft.local(key);
			if (first)
				draft.set(key, {
					...local,
					mark: { ...local.mark!, sent: value },
				});
		}
		return draft.patch;
	});
	if (batch.length === 0) return false;
	let results: ChangeResult[];
	try {
		results = await api.changes({
			epochs,
			changes: batch.map(({ change }) => change),
		});
	} catch (error) {
		if (error instanceof ApiError && NOTHING_WRITTEN.includes(error.code))
			await apply((now) => {
				const draft = new Draft(now);
				for (const sending of batch) withdraw(draft, sending);
				return draft.patch;
			});
		throw error;
	}
	await apply((now) => {
		const draft = new Draft(now);
		batch.forEach((sending, i) =>
			settleResult(draft, sending, results.at(i)!, progress)
		);
		return draft.patch;
	});
	return true;
}

function withdraw(draft: Draft, { key, first }: Sending): void {
	const { mark, ...local } = draft.local(key);
	if (!mark || !first) return;
	const rest = { ...mark };
	delete rest.sent;
	draft.set(key, { ...local, mark: rest });
}

function settleResult(
	draft: Draft,
	sending: Sending,
	result: ChangeResult,
	progress: Progress
): void {
	const { key, value, change } = sending;
	const isRemoval = value === null;
	if (change.kind === 'deleteVault') {
		// Its entries go with it once the next pull names it as deleted
		if (result.ok) progress.pushed++;
		else withdraw(draft, sending);
		progress.waiting.add(key);
		return;
	}
	// In a vault of an organisation, `NF` can also mean that the access is gone
	const vault = sharedVault(draft, placeOf(draft.local(key)));
	const isShared = !!vault;
	if (result.ok || (result.code === 'NF' && isRemoval && !isShared)) {
		progress.pushed++;
		const revision = result.ok ? result.revision : 0;
		draft.set(key, confirm(draft.local(key), value, revision));
		if (result.ok && result.epoch && !draft.now.vaults.has(change.id))
			draft.patch.vaults.set(change.id, { seq: 0, epoch: result.epoch });
		// Whether it still counts as unchanged since an exit, only `editedAt` tells
		if (vault?.exposedAt !== undefined) progress.again = true;
		return;
	}
	const { code, current } = result;
	withdraw(draft, sending);
	if (current && isForeign(draft, draft.local(key), current)) {
		// Another pull would not tell more
		progress.waiting.add(key);
		return;
	}
	if (['S-CF', 'S-EP', 'S-KV', 'NF'].includes(code)) {
		progress.waiting.add(key);
		progress.again = true;
		if (code === 'NF' && !isRemoval) progress.missing.add(key);
		// Into a vault removed here, only the next pull can bring it back
		if (current && draft.local(VAULT + current.v).record) {
			const { revision } = current;
			const theirs = { record: itemRecord(current), revision };
			draft.set(key, settle(draft.local(key), theirs, true));
		}
		return;
	}
	// The answer for a damaged entry, but also for a new one if its id is taken in a
	// vault of an organisation that the person can reach
	const isTaken =
		code === 'V-IP' &&
		draft.now.orgs.length > 0 &&
		change.revision === 0 &&
		value &&
		isIntact(value);
	progress.refused.set(key, isTaken ? 'EX' : code);
	if (code === 'A-NATR' && isRemoval) undoRemoval(draft, key);
}

// Only `manage` deletes for good. If an earlier attempt has no answer, the next
// pull decides.
function undoRemoval(draft: Draft, key: string): void {
	const { record, mark } = draft.local(key);
	if (mark?.base && !('sent' in mark))
		draft.set(
			key,
			{ record: record ?? mark.base, revision: mark.revision },
			'A-NATR'
		);
}

// Marked records which can be sent now. What is again as the server has it
// loses its mark instead.
function* sendable(
	draft: Draft,
	prefix: string,
	{ waiting, refused }: Progress
) {
	for (const [key, mark] of draft.now.marks) {
		if (!key.startsWith(prefix) || waiting.has(key) || refused.has(key))
			continue;
		if (mark.theirs) continue;
		const { record } = draft.local(key);
		const { base, sent, revision } = mark;
		if (sent === undefined && same(record, base)) {
			draft.set(key, { record, revision });
			continue;
		}
		const value = sent === undefined ? record : sent;
		const id = key.slice(prefix.length);
		yield { key, id, mark, record, value, first: sent === undefined };
	}
}

const chooseVaults: Choose = (draft, progress, deleted) => {
	const batch: Sending[] = [];
	const account = draft.now.records.get(ACCOUNT + accountOf(draft.now));
	const { keyId = 1 } = (account ?? {}) as Partial<AccountRecord>;
	for (const next of sendable(draft, VAULT, progress)) {
		const { key, id, mark, record, value, first } = next;
		if (!value || deleted.has(id)) continue;
		const isPrivate = value.org === undefined;
		if (isPrivate && first && mark.base && mark.base.key !== value.key) {
			// Another vault under this id, for example from a backup: what the
			// server has is sealed with the old key
			const { base, revision } = mark;
			const theirs = { record: base, revision };
			draft.set(key, { record, mark: { ...mark, theirs }, revision });
			continue;
		}
		const { revision } = mark;
		let change: Change = { kind: 'vault', id, revision, name: value.name! };
		if (value.org === undefined) {
			if (value.sealed !== undefined) {
				progress.refused.set(key, 'S-SL');
				continue;
			}
			change = { ...change, key: value.key! };
			if (keyId > 1) change.keyId = keyId;
		} else {
			// It was not created through the queue, nor can it be
			if (!mark.base || value.nameVersion !== undefined) continue;
			if (!allows(sharedVault(draft, id)!, 'manage')) {
				progress.refused.set(key, 'A-NATR');
				continue;
			}
		}
		batch.push({ key, change, value, first });
		if (batch.length === MAX_CHANGES) break;
	}
	return batch;
};

const chooseItems: Choose = (draft, progress) => {
	const batch: Sending[] = [];
	const { vaults } = draft.now;
	let size = 0;
	for (const next of sendable(draft, ITEM, progress)) {
		const { key, id, mark, record, value, first } = next;
		const { base, revision } = mark;
		// It goes with its vault
		if (!record && base && isRemoved(draft, base.v!)) continue;
		const place = (value ?? base)?.v;
		if (place !== undefined && draft.isHidden(place)) continue;
		const vault = sharedVault(draft, place);
		const refusal = refusalIn(draft, place, vault, value !== null);
		if (refusal) {
			progress.refused.set(key, refusal);
			// Its creation may have been confirmed only now
			if (refusal === 'A-NATR' && !value) undoRemoval(draft, key);
			continue;
		}
		let change: Change = { kind: 'deleteItem', id, revision };
		if (value) {
			if (!vaults.has(value.v!) || (first && !fits(draft, value.v!)))
				continue;
			if (String(value.d).length > MAX_CONTENT) {
				progress.refused.set(key, 'V-IP');
				continue;
			}
			const { v, k, d, t = null } = value as Required<StoredRecord>;
			change = { kind: 'item', id, revision, v, k, d, t };
			if (vault) {
				// Until an unlocked page has sealed it anew
				if (value.kv !== vault.version) continue;
				change.kv = value.kv;
			}
			size += String(k).length + String(d).length;
			if (size > MAX_SIZE && batch.length > 0) break;
		}
		batch.push({ key, change, value, first });
		if (batch.length === MAX_CHANGES) break;
	}
	return batch;
};

// What the server would say to any change of an entry there
function refusalIn(
	draft: Draft,
	id: string | undefined,
	vault: StoredRecord | undefined,
	isAlive: boolean
): RefusalCode | undefined {
	if (vault)
		return allows(vault, isAlive ? 'write' : 'manage')
			? undefined
			: 'A-NATR';
	const { record } = draft.local(VAULT + id);
	return record?.sealed === undefined ? undefined : 'S-SL';
}

const isRemoved = (draft: Draft, vault: string): boolean =>
	draft.now.records.get(VAULT + vault) === null;

// Whether the server has the vault with the key the device seals with
function fits(draft: Draft, vault: string): boolean {
	const { record, mark } = draft.local(VAULT + vault);
	if (!record) return false;
	// Its key only comes from the server
	if (record.org !== undefined) return true;
	const { theirs } = mark ?? {};
	const there = (theirs?.server ?? theirs)?.record ?? mark?.base;
	return !mark || there?.key === record.key;
}

// Deleted vaults which nothing holds back: no entry is in them here, every move
// out of them is confirmed, and nothing in them is still to be merged
function removable(
	now: Replica,
	deleted: Set<string>,
	{ waiting, refused }: Progress
): Set<string> {
	const held = new Set<string | undefined>();
	for (const [key, record] of now.records) {
		if (!key.startsWith(ITEM)) continue;
		const mark = now.marks.get(key);
		// Nobody has seen it yet: the next pull brings it back
		held.add(mark?.theirs?.record?.v);
		held.add(mark?.theirs?.server?.record?.v);
		if (!record) continue;
		held.add(record.v);
		held.add(mark?.base?.v);
		held.add(mark?.sent?.v);
	}
	const vaults = [...now.marks].filter(([key, { base, sent, theirs }]) => {
		if (!key.startsWith(VAULT) || theirs || !base) return false;
		if (waiting.has(key) || refused.has(key)) return false;
		const id = key.slice(VAULT.length);
		if (!now.vaults.has(id) || deleted.has(id)) return false;
		return (
			sent === null ||
			(sent === undefined &&
				now.records.get(key) === null &&
				!held.has(id))
		);
	});
	return new Set(vaults.map(([key]) => key));
}

function chooseRemoval(
	draft: Draft,
	key: string,
	deleted: Set<string>,
	progress: Progress
): Sending[] {
	const { now } = draft;
	if (!removable(now, deleted, progress).has(key)) return [];
	const { revision, sent } = now.marks.get(key)!;
	const id = key.slice(VAULT.length);
	const { seq } = now.vaults.get(id)!;
	return [
		{
			key,
			change: { kind: 'deleteVault', id, revision, seq },
			value: null,
			first: sent === undefined,
		},
	];
}
