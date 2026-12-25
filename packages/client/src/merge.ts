// Merging of opened contents. An unlocked page opens, calls this and seals.
import type { ItemContent } from '@wirelock/core';

// The fields a user can choose between
const CHOICES = [
	'title',
	'url',
	'note',
	'content',
	'name',
	'color',
	'parentId',
] as const;
export type Conflict = (typeof CHOICES)[number];

type Fields = Map<string, unknown>;

const fieldsOf = (content: ItemContent): Fields =>
	new Map(Object.entries(content).filter(([, value]) => value !== undefined));

// Regardless of the order of the fields
export const equal = (a: unknown, b: unknown): boolean =>
	canonical(a) === canonical(b);

const canonical = (value: unknown): string =>
	JSON.stringify(value, (_, part: unknown) =>
		typeof part === 'object' && part !== null && !Array.isArray(part)
			? Object.fromEntries(
					Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1))
				)
			: part
	) ?? '';

// `mine` is what the user sees here, so it stands where both have changed
// something.
export function mergeContent(
	base: ItemContent | null,
	mine: ItemContent,
	theirs: ItemContent
): { merged: ItemContent; conflicts: Conflict[] } {
	return mergeFrom(base ? [base] : [], base !== null, mine, theirs);
}

// `before`: older contents of this device, the last one which both sides know
// and what was sent since. A field counts as changed here if it differs from any
// of them; the other side has changed it only if it differs from all of them.
// Without a common one (`isKnown` false), every difference is a conflict.
function mergeFrom(
	before: ItemContent[],
	isKnown: boolean,
	mine: ItemContent,
	theirs: ItemContent
): { merged: ItemContent; conflicts: Conflict[] } {
	const old = before.map(fieldsOf);
	const here = fieldsOf(mine);
	const there = fieldsOf(theirs);
	const merged: Fields = new Map(here);
	const conflicts: Conflict[] = [];
	for (const name of new Set([...here.keys(), ...there.keys()])) {
		const a = here.get(name);
		const b = there.get(name);
		if (equal(a, b)) continue;
		if (name === 'tags') {
			const tags = mergeTags(old, isKnown, here, there);
			if (tags.length > 0 || a !== undefined) merged.set(name, tags);
			continue;
		}
		if (isKnown && old.every((fields) => equal(fields.get(name), a))) {
			if (b === undefined) merged.delete(name);
			else merged.set(name, b);
			continue;
		}
		if (old.some((fields) => equal(fields.get(name), b))) continue;
		if ((CHOICES as readonly string[]).includes(name))
			conflicts.push(name as Conflict);
		// Nobody can choose here: rather one side than none
		else if (a === undefined) merged.set(name, b);
	}
	return {
		merged: Object.fromEntries(merged) as unknown as ItemContent,
		conflicts,
	};
}

const tagsOf = (fields: Fields) => (fields.get('tags') ?? []) as string[];

// Each tag by itself: it is there or not, so two changes cannot differ
function mergeTags(
	old: Fields[],
	isKnown: boolean,
	mine: Fields,
	theirs: Fields
): string[] {
	const here = tagsOf(mine);
	const there = tagsOf(theirs);
	return [...new Set([...here, ...there])].filter((tag) => {
		const has = here.includes(tag);
		if (has === there.includes(tag)) return true;
		if (!isKnown)
			return has || !old.some((fields) => tagsOf(fields).includes(tag));
		return old.every((fields) => tagsOf(fields).includes(tag) === has)
			? !has
			: has;
	});
}

export interface Entry {
	v: string;
	t?: number | null;
	content: ItemContent;
}

export interface MergedEntry {
	merged: Entry;
	// `vault`: moved on both sides, into different vaults
	conflicts: (Conflict | 'vault')[];
	// The side which has just this vault and content already. Its record is
	// stored with `t` as it is: sealed again, other devices would take it for
	// another change.
	from?: 'mine' | 'theirs';
}

// An entry in `toMerge`: `base` and `sent` of its mark, the stored record and
// `theirs`, all opened. If there is a `sent`, it is not known whether it arrived.
export function mergeEntry(
	base: Entry | null,
	sent: Entry | null | undefined,
	mine: Entry,
	theirs: Entry
): MergedEntry {
	const before = [base, sent].filter((entry) => !!entry);
	const { merged: content, conflicts } = mergeFrom(
		before.map((entry) => entry.content),
		base !== null,
		mine.content,
		theirs.content
	);
	const merged: Entry = { v: mine.v, content };
	const all: MergedEntry['conflicts'] = conflicts;
	if (mine.v !== theirs.v) {
		// Folder and tags belong to the vault, so they come with it
		const isAt = (a: Entry, b: Entry) =>
			a.v === b.v && a.content.parentId === b.content.parentId;
		const movedHere = !base || before.some((old) => !isAt(old, mine));
		const movedThere = before.every((old) => !isAt(old, theirs));
		const winner = movedHere ? mine : theirs;
		merged.v = winner.v;
		merged.content = withPlaceOf(winner.content, content);
		const at = all.indexOf('parentId');
		if (at >= 0) all.splice(at, 1);
		if (movedHere && movedThere) all.push('vault');
	}
	// Changing beats deleting: in the trash only if it is there on both sides
	if (Number.isFinite(mine.t) && Number.isFinite(theirs.t))
		merged.t = theirs.t;
	const is = (entry: Entry) =>
		entry.v === merged.v && equal(entry.content, merged.content);
	const from = is(theirs) ? 'theirs' : is(mine) ? 'mine' : undefined;
	return { merged, conflicts: all, ...(from && { from }) };
}

function withPlaceOf(place: ItemContent, content: ItemContent): ItemContent {
	const fields = fieldsOf(content);
	fields.set('parentId', place.parentId);
	fields.delete('tags');
	const { tags } = place as { tags?: string[] };
	if (tags) fields.set('tags', tags);
	return Object.fromEntries(fields) as unknown as ItemContent;
}
