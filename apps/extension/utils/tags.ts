// Tags are entries of docs/format.md: per vault, and entries name them by id
import { randomId } from '@wirelock/core';
import type { NewTag, Tag } from '../types/items';

type TagColor =
	| 'red'
	| 'orange'
	| 'amber'
	| 'lime'
	| 'green'
	| 'teal'
	| 'cyan'
	| 'blue'
	| 'purple'
	| 'pink';

// As `--tag-<name>` in assets/style.css, for light and dark
export const TAG_COLORS: readonly { name: TagColor; hue: number }[] = [
	{ name: 'red', hue: 25 },
	{ name: 'orange', hue: 55 },
	{ name: 'amber', hue: 85 },
	{ name: 'lime', hue: 110 },
	{ name: 'green', hue: 145 },
	{ name: 'teal', hue: 170 },
	{ name: 'cyan', hue: 200 },
	{ name: 'blue', hue: 250 },
	{ name: 'purple', hue: 300 },
	{ name: 'pink', hue: 340 },
];

export const MAX_TAG_NAME = 40;

// Two names with the same key are the same tag
export const tagKey = (name: string): string =>
	name.trim().normalize('NFC').toLocaleLowerCase('und');

// Neutral for a colour of a later version
export const tagCss = (color: string): string =>
	TAG_COLORS.some(({ name }) => name === color)
		? `var(--tag-${color})`
		: 'var(--wc-muted)';

// Counts on, for many new tags one after the other
export function countColors(tags: Pick<Tag, 'color'>[]) {
	const uses = new Map<string, number>();
	const add = (color: string) => uses.set(color, (uses.get(color) ?? 0) + 1);
	for (const { color } of tags) add(color);
	const of = (color: TagColor) => uses.get(color) ?? 0;
	const rarest = (): TagColor =>
		TAG_COLORS.map(({ name }) => name).reduce((best, name) =>
			of(name) < of(best) ? name : best
		);
	return { add, rarest };
}

export const rarestColor = (tags: Pick<Tag, 'color'>[]): TagColor =>
	countColors(tags).rarest();

// Finds tags by name in the vault `vaultId`; what is missing there is made
// and collected in `created`
export function tagFinder(tags: Tag[], vaultId: string) {
	const known = new Map(tags.map((tag) => [tag.id, tag]));
	// The oldest of several with the same name, on every device
	const there = new Map(
		tags
			.filter((tag) => tag.vaultId === vaultId)
			.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
			.map((tag) => [tagKey(tag.name), tag])
	);
	const created: Tag[] = [];

	// `made`: what a missing one is made with, instead of new values
	function named(
		{ name, color }: NewTag,
		made?: Pick<Tag, 'id' | 'createdAt'>
	): string {
		const key = tagKey(name);
		let tag = there.get(key);
		if (!tag) {
			tag = {
				id: made?.id ?? randomId(),
				vaultId,
				name: name.trim(),
				color,
				createdAt: made?.createdAt ?? Date.now(),
			};
			there.set(key, tag);
			created.push(tag);
		}
		return tag.id;
	}
	// `keep`: ids which are unknown here may still arrive through sync
	const moved = (ids: string[], keep: boolean): string[] =>
		ids.flatMap((id) => {
			const tag = known.get(id);
			if (!tag) return keep ? [id] : [];
			return [tag.vaultId === vaultId ? id : named(tag)];
		});

	return { created, named, moved };
}

// What was typed or chosen: each tag once, written as in the vault
export function uniqueNames(names: string[], tags: Tag[]): string[] {
	const known = new Map(tags.map(({ name }) => [tagKey(name), name]));
	const all = new Map<string, string>();
	for (const input of names) {
		const name =
			known.get(tagKey(input)) ??
			input.trim().slice(0, MAX_TAG_NAME).trim();
		if (name && !all.has(tagKey(name))) all.set(tagKey(name), name);
	}
	return [...all.values()];
}

// `tags`: of the vault; `colors`: by key, of a vault chosen before
export function withColors(
	names: string[],
	tags: Tag[],
	colors: Map<string, string>
): NewTag[] {
	const all: NewTag[] = [...tags];
	return names.map((name) => {
		const key = tagKey(name);
		const known = all.find((tag) => tagKey(tag.name) === key);
		if (known) return known;
		const tag = { name, color: colors.get(key) ?? rarestColor(all) };
		all.push(tag);
		return tag;
	});
}
