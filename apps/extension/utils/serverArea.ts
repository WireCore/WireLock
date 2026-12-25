// The storage area `server`: an encrypted copy in `storage.local` with the
// queue of what the server does not have yet. The sync fills and empties both.
//
//   srv:wl1:…      a record; `null`: removed here, the server does not know yet
//   srv:rev:wl1:…  its revision on the server, written by the sync only
//   srv:pending    the queue
import { report } from './report';
import type { StorageArea } from './vault';

const COPY = 'srv:';
const RECORD = 'srv:wl1:';
export const PENDING = 'srv:pending';
export const revisionKey = (key: string) => `srv:rev:${key}`;

// By `wl1:` key. `revision` and `base` are the record as it was synced last,
// however often it has changed since. `base` is `null` as long as the record
// is new, `revision` 0 until the server has confirmed one. `sent` belongs to
// the sync: what it has sent (`null`: a removal), until it knows the answer.
// A new record without it has never left this device.
export type Pending = Record<
	string,
	{ revision: number; base: unknown; sent?: unknown }
>;

const local = () => browser.storage.local;

// Call inside the items lock, as every write of the queue: it is read and
// written as a whole. Records and marks go in one write, so none is ever
// without the other. `null` removes.
// shortcut: every save writes the whole queue with each `base`, a key per mark
// once thousands of unsent changes make saving slow
async function change(data: Map<string, unknown>): Promise<void> {
	const stored = new Map(
		Object.entries(
			await local().get<Record<string, unknown>>([
				PENDING,
				...[...data.keys()].flatMap((key) => [
					COPY + key,
					revisionKey(key),
				]),
			])
		)
	);
	const pending = new Map(
		Object.entries((stored.get(PENDING) ?? {}) as Pending)
	);
	const written = new Map<string, unknown>();
	const gone: string[] = [];
	for (const [key, value] of data) {
		const before = stored.get(COPY + key) ?? null;
		if (value === null && before === null) continue;
		written.set(COPY + key, value);
		const mark = pending.get(key);
		if (!mark) {
			const revision = (stored.get(revisionKey(key)) ?? 0) as number;
			pending.set(key, { revision, base: before });
		} else if (
			value === null &&
			mark.base === null &&
			mark.sent === undefined
		) {
			// The server has never heard of it
			pending.delete(key);
			gone.push(COPY + key);
		}
	}
	if (written.size === 0) return;
	await local().set({
		...Object.fromEntries(written),
		[PENDING]: Object.fromEntries(pending),
	});
	// Removed already: what stays behind is not shown
	if (gone.length > 0) await local().remove(gone).catch(report);
}

export const serverArea: StorageArea = {
	async get(keys) {
		const stored = await local().get<Record<string, unknown>>(
			keys && [keys].flat().map((key) => COPY + key)
		);
		return Object.fromEntries(
			Object.entries(stored)
				.filter(
					([key, value]) => key.startsWith(RECORD) && value != null
				)
				.map(([key, value]) => [key.slice(COPY.length), value])
		);
	},
	set: (data) => change(new Map(Object.entries(data))),
	remove: (keys) => change(new Map(keys.map((key) => [key, null]))),
};

// Of a change of `storage.local`: the records which look different by it
export const changedRecords = (
	changes: Record<string, { oldValue?: unknown; newValue?: unknown }>
): string[] =>
	Object.entries(changes)
		.filter(
			([key, { oldValue, newValue }]) =>
				key.startsWith(RECORD) && (oldValue ?? newValue) != null
		)
		.map(([key]) => key.slice(COPY.length));
