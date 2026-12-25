import type { BookmarkContent, ItemContent } from '@wirelock/core';
import { describe, expect, it } from 'vitest';
import {
	chooseSide,
	compareEntries,
	mergeContent,
	mergeEntry,
	type Entry,
} from '../src/index.ts';

const base: BookmarkContent = {
	type: 'bookmark',
	title: 'title',
	url: 'https://example.com',
	note: 'note',
	parentId: null,
	tags: ['a', 'b'],
	createdAt: 1,
};
const changed = (by: Record<string, unknown>) =>
	({ ...base, ...by }) as unknown as ItemContent;

describe('mergeContent', () => {
	it('takes what only one side has changed', () => {
		const mine = changed({ title: 'mine' });
		const theirs = changed({ note: 'theirs' });
		expect(mergeContent(base, mine, theirs)).toEqual({
			merged: changed({ title: 'mine', note: 'theirs' }),
			conflicts: [],
		});
	});

	it('has no conflict if both have made the same change', () => {
		const same = changed({ title: 'same' });
		expect(mergeContent(base, same, { ...same })).toEqual({
			merged: same,
			conflicts: [],
		});
	});

	it('reports each field both have changed, and shows the own one', () => {
		const mine = changed({ title: 'mine', url: 'https://a.example' });
		const theirs = changed({ title: 'theirs', url: 'https://b.example' });
		expect(mergeContent(base, mine, theirs)).toEqual({
			merged: mine,
			conflicts: ['title', 'url'],
		});
	});

	it('merges the content of a note and the name and colour of a tag', () => {
		const note = (content: string) =>
			({ ...base, type: 'note', content }) as unknown as ItemContent;
		expect(
			mergeContent(note('old'), note('mine'), note('theirs')).conflicts
		).toEqual(['content']);
		const tag = (name: string, color: string) =>
			({ type: 'tag', name, color }) as unknown as ItemContent;
		expect(
			mergeContent(tag('a', 'red'), tag('b', 'red'), tag('a', 'blue'))
		).toEqual({ merged: tag('b', 'blue'), conflicts: [] });
		expect(
			mergeContent(tag('a', 'red'), tag('b', 'pink'), tag('c', 'blue'))
				.conflicts
		).toEqual(['name', 'color']);
	});

	it('takes a field away which one side has removed', () => {
		const mine = changed({ note: undefined });
		const { merged } = mergeContent(base, mine, base);
		expect(merged).not.toHaveProperty('note');
		const other = mergeContent(base, base, mine);
		expect(other.merged).not.toHaveProperty('note');
	});

	it.each([
		['added on both sides', ['a', 'b', 'c'], ['a', 'b', 'd'], 'abcd'],
		['removed on both sides', ['b'], ['a'], ''],
		['removed here, added there', ['a'], ['a', 'b', 'c'], 'ac'],
		['added here, removed there', ['a', 'b', 'c'], ['b'], 'bc'],
	])('merges tags %s', (_, mine, theirs, expected) => {
		const { merged, conflicts } = mergeContent(
			base,
			changed({ tags: mine }),
			changed({ tags: theirs })
		);
		const { tags = [] } = merged as BookmarkContent;
		expect([...tags].sort().join('')).toBe(expected);
		expect(conflicts).toEqual([]);
	});

	it('keeps the tags of both sides without a common state', () => {
		const { merged } = mergeContent(
			null,
			changed({ tags: ['a'] }),
			changed({ tags: ['b'] })
		);
		expect((merged as BookmarkContent).tags).toEqual(['a', 'b']);
	});

	it('keeps fields of a newer version', () => {
		const old = changed({ stars: 1, plan: { a: 1, b: 2 } });
		const mine = changed({ stars: 1, plan: { b: 2, a: 1 }, mine: true });
		const theirs = changed({ stars: 5, plan: { a: 1, b: 3 }, theirs: 1 });
		expect(mergeContent(old, mine, theirs)).toEqual({
			merged: changed({
				stars: 5,
				plan: { a: 1, b: 3 },
				mine: true,
				theirs: 1,
			}),
			conflicts: [],
		});
	});

	// Rule 25
	it('reports unknown fields which both have changed', () => {
		const old = changed({ stars: 1, plan: 1 });
		const mine = changed({ stars: 2, plan: 2 });
		const theirs = changed({ stars: 3, plan: 3 });
		expect(mergeContent(old, mine, theirs)).toEqual({
			merged: mine,
			conflicts: ['other'],
		});
		const removed = changed({ stars: 1 });
		expect(mergeContent(old, removed, theirs)).toEqual({
			merged: changed({ stars: 3, plan: 3 }),
			conflicts: ['other'],
		});
		// Known, and nobody has to choose
		expect(
			mergeContent(null, changed({}), changed({ keep: true }))
		).toEqual({ merged: changed({ keep: true }), conflicts: [] });
	});

	it('takes empty and missing for the same', () => {
		const none = changed({ note: undefined, tags: undefined });
		const empty = changed({ note: '', tags: [] });
		for (const [mine, theirs] of [
			[none, empty],
			[empty, none],
		] as const) {
			expect(mergeContent(null, mine, theirs).conflicts).toEqual([]);
			expect(mergeContent(base, mine, theirs).conflicts).toEqual([]);
			expect(
				mergeEntry(
					null,
					undefined,
					{ v: 'v', content: mine },
					{ v: 'v', content: theirs }
				).from
			).toBe('theirs');
		}
		const edited = changed({ note: 'mine', tags: undefined });
		expect(mergeContent(none, edited, empty)).toEqual({
			merged: changed({ note: 'mine', tags: undefined }),
			conflicts: [],
		});
	});

	it('has a conflict about the folder only if both have moved it', () => {
		const mine = changed({ parentId: 'x' });
		expect(mergeContent(base, mine, base)).toEqual({
			merged: mine,
			conflicts: [],
		});
		expect(mergeContent(base, base, mine).merged).toEqual(mine);
		expect(mergeContent(base, mine, { ...mine }).conflicts).toEqual([]);
		const theirs = changed({ parentId: 'y' });
		expect(mergeContent(base, mine, theirs).conflicts).toEqual([
			'parentId',
		]);
	});

	it('reports every difference without a common state', () => {
		const mine = changed({ title: 'mine', note: undefined });
		expect(mergeContent(null, mine, base).conflicts.sort()).toEqual([
			'note',
			'title',
		]);
		// Two devices with the same backup
		expect(mergeContent(null, base, { ...base }).conflicts).toEqual([]);
	});
});

