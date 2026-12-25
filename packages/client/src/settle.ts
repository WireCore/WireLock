// What becomes of one record when the state of the server is known, without
// opening anything. The same for entries and vaults; a vault has no `t`.
import type { Mark, StoredRecord, Theirs } from './types.ts';

// A record on the device. `null` without a mark: there is none
export interface Local {
	record: StoredRecord | null;
	mark?: Mark;
	// On the server, of a record without a mark
	revision: number;
}

export const sameContent = (a: StoredRecord, b: StoredRecord): boolean =>
	a.v === b.v &&
	a.k === b.k &&
	a.d === b.d &&
	a.key === b.key &&
	a.name === b.name;

export const same = (
	a: StoredRecord | null,
	b: StoredRecord | null
): boolean =>
	a === null || b === null
		? a === b
		: sameContent(a, b) && (a.t ?? null) === (b.t ?? null);

export const isTrashed = ({ t }: StoredRecord): boolean => Number.isFinite(t);

// Whether `record` is `old`, only in the trash or gone
const isRemoval = (record: StoredRecord | null, old: StoredRecord): boolean =>
	record === null || (isTrashed(record) && sameContent(record, old));

const GONE: Local = { record: null, revision: 0 };

const take = ({ record, revision }: Theirs): Local =>
	record === null ? GONE : { record, revision };

// `record` is the newer one, and the server gets it
const send = (record: StoredRecord | null, over: Theirs): Local => ({
	record,
	mark: { revision: over.revision, base: over.record },
	revision: over.revision,
});

// Whether the request without an answer arrived. A changed content is sealed anew,
// so nobody else can have written it. A new entry can also come from others:
// after a restored backup, every device sends what the server lacks.
function arrived({ base, sent }: Mark, server: StoredRecord | null): boolean {
	if (sent === undefined) return false;
	if (same(server, sent)) return true;
	if (!server || !sent || !base) return false;
	return sameContent(server, sent) && !sameContent(base, sent);
}

// Whether this device put the entry into the trash or back, and nothing else
const onlyTime = ({ base, sent }: Mark, record: StoredRecord): boolean =>
	base !== null &&
	sameContent(record, base) &&
	(!sent || sameContent(sent, base));

// `theirs` null: the server has nothing under this id, not even a tombstone.
// `known`: still the same epoch. After a new one, the server is older if its
// revision is lower than the one known here; otherwise another device has written
// since, unless the content is the same.
export function settle(
	mine: Local,
	theirs: Theirs | null,
	known: boolean
): Local {
	const { record, mark, revision } = mine;
	if (!mark) return settleUnchanged(mine, theirs, known);
	const { base, sent } = mark;
	if (!theirs) {
		// On its way, perhaps
		if (known && base === null && sent !== undefined) return mine;
		if (record === null) return GONE;
		return send(record, { record: null, revision: 0 });
	}
	const server = theirs.record;
	const atBase = same(server, base) && theirs.revision === mark.revision;
	if (arrived(mark, server)) {
		const next = same(record, sent!)
			? undefined
			: { revision: theirs.revision, base: sent! };
		return settle({ record, mark: next, revision }, theirs, known);
	}
	// It can still arrive: the same once more, before anything newer
	if (known && atBase && sent !== undefined) return mine;
	if (same(record, server)) return take(theirs);
	// What was to be merged is no longer there
	if (known && atBase) return mark.theirs ? send(record, theirs) : mine;
	if (record && server && record.key !== server.key)
		return hold(mine, theirs, known);
	if (!known && theirs.revision <= mark.revision) {
		// Nobody else knows of the change
		if (same(server, base) && sent === undefined)
			return send(record, theirs);
		// The server is older. But if the device has only put the entry into the
		// trash, somebody can have restored it since, which looks like the backup.
		if (theirs.revision < mark.revision)
			return server && isRemoval(record, server)
				? take(theirs)
				: send(record, theirs);
	}
	if (server === null) {
		return isTrashed(record!) && onlyTime(mark, record!)
			? GONE
			: send(record, theirs);
	}
	if (record === null) {
		// Deleted on both sides, unless the other one changed or restored it
		return base && sameContent(server, base) && isTrashed(server)
			? send(null, theirs)
			: take(theirs);
	}
	let content: StoredRecord;
	if (sameContent(record, server) || (known && onlyTime(mark, record)))
		content = server;
	else if (base && sameContent(server, base)) content = record;
	else return hold(mine, theirs, known);
	const merged = { ...content };
	if (isTrashed(record) && isTrashed(server)) merged.t = server.t;
	else delete merged.t;
	return same(merged, server) ? take(theirs) : send(merged, theirs);
}

function settleUnchanged(
	mine: Local,
	theirs: Theirs | null,
	known: boolean
): Local {
	const { record, revision } = mine;
	if (record === null) return theirs ? take(theirs) : GONE;
	if (!theirs) return send(record, { record: null, revision: 0 });
	const server = theirs.record;
	if (same(record, server)) return { record, revision: theirs.revision };
	if (known && (!server || server.key === record.key)) return take(theirs);
	if (server === null && isTrashed(record) && theirs.revision >= revision)
		return GONE;
	return settle(
		{ record, mark: { revision, base: null }, revision },
		theirs,
		known
	);
}

// Only who can open both can go on. `base` means nothing after a new epoch: what
// another device has written since may come from an older state than that.
function hold(mine: Local, theirs: Theirs, known: boolean): Local {
	const { revision, base, sent, theirs: before } = mine.mark!;
	if (
		before &&
		before.revision === theirs.revision &&
		same(before.record, theirs.record)
	) {
		return mine;
	}
	return {
		...mine,
		mark: {
			revision,
			base: known ? base : null,
			...(known && sent !== undefined && { sent }),
			theirs,
		},
	};
}

// The server has taken `sent`
export function confirm(
	{ record, revision: old }: Local,
	sent: StoredRecord | null,
	revision: number
): Local {
	if (same(record, sent)) return take({ record, revision });
	return { record, mark: { revision, base: sent }, revision: old };
}
