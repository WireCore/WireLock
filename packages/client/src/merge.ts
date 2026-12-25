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
// `other`: something this version does not know
export type Conflict = (typeof CHOICES)[number] | 'other';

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

const isEmpty = (value: unknown) =>
	value === undefined ||
	value === '' ||
	(Array.isArray(value) && value.length === 0);
// Empty is as good as missing
const alike = (a: unknown, b: unknown) =>
	(isEmpty(a) && isEmpty(b)) || equal(a, b);

// `mine` is what the user sees here, so it stands where both have changed
// something.
export function mergeContent(
	base: ItemContent | null,
	mine: ItemContent,
	theirs: ItemContent
): { merged: ItemContent; conflicts: Conflict[] } {
	const { merged, conflicts } = mergeFrom(
		base ? [base] : [],
		base !== null,
		mine,
		theirs
	);
	return { merged, conflicts };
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
): { merged: ItemContent; conflicts: Conflict[]; others: string[] } {
	const old = before.map(fieldsOf);
	const here = fieldsOf(mine);
	const there = fieldsOf(theirs);
	const merged: Fields = new Map(here);
	const conflicts: Conflict[] = [];
	const others: string[] = [];
	for (const name of new Set([...here.keys(), ...there.keys()])) {
		const a = here.get(name);
		const b = there.get(name);
		if (alike(a, b)) continue;
		if (name === 'tags') {
			const tags = mergeTags(old, isKnown, here, there);
			if (tags.length > 0 || a !== undefined) merged.set(name, tags);
			continue;
		}
		if (isKnown && old.every((fields) => alike(fields.get(name), a))) {
			if (b === undefined) merged.delete(name);
			else merged.set(name, b);
			continue;
		}
		if (old.some((fields) => alike(fields.get(name), b))) continue;
		if ((CHOICES as readonly string[]).includes(name)) {
			conflicts.push(name as Conflict);
			continue;
		}
		// Rather one side than none
		if (a === undefined) merged.set(name, b);
		// There or not, so nobody has to choose
		if (name !== 'keep') others.push(name);
	}
	if (others.length > 0) conflicts.push('other');
	return {
		merged: Object.fromEntries(merged) as unknown as ItemContent,
		conflicts,
		others,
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
	// The names of the fields behind `other`
	others?: string[];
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
	const {
		merged: content,
		conflicts,
		others,
	} = mergeFrom(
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
	const from = sideOf(merged, mine, theirs);
	return {
		merged,
		conflicts: all,
		...(others.length > 0 && { others }),
		...(from && { from }),
	};
}

function sideOf(
	merged: Entry,
	mine: Entry,
	theirs: Entry
): 'mine' | 'theirs' | undefined {
	const is = ({ v, content }: Entry) => {
		const [a, b] = [fieldsOf(content), fieldsOf(merged.content)];
		return (
			v === merged.v &&
			[...a.keys(), ...b.keys()].every((name) =>
				alike(a.get(name), b.get(name))
			)
		);
	};
	return is(theirs) ? 'theirs' : is(mine) ? 'mine' : undefined;
}

// What the user has chosen for the conflicts, with everything else as it was
// merged. `from` as in `mergeEntry`.
export function chooseSide(
	{ merged, conflicts, others = [] }: MergedEntry,
	{
		mine,
		theirs,
		side,
	}: { mine: Entry; theirs: Entry; side: 'mine' | 'theirs' }
): { entry: Entry; from?: 'mine' | 'theirs' } {
	const chosen = side === 'mine' ? mine : theirs;
	const there = fieldsOf(chosen.content);
	const fields = fieldsOf(merged.content);
	for (const name of conflicts) {
		if (name === 'vault' || name === 'other') continue;
		if (there.has(name)) fields.set(name, there.get(name));
		else fields.delete(name);
	}
	// Nobody saw what is in these, so what only the other side has stays
	for (const name of others)
		if (there.has(name)) fields.set(name, there.get(name));
	const content = Object.fromEntries(fields) as unknown as ItemContent;
	const isMoved = conflicts.includes('vault');
	const entry: Entry = {
		...merged,
		v: isMoved ? chosen.v : merged.v,
		content: isMoved ? withPlaceOf(chosen.content, content) : content,
	};
	const from = sideOf(entry, mine, theirs);
	return { entry, ...(from && { from }) };
}

function withPlaceOf(place: ItemContent, content: ItemContent): ItemContent {
	const fields = fieldsOf(content);
	fields.set('parentId', place.parentId);
	fields.delete('tags');
	const { tags } = place as { tags?: string[] };
	if (tags) fields.set('tags', tags);
	return Object.fromEntries(fields) as unknown as ItemContent;
}
