// Moves into, out of and between vaults of organisations: a copy with a new id, and
// the deletion of the entry once the server has it (`Draft.set`)
import { Draft } from './draft.ts';
import { same } from './settle.ts';
import { allows, isStorable, sharedVault } from './shared.ts';
import type {
	Mark,
	Replica,
	ReplicaStore,
	StoredRecord,
	Unmoved,
} from './types.ts';

export interface Named {
	key: string;
	record: StoredRecord;
}
export interface Move {
	entry: Named;
	// The copy, with the id `movedId(id, vault)`. That is always the same one, so
	// that moving again cannot make another copy: `exists`. If the entry was changed
	// since, and the user wants that one too, `copyId` of it gives the next.
	target: Named;
	// The `key` of the target vault as the page has opened it
	opened: string;
}

// `create` is stored now; `remove` goes as soon as the server has the copy, if it is
// still the same then
export function moveAcross(
	entry: Named,
	target: Named
): { create: Named & { mark: Mark }; remove: Named } {
	const mark = { revision: 0, base: null, moved: entry };
	return { create: { ...target, mark }, remove: entry };
}

// All of them or none. Returns what stands in the way.
export async function writeMove(
	store: ReplicaStore,
	moves: Move[]
): Promise<Unmoved | undefined> {
	let problem: Unmoved | undefined;
	await store.apply((now) => {
		const draft = new Draft(now);
		for (const move of moves) {
			const reason = refusal(now, draft, move);
			if (!reason) continue;
			problem = { key: move.entry.key, reason };
			return {};
		}
		for (const { entry, target } of moves) {
			const { key, ...copy } = moveAcross(entry, target).create;
			draft.set(key, { ...copy, revision: 0 });
		}
		return draft.patch;
	});
	return problem;
}

function refusal(
	now: Replica,
	draft: Draft,
	{ entry, target, opened }: Move
): Unmoved['reason'] | undefined {
	const { record, mark } = draft.local(entry.key);
	// What is rescued from a deleted vault leaves nothing to delete
	const isThere = now.vaults.has(record?.v ?? '');
	// A copy that waits in one cannot arrive, so it can only go on: `finishMove`
	if (
		(mark?.moved && isThere) ||
		[...now.marks.values()].some(({ moved }) => moved?.key === entry.key)
	)
		return 'moving';
	const there = draft.local(target.key);
	if (there.record || there.mark) return 'exists';
	if (mark?.theirs) return 'conflict';
	if (!same(record, entry.record)) return 'changed';
	const vault = sharedVault(draft, record?.v);
	if (vault && isThere && !allows(vault, 'manage')) return 'A-NATR';
	return isStorable(now, target.record, opened) ? undefined : 'key';
}