describe('mergeEntry', () => {
	const entry = (
		by: Record<string, unknown> = {},
		v = 'one',
		t?: number
	): Entry => ({ v, content: changed(by), ...(t !== undefined && { t }) });

	it('names the side which is the result already', () => {
		const mine = entry({ title: 'mine' });
		expect(mergeEntry(entry(), undefined, mine, entry()).from).toBe('mine');
		expect(mergeEntry(entry(), undefined, entry(), mine).from).toBe(
			'theirs'
		);
		const other = entry({ note: 'theirs' });
		expect(mergeEntry(entry(), undefined, mine, other)).not.toHaveProperty(
			'from'
		);
	});

	it('is no conflict if two devices have restored the same backup', () => {
		expect(mergeEntry(null, undefined, entry(), entry())).toEqual({
			merged: entry(),
			conflicts: [],
			from: 'theirs',
		});
	});

	// Sent "one", changed again since: the other device can have seen "one"
	it('counts what was changed since it was sent', () => {
		const sent = entry({ title: 'one' });
		const back = entry({ title: 'title' });
		// Without `sent`, the way back to the old title would be lost
		const overOne = entry({ title: 'one', note: 'theirs' });
		expect(mergeEntry(entry(), sent, back, overOne)).toMatchObject({
			merged: entry({ note: 'theirs' }),
			conflicts: [],
		});
		// It never arrived: the change here is not lost either
		const overBase = entry({ note: 'theirs' });
		expect(mergeEntry(entry(), sent, sent, overBase)).toMatchObject({
			merged: entry({ title: 'one', note: 'theirs' }),
			conflicts: [],
		});
		const both = entry({ title: 'theirs' });
		expect(mergeEntry(entry(), sent, sent, both).conflicts).toEqual([
			'title',
		]);
	});

	it('puts tags back which were taken away after they were sent', () => {
		const sent = entry({ tags: ['a', 'b', 'c'] });
		const mine = entry({ tags: ['a', 'b'] });
		const { merged } = mergeEntry(entry(), sent, mine, sent);
		expect((merged.content as BookmarkContent).tags).toEqual(['a', 'b']);
	});

	it('takes vault, folder and tags from the side that has moved it', () => {
		const moved = entry({ parentId: 'folder', tags: ['x'] }, 'two');
		const edited = entry({ title: 'new', tags: ['a', 'b', 'c'] });
		const expected = {
			merged: entry(
				{ title: 'new', parentId: 'folder', tags: ['x'] },
				'two'
			),
			conflicts: [],
		};
		expect(mergeEntry(entry(), undefined, edited, moved)).toEqual(expected);
		expect(mergeEntry(entry(), undefined, moved, edited)).toEqual(expected);
		// Without tags there, those of the old vault do not come along
		const bare = entry({ parentId: null, tags: undefined }, 'two');
		expect(
			mergeEntry(entry(), undefined, edited, bare).merged.content
		).not.toHaveProperty('tags');
	});

	it('reports a move into different places', () => {
		const two = entry({ parentId: 'x' }, 'two');
		const three = entry({ parentId: 'y' }, 'three');
		expect(mergeEntry(entry(), undefined, two, three)).toMatchObject({
			merged: { v: 'two', content: { parentId: 'x' } },
			conflicts: ['vault'],
		});
		// One of them stayed in the vault, but in another folder
		const folder = entry({ parentId: 'z' });
		expect(mergeEntry(entry(), undefined, folder, two).conflicts).toEqual([
			'vault',
		]);
		expect(mergeEntry(null, undefined, entry(), two).conflicts).toEqual([
			'vault',
		]);
	});

	it('has it in the trash only if both sides do', () => {
		const at = (t?: number) => entry({}, 'one', t);
		const merged = (mine?: number, theirs?: number) =>
			mergeEntry(at(1), undefined, at(mine), at(theirs)).merged;
		expect(merged(5, 7).t).toBe(7);
		expect(merged(5)).not.toHaveProperty('t');
		expect(merged(undefined, 7)).not.toHaveProperty('t');
	});
});

