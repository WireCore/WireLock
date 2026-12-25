// What a move to the server has taken from its source, and what is still to do
import type {
	Mark,
	Replica,
	ReplicaPatch,
	StoredRecord,
} from '@wirelock/client';
import type { AccountRecord } from '@wirelock/core';

// `by`: the marks of all versions this move has taken, the last one at the end.
// `isNew`: the server did not have it.
export interface Taken {
	by: string[];
	isNew?: true;
}
export type TakenMap = Map<string, Taken>;
export const TAKEN = 'srv:moved';

export async function readTaken(): Promise<TakenMap> {
	const stored =
		await browser.storage.local.get<Record<string, Record<string, Taken>>>(
			TAKEN
		);
	// eslint-disable-next-line security/detect-object-injection -- a constant key
	return new Map(Object.entries(stored[TAKEN] ?? {}));
}

// Ciphertexts end with their tag, which no other one has
const tail = (sealed?: string) => String(sealed ?? '').slice(-22);
export const printOf = ({ v, t, d, key, name }: StoredRecord) =>
	[v, t, tail(d), tail(key), tail(name)].join(' ');

export const same = (a: StoredRecord, b: StoredRecord) =>
	a.v === b.v &&
	a.k === b.k &&
	a.d === b.d &&
	a.key === b.key &&
	a.name === b.name &&
	(a.t ?? null) === (b.t ?? null);

export const accountPrint = ({ password, recovery, pending }: AccountRecord) =>
	JSON.stringify(
		[password, recovery].map(({ kdf, salt, data }) => [
			Object.entries(kdf).sort(([a], [b]) => (a < b ? -1 : 1)),
			salt,
			data,
		])
	) + (pending ?? '');

const NEW: Mark = { revision: 0, base: null };

// What has to be written to the copy so that it holds what is at the source, by
// the rules of a sync: nothing that both sides have changed is overwritten. An
// entry which is gone on one side only by the server stays, as it does here.
// `mayRemove`: what is missing at the source was removed by the user. Else another
// device may have moved it, and nothing goes on the server. `isDone`: nothing.
export function plan(
	{ records, marks, revisions }: Replica,
	source: Map<string, StoredRecord>,
	taken: TakenMap,
	mayRemove: boolean
): { patch: ReplicaPatch; taken: TakenMap; isDone: boolean } {
	const patch = {
		records: new Map<string, StoredRecord | null | undefined>(),
		marks: new Map<string, Mark | undefined>(),
	};
	const next = new Map(taken);
	let isDone = true;
	for (const [key, record] of source) {
		const print = printOf(record);
		const before = taken.get(key);
		const last = before?.by.at(-1);
		const there = records.get(key) ?? null;
		const mark = marks.get(key);
		const take = (isNew = before?.isNew) =>
			next.set(key, {
				by:
					last === print
						? before!.by
						: [...(before?.by ?? []), print],
				...(isNew && { isNew }),
			});
		const put = (mark: Mark) => {
			patch.records.set(key, record);
			patch.marks.set(key, mark);
			isDone = false;
		};
		const revision = revisions.get(key) ?? 0;
		if (!there) {
			put(mark ?? NEW);
			take(before ? before.isNew : true);
		} else if (same(there, record)) {
			if (last !== print) take();
		} else if (last === print) {
			// The server has a newer one
		} else if (last === printOf(there) || mark?.theirs) {
			put(mark ?? { revision, base: there });
			take();
		} else if (mark) {
			// A merge which is on its way: with the next round
			isDone = false;
		} else {
			put({
				revision,
				base: null,
				theirs: { record: there, revision },
			});
			take();
		}
	}
	if (!mayRemove)
		for (const [key, mark] of marks) {
			if (records.get(key) !== null || source.has(key) || mark.theirs)
				continue;
			// What was sent may have arrived, a removal has not
			patch.records.set(key, mark.sent ?? mark.base ?? undefined);
			patch.marks.set(key, mark.sent ? mark : undefined);
			isDone = false;
		}
	// Deleted at the source since
	for (const [key, { by }] of taken) {
		const there = records.get(key);
		const mark = marks.get(key);
		if (source.has(key) || !there || mark?.theirs) continue;
		if (printOf(there) !== by.at(-1)) continue;
		const wasSent = !mark || mark.base !== null || mark.sent !== undefined;
		if (wasSent && !mayRemove) continue;
		patch.records.set(key, wasSent ? null : undefined);
		patch.marks.set(
			key,
			wasSent
				? (mark ?? { revision: revisions.get(key) ?? 0, base: there })
				: undefined
		);
		isDone = false;
	}
	return { patch, taken: next, isDone };
}
