import { same, type Local } from './settle.ts';
import type { Named } from './shared.ts';
import type {
	Kept,
	Mark,
	OrgDto,
	Replica,
	ReplicaPatch,
	SealedKeys,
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

// In every field; `t: null` is as good as none. The parts of an account are
// objects, so a new one always differs.
const isIdentical = (a: StoredRecord | null, b: StoredRecord | null) =>
	a === b ||
	(!!a &&
		!!b &&
		[...new Set([...Object.keys(a), ...Object.keys(b)])].every(
			(name) =>
				(Reflect.get(a, name) ?? null) ===
				(Reflect.get(b, name) ?? null)
		));

// The stored state with the changes made so far, which become one patch
export class Draft {
	readonly patch = {
		records: new Map<string, StoredRecord | null | undefined>(),
		revisions: new Map<string, number | undefined>(),
		marks: new Map<string, Mark | undefined>(),
		vaults: new Map<string, VaultState | undefined>(),
		kept: new Map<string, Kept | undefined>(),
		orgs: undefined as OrgDto[] | undefined,
		sealed: undefined as SealedKeys[] | undefined,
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

	get kept() {
		return merged(this.now.kept, this.patch.kept);
	}

	// Without access, but with changes which wait for it
	isHidden(vault: string): boolean {
		const { record, mark } = this.local(VAULT + vault);
		return (
			!record && !mark && !this.vaults.has(vault) && this.kept.has(vault)
		);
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
		const moved = before.mark?.moved;
		if (moved && next.mark && !next.mark.moved && !next.mark.base)
			next = { ...next, mark: { ...next.mark, moved } };
		if (next.mark?.moved && next.mark.base) {
			const mark = { ...next.mark };
			delete mark.moved;
			next = { ...next, mark };
		}
		if (next.mark !== before.mark) marks.set(key, next.mark);
		if (next.record === null && !next.mark) {
			records.set(key, undefined);
			revisions.set(key, undefined);
			return;
		}
		if (!isIdentical(next.record, before.record))
			records.set(key, next.record);
		// Under a mark, its own revision counts
		if (!next.mark && next.revision !== before.revision)
			revisions.set(key, next.revision);
		if (moved && next.record && !next.mark?.moved) this.finishMove(moved);
	}

	// The server has the copy. The entry goes only as it was copied.
	private finishMove({ key, record }: Named): void {
		const { record: now, mark, revision } = this.local(key);
		if (!now || mark?.theirs || this.isHidden(now.v!)) return;
		// The key of its vault can be another one by now
		if (!same({ ...now, k: record.k }, record)) return;
		// Deleted with its vault already, and only here because it was not sent
		const isGone = !this.vaults.has(now.v!);
		const { org, right } = this.local(VAULT + now.v).record ?? {};
		if (org !== undefined && right !== 'manage' && !isGone) return;
		const isNew = mark?.base === null && mark.sent === undefined;
		this.set(key, {
			record: null,
			mark:
				isNew || isGone ? undefined : (mark ?? { revision, base: now }),
			revision,
		});
	}
}