describe('chooseSide', () => {
	const entry = (by: Record<string, unknown> = {}, v = 'one'): Entry => ({
		v,
		content: changed(by),
	});
	const choose = (
		side: 'mine' | 'theirs',
		mine: Entry,
		theirs: Entry,
		base: Entry | null = entry()
	) =>
		chooseSide(mergeEntry(base, undefined, mine, theirs), {
			mine,
			theirs,
			side,
		});

	it('takes only what was in conflict from the side', () => {
		const mine = entry({ title: 'mine', url: 'https://mine.example' });
		const theirs = entry({ title: 'theirs', note: 'theirs' });
		expect(choose('theirs', mine, theirs)).toEqual({
			entry: entry({
				title: 'theirs',
				url: 'https://mine.example',
				note: 'theirs',
			}),
		});
		expect(choose('mine', mine, theirs).entry).toEqual(
			entry({
				title: 'mine',
				url: 'https://mine.example',
				note: 'theirs',
			})
		);
	});

	it('keeps the tags of both if nobody knows what was before', () => {
		const mine = entry({ title: 'mine', tags: ['a', 'here'] });
		const theirs = entry({ title: 'theirs', tags: ['a', 'there'] });
		for (const side of ['mine', 'theirs'] as const)
			expect(choose(side, mine, theirs, null).entry).toEqual(
				entry({ title: side, tags: ['a', 'here', 'there'] })
			);
	});

	it('names the side which is the result', () => {
		const mine = entry({ title: 'mine' });
		const theirs = entry({ title: 'theirs' });
		expect(choose('mine', mine, theirs).from).toBe('mine');
		expect(choose('theirs', mine, theirs).from).toBe('theirs');
	});

	it('takes what it does not know as a whole, and drops none of it', () => {
		const mine = entry({ x: 1, y: 1, own: 1 });
		const theirs = entry({ x: 2, y: 2, z: 2 });
		const base = entry({ x: 0, y: 1, own: 1 });
		// `y` was changed there only, `z` is only there
		expect(choose('mine', mine, theirs, base).entry).toEqual(
			entry({ x: 1, y: 2, z: 2 })
		);
		expect(choose('theirs', mine, theirs, base).entry).toEqual(
			entry({ x: 2, y: 2, z: 2 })
		);
	});

	it('takes folder and tags with the vault', () => {
		const mine = entry({ parentId: 'f', tags: ['m'], note: 'mine' }, 'two');
		const theirs = entry({ parentId: 'g', tags: ['t'] }, 'three');
		expect(choose('theirs', mine, theirs).entry).toEqual(
			entry({ parentId: 'g', tags: ['t'], note: 'mine' }, 'three')
		);
		expect(choose('mine', mine, theirs)).toMatchObject({
			entry: mine,
			from: 'mine',
		});
	});

	it('takes each conflict from the side chosen for it', () => {
		const mine = entry({ title: 'mine', url: 'https://mine.example' });
		const theirs = entry({ title: 'theirs', url: 'https://t.example' });
		const merge = mergeEntry(entry(), undefined, mine, theirs);
		const by = (title: 'mine' | 'theirs', url: 'mine' | 'theirs') =>
			chooseSide(merge, {
				mine,
				theirs,
				side: (name) => (name === 'title' ? title : url),
			});
		expect(by('mine', 'theirs')).toEqual({
			entry: entry({ title: 'mine', url: 'https://t.example' }),
		});
		expect(by('theirs', 'theirs').from).toBe('theirs');
	});
});

