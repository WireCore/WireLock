// Moves into, out of and between vaults of organisations: a copy with a new id, and
// the deletion of the entry once the server has it (`Draft.set`)
import { Draft, VAULT } from './draft.ts';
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
	// The `key` of the target vault as the page has opened it, if it is of an
	// organisation
	opened: string | undefined;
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

// All of them or none, into one vault. Returns what stands in the way. `added`: new
// records which the copies name, such as tags, in the same write.
export async function writeMove(
	store: ReplicaStore,
	moves: Move[],
	added: Map<string, StoredRecord> = new Map()
): Promise<Unmoved | undefined> {
	let problem: Unmoved | undefined;
	await store.apply((now) => {
		problem = undefined;
		const draft = new Draft(now);
		const moving = new Set(
			[...now.marks.values()].flatMap(({ moved }) =>
				moved ? [moved.key] : []
			)
		);
		const problems = [
			...moves.map((move) => ({
				key: move.entry.key,
				reason: () => refusal(now, draft, move, moving),
			})),
			...[...added].map(([key, record]) => ({
				key,
				reason: () =>
					refusalOf(now, draft, { key, record }, moves[0]?.opened),
			})),
		];
		for (const { key, reason } of problems) {
			const found = reason();
			if (!found) continue;
			problem = { key, reason: found };
			return {};
		}
		for (const { entry, target } of moves) {
			const { key, ...copy } = moveAcross(entry, target).create;
			draft.set(key, { ...copy, revision: 0 });
		}
		for (const [key, record] of added)
			draft.set(key, {
				record,
				mark: { revision: 0, base: null },
				revision: 0,
			});
		return draft.patch;
	});
	return problem;
}

function refusal(
	now: Replica,
	draft: Draft,
	{ entry, target, opened }: Move,
	moving: Set<string>
): Unmoved['reason'] | undefined {
	const { record, mark } = draft.local(entry.key);
	// What is rescued from a deleted vault leaves nothing to delete
	const isThere = now.vaults.has(record?.v ?? '');
	// A copy that waits in one cannot arrive, so it can only go on: `finishMove`
	if ((mark?.moved && isThere) || moving.has(entry.key)) return 'moving';
	const problem = refusalOf(now, draft, target, opened);
	if (problem) return problem;
	if (mark?.theirs) return 'conflict';
	if (!same(record, entry.record)) return 'changed';
	const vault = sharedVault(draft, record?.v);
	if (vault && isThere && !allows(vault, 'manage')) return 'A-NATR';
	return undefined;
}

// Of a new record in the target vault
function refusalOf(
	now: Replica,
	draft: Draft,
	{ key, record }: Named,
	opened: string | undefined
): Unmoved['reason'] | undefined {
	const there = draft.local(key);
	if (there.record || there.mark) return 'exists';
	const vault = sharedVault(draft, record.v);
	// Nobody has a deleted one any more, and nothing arrives in it
	const isThere = vault
		? now.vaults.has(record.v!)
		: !!draft.local(VAULT + record.v).record;
	if (!isThere || !isStorable(now, record, opened)) return 'key';
	return vault && !allows(vault, 'write') ? 'A-NATR' : undefined;
}
