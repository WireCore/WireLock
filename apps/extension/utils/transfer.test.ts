import { DOMParser } from 'linkedom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Folder, ReadableItem, Tag } from '../types/items';
import { parseBookmarksHtml, type ImportNode } from './bookmarksHtml';
import { folderLabel } from './items';
import { MAX_TAG_NAME, rarestColor } from './tags';
import { countBookmarks, planImport } from './transfer';

beforeAll(() => void vi.stubGlobal('DOMParser', DOMParser));
afterEach(() => vi.useRealTimers());

const mark = (url: string, more: Partial<ImportNode> = {}): ImportNode => ({
	type: 'bookmark',
	title: url,
	url,
	...more,
});
const group = (title: string, ...children: ImportNode[]): ImportNode => ({
	type: 'folder',
	title,
	children,
});
const stored = (
	id: string,
	url: string,
	vaultId = 'v',
	parentId: string | null = null
): ReadableItem => ({
	id,
	vaultId,
	parentId,
	type: 'bookmark',
	title: id,
	url,
	createdAt: 1,
});
const folder = (
	id: string,
	name: string,
	vaultId = 'v',
	parentId: string | null = null,
	createdAt = 1
): Folder => ({ id, vaultId, parentId, type: 'folder', name, createdAt });

const plan = (
	nodes: ImportNode[],
	items: ReadableItem[] = [],
	tags: Tag[] = []
) => planImport(nodes, { vaultId: 'v', items, tags }, 'Ohne Namen');
const foldersIn = (items: ReadableItem[]) =>
	items.filter((i) => i.type === 'folder').map((i) => i.name);

