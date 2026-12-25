import { same, type Local } from './settle.ts';
import type {
	Mark,
	Replica,
	ReplicaPatch,
	StoredRecord,
	VaultState,
} from './types.ts';

export const ACCOUNT = 'wl1:account:';
export const VAULT = 'wl1:vault:';
export const ITEM = 'wl1:item:';

// `map` with `changes` on top, where `undefined` removes
function merged<T>(
	map: Map<string, T>,
	changes: Map<string, T | undefined>
): Map<string, T> {
	const all = new Map(map);
	for (const [key, value] of changes) {
		if (value === undefined) all.delete(key);
		else all.set(key, value);
	}
	return all;
}

// The stored state with the changes made so far, which become one patch
export class Draft {
	readonly patch = {
		records: new Map<string, StoredRecord | null | undefined>(),
		revisions: new Map<string, number | undefined>(),
		marks: new Map<string, Mark | undefined>(),
		vaults: new Map<string, VaultState | undefined>(),
	} satisfies ReplicaPatch;
	readonly now: Replica;

	constructor(now: Replica) {
		this.now = now;
	}

	get records() {
		return merged(this.now.records, this.patch.records);
	}

	get marks() {
		return merged(this.now.marks, this.patch.marks);
	}

	get vaults() {
		return merged(this.now.vaults, this.patch.vaults);
	}

	local(key: string): Local {
		const { records, marks, revisions } = this.patch;
		const { now } = this;
		return {
			record:
				(records.has(key) ? records.get(key) : now.records.get(key)) ??
				null,
			mark: marks.has(key) ? marks.get(key) : now.marks.get(key),
			revision:
				(revisions.has(key)
					? revisions.get(key)
					: now.revisions.get(key)) ?? 0,
		};
	}

	set(key: string, next: Local): void {
		const { records, marks, revisions } = this.patch;
		const before = this.local(key);
		if (next.mark !== before.mark) marks.set(key, next.mark);
		if (next.record === null && !next.mark) {
			records.set(key, undefined);
			revisions.set(key, undefined);
			return;
		}
		// `same` knows nothing about the parts of an account
		if (key.startsWith(ACCOUNT) || !same(next.record, before.record))
			records.set(key, next.record);
		// Under a mark, its own revision counts
		if (!next.mark && next.revision !== before.revision)
			revisions.set(key, next.revision);
	}
}