// Two copies which no sync has ever connected
describe('compareEntries', () => {
	const entry = (by: Record<string, unknown>, t?: number): Entry => ({
		v: 'one',
		...(t !== undefined && { t }),
		content: changed(by),
	});

	it('leaves the tags and the trash to the user too', () => {
		const mine = entry({ tags: ['here'] });
		const theirs = entry({ tags: ['there'] }, 5);
		const merge = compareEntries(mine, theirs);
		expect(merge.conflicts).toEqual(['tags', 'trash']);
		expect(chooseSide(merge, { mine, theirs, side: 'mine' })).toEqual({
			entry: mine,
			from: 'mine',
		});
		expect(chooseSide(merge, { mine, theirs, side: 'theirs' })).toEqual({
			entry: theirs,
			from: 'theirs',
		});
		expect(
			chooseSide(merge, {
				mine,
				theirs,
				side: (name) => (name === 'tags' ? 'mine' : 'theirs'),
			})
		).toEqual({ entry: entry({ tags: ['here'] }, 5) });
	});

	it('names the side which has the entry in the trash, or not', () => {
		const mine = entry({});
		const theirs = entry({}, 5);
		const merge = compareEntries(mine, theirs);
		for (const side of ['mine', 'theirs'] as const)
			expect(chooseSide(merge, { mine, theirs, side })).toEqual({
				entry: side === 'mine' ? mine : theirs,
				from: side,
			});
	});

	it('does not ask for the order of the tags, nor beside the vault', () => {
		expect(
			compareEntries(
				entry({ tags: ['a', 'b'] }),
				entry({ tags: ['b', 'a'] })
			).conflicts
		).toEqual([]);
		const moved = { ...entry({ tags: ['x'] }), v: 'two' };
		expect(compareEntries(entry({}), moved).conflicts).toEqual(['vault']);
	});
});