describe('planImport', () => {
	it('reuses folders of the same name at the same place', () => {
		const items = [
			folder('work', 'Work'),
			folder('second', 'Work', 'v', null, 2),
			folder('sub', ' Sub ', 'v', 'work'),
			// Elsewhere: in another vault, on another level
			folder('other', 'Other', 'w'),
			folder('deep', 'Deep', 'v', 'work'),
			// Shows at the top, as its folder is gone
			folder('orphan', 'Orphan', 'v', 'gone'),
		];
		const result = plan(
			[
				group(
					'Work ',
					mark('https://1.example/'),
					group('Sub', mark('https://2.example/'))
				),
				group('work', mark('https://3.example/')),
				group('Other', mark('https://4.example/')),
				group('Deep', mark('https://5.example/')),
				group('Orphan', mark('https://6.example/')),
				// The same place, twice in the file
				group('Other', mark('https://7.example/')),
			],
			items
		);
		expect(foldersIn(result.items)).toEqual(['work', 'Other', 'Deep']);
		expect(result.folders).toBe(3);
		const parents = result.items
			.filter((i) => i.type === 'bookmark')
			.map((i) => i.parentId);
		expect(parents.slice(0, 2)).toEqual(['work', 'sub']);
		expect(parents[5]).toBe('orphan');
		expect(parents[6]).toBe(parents[3]);
		expect(result.items.every((i) => i.vaultId === 'v')).toBe(true);
	});

	it('creates a folder which is empty in the file, none only for what exists', () => {
		const nodes = [
			group('Known', mark('https://known.example/')),
			group('Empty'),
			group(
				'Outer',
				mark('https://known.example/'),
				group('Inner', mark('https://known.example/')),
				group('Hollow')
			),
			group('Refused', mark('javascript:alert(1)')),
			group(' ', mark('https://new.example/')),
		];
		const result = plan(nodes, [stored('a', 'https://known.example/')]);
		expect(foldersIn(result.items)).toEqual([
			'Empty',
			'Outer',
			'Hollow',
			'Ohne Namen',
		]);
		expect(result.folders).toBe(4);
		// Everything is there: a second time nothing is left
		expect(
			plan(nodes, [
				stored('a', 'https://known.example/'),
				...result.items,
			])
		).toMatchObject({ items: [], added: 0, folders: 0 });
	});

	it('skips what any vault has already, not what is twice in the file', () => {
		const result = plan(
			[
				mark('http://www.known.example/?utm_source=x#part'),
				mark('https://elsewhere.example/'),
				mark('https://twice.example/'),
				mark('twice.example'),
			],
			[
				stored('a', 'https://known.example/'),
				stored('b', 'https://elsewhere.example/', 'w'),
			]
		);
		expect(result).toMatchObject({
			found: 4,
			added: 2,
			existing: 2,
			skipped: 0,
		});
		expect(result.items).toMatchObject([
			{ url: 'https://twice.example/' },
			{ url: 'https://twice.example/' },
		]);
		expect(new Set(result.items.map((i) => i.id)).size).toBe(2);
	});

	it('counts javascript:, data: and place: as skipped', () => {
		const result = plan([
			mark('javascript:alert(1)'),
			mark('data:text/html,x'),
			mark('PLACE:sort=8'),
			mark(''),
			{ type: 'bookmark', title: 'no address' },
			mark('https://fine.example/'),
		]);
		expect(result).toMatchObject({
			found: 6,
			added: 1,
			existing: 0,
			skipped: 5,
		});
	});

	it('finds tags by name in the vault and creates the others once', () => {
		const tag = (id: string, name: string, vaultId = 'v'): Tag => ({
			id,
			vaultId,
			name,
			color: 'red',
			createdAt: 1,
		});
		const long = 'x'.repeat(MAX_TAG_NAME);
		const result = plan(
			[
				mark('https://1.example/', { tags: ['DOKU', 'New', 'doku'] }),
				mark('https://2.example/', { tags: ['new ', 'Krypto'] }),
				mark('https://3.example/', { tags: [`${long}y`, `${long}z`] }),
				// Creates nothing
				mark('https://known.example/', { tags: ['Unused'] }),
			],
			[stored('a', 'https://known.example/')],
			[tag('t1', 'Doku'), tag('t2', 'Krypto', 'w')]
		);
		expect(result.newTags).toMatchObject([
			{ name: 'New', color: 'orange', vaultId: 'v' },
			{ name: 'Krypto', color: 'amber', vaultId: 'v' },
			{ name: long, color: 'lime', vaultId: 'v' },
		]);
		const [created, krypto, cut] = result.newTags.map((t) => t.id);
		expect(result.items).toMatchObject([
			{ tags: ['t1', created] },
			{ tags: [created, krypto] },
			{ tags: [cut] },
		]);
		expect(result.shortened).toBe(2);
	});

	it('takes over titles, notes and valid dates', () => {
		vi.useFakeTimers({ now: 2_000_000 });
		const at = (createdAt?: number) =>
			mark('https://a.example/path/', { createdAt });
		const result = plan([
			mark('https://a.example/path/', {
				title: ' ',
				note: ' Text\nmore ',
				createdAt: 1_000,
			}),
			...[undefined, NaN, Infinity, -1, 0, 2_000_001].map(at),
		]);
		expect(result.items[0]).toEqual({
			id: expect.any(String) as string,
			vaultId: 'v',
			parentId: null,
			type: 'bookmark',
			title: 'a.example/path',
			url: 'https://a.example/path/',
			note: 'Text\nmore',
			createdAt: 1_000,
		});
		for (const { createdAt } of result.items.slice(1))
			expect(createdAt).toBe(2_000_000);
	});

	it('survives broken and deep HTML', () => {
		const levels = 500;
		const deep =
			'<DL><p>' +
			Array.from(
				{ length: levels },
				(_, i) =>
					`<DT><H3>Level ${i + 1}</H3><DL><p><DT><A HREF="https://${i + 1}.example">${i + 1}</A>`
			).join('');
		const result = plan(parseBookmarksHtml(deep));
		expect(result).toMatchObject({ added: levels, folders: levels });
		const depths = result.items
			.filter((i) => i.type === 'folder')
			.map((i) => folderLabel(result.items, i.id).split(' / ').length);
		expect(depths.slice(0, 50)).toEqual(
			depths.slice(0, 50).sort((a, b) => a - b)
		);
		expect(Math.max(...depths)).toBe(50);
		expect(depths.slice(50).every((depth) => depth === 50)).toBe(true);
		// Every bookmark is in the folder which had it
		const names = new Map(
			result.items.map((i) => [i.id, i.type === 'folder' ? i.name : ''])
		);
		for (const item of result.items)
			if (item.type === 'bookmark')
				expect(names.get(item.parentId!)).toBe(`Level ${item.title}`);
	});

	it('plans 5,000 bookmarks under 1 s', () => {
		const many = (from: number) =>
			Array.from({ length: 100 }, (_, f) =>
				group(
					`Folder ${f}`,
					...Array.from({ length: 50 }, (_, i) =>
						mark(`https://${from + f * 50 + i}.example/`, {
							tags: [`Tag ${i}`],
						})
					)
				)
			);
		const there = plan(many(0));
		const start = performance.now();
		const result = plan(many(2_500), there.items, there.newTags);
		expect(performance.now() - start).toBeLessThan(1_000);
		expect(result).toMatchObject({
			found: 5_000,
			added: 2_500,
			existing: 2_500,
			folders: 0,
			newTags: [],
		});
	});

	it('gives new tags the colours of the form, 5,000 under 1 s', () => {
		const tagged = (n: number) =>
			Array.from({ length: n }, (_, i) =>
				mark(`https://${i}.example/`, { tags: [`Tag ${i}`] })
			);
		const there = ['red', 'red', 'lime', 'mauve', 'pink'].map(
			(color, i): Tag => ({
				id: `t${i}`,
				vaultId: i === 4 ? 'other' : 'v',
				name: `There ${i}`,
				color,
				createdAt: 1,
			})
		);
		const all = there.filter((tag) => tag.vaultId === 'v');
		const { newTags } = plan(tagged(40), [], there);
		expect(newTags).toHaveLength(40);
		for (const tag of newTags) {
			expect(tag.color).toBe(rarestColor(all));
			all.push(tag);
		}

		const many = tagged(5_000);
		const start = performance.now();
		expect(plan(many).newTags).toHaveLength(5_000);
		expect(performance.now() - start).toBeLessThan(1_000);
	});

	it('counts the bookmarks of a folder with everything inside', () => {
		expect(
			countBookmarks(
				group('a', mark('x'), group('b', mark('y'), mark('z')))
			)
		).toBe(3);
	});
});
