import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DOMParser } from 'linkedom';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ReadableItem, Tag, Vault } from '../types/items';
import {
	parseBookmarksHtml,
	toBookmarksHtml,
	type ImportNode,
} from './bookmarksHtml';
import { planImport } from './transfer';

// Nothing in Node reads HTML. How a browser repairs broken files is tested in
// e2e/transfer.spec.ts
beforeAll(() => void vi.stubGlobal('DOMParser', DOMParser));

const fixture = (name: string) =>
	readFile(
		resolve(import.meta.dirname, `../test/fixtures/${name}-bookmarks.html`),
		'utf8'
	);

const vault = (id: string): Vault => ({ id, name: `Tresor <${id}>`, size: 0 });
const place = { vaultId: 'v', parentId: null };
const tag = (id: string, name: string): Tag => ({
	id,
	name,
	vaultId: 'v',
	color: 'red',
	createdAt: 1,
});

// Without the ids, which differ, as paths; the tags by name
function readableForm(items: ReadableItem[], tags: Tag[]) {
	const path = (id: string | null): string => {
		const folder = items.find((i) => i.id === id);
		return folder?.type === 'folder'
			? `${path(folder.parentId)}/${folder.name}`
			: '';
	};
	return items
		.map((item) => ({
			...item,
			id: undefined,
			parentId: path(item.parentId),
			createdAt: Math.floor(item.createdAt / 1000),
			...(item.type !== 'folder' && {
				tags: item.tags?.map(
					(id) => tags.find((t) => t.id === id)?.name
				),
			}),
		}))
		.sort((a, b) => a.createdAt - b.createdAt);
}

describe('bookmarks as HTML', () => {
	it('reads what Chrome and Firefox export', async () => {
		expect(parseBookmarksHtml(await fixture('chrome'))).toEqual([
			{
				type: 'folder',
				title: 'Lesezeichenleiste',
				createdAt: 1_700_000_000_000,
				children: [
					{
						type: 'bookmark',
						title: 'Example & Co',
						url: 'https://example.com/',
						createdAt: 1_700_000_100_000,
					},
					{
						type: 'folder',
						title: 'Arbeit',
						createdAt: 1_700_000_200_000,
						children: [
							{
								type: 'bookmark',
								title: 'Wiki für Müller',
								url: 'https://work.example/wiki?a=1&b=2',
								createdAt: 1_700_000_300_000,
							},
							{
								type: 'bookmark',
								title: 'Bookmarklet',
								url: 'javascript:alert(1)',
								createdAt: 1_700_000_400_000,
							},
						],
					},
					{
						type: 'folder',
						title: 'Leer',
						createdAt: 1_700_000_500_000,
						children: [],
					},
					{
						type: 'bookmark',
						title: '',
						url: 'https://after.example/',
						createdAt: 1_700_000_600_000,
					},
				],
			},
			{
				type: 'bookmark',
				title: 'Weitere',
				url: 'https://other.example/',
				createdAt: 1_700_000_700_000,
			},
		]);
		expect(parseBookmarksHtml(await fixture('firefox'))).toEqual([
			{
				type: 'bookmark',
				title: 'Menü',
				url: 'https://menu.example/',
				note: 'Erste Zeile\nzweite <Zeile>',
				tags: ['Doku', 'Web Crypto'],
				createdAt: 1_700_000_100_000,
			},
			{
				type: 'bookmark',
				title: 'Zuletzt besucht',
				url: 'place:sort=8&maxResults=10',
				createdAt: 1_700_000_300_000,
			},
			{
				type: 'folder',
				title: 'Lesezeichen-Symbolleiste',
				createdAt: 1_700_000_400_000,
				children: [
					{
						type: 'bookmark',
						title: 'Leiste',
						url: 'https://toolbar.example/',
						createdAt: 1_700_000_500_000,
					},
				],
			},
			{
				type: 'folder',
				title: 'Weitere Lesezeichen',
				createdAt: 1_700_000_600_000,
				children: [
					{
						type: 'bookmark',
						title: 'Lose',
						url: 'https://unfiled.example/',
						tags: ['doku'],
						createdAt: 1_700_000_700_000,
					},
				],
			},
		]);
	});

	it('finds no bookmarks in other files', () => {
		for (const text of [
			'',
			'{"wirelock":"backup"}',
			'<html><body><a href="https://example.com">A page</a></body></html>',
		])
			expect(parseBookmarksHtml(text)).toEqual([]);
	});

	it('export and import give the same data', () => {
		const tags = [
			tag('t1', 'Berlin, Mitte'),
			tag('t2', 'Über "uns" & <mich>'),
			tag('t3', 'Doku'),
		];
		const items: ReadableItem[] = [
			{
				...place,
				id: 'f',
				type: 'folder',
				name: 'Küche <&"\'> 🍳',
				createdAt: 1_600_000_000_123,
			},
			{
				...place,
				id: 'g',
				type: 'folder',
				name: 'Unterordner',
				parentId: 'f',
				createdAt: 1_600_000_001_000,
			},
			{
				...place,
				id: 'h',
				type: 'folder',
				name: 'Leer',
				parentId: 'g',
				createdAt: 1_600_000_002_000,
			},
			{
				...place,
				id: 'a',
				type: 'bookmark',
				title: 'Titel mit <&"</A> 😀 &amp; ümläut',
				url: 'https://example.com/?a=1&b=%22',
				note: 'Zeile eins\n\n  Zeile <DT> zwei\n</DL>',
				tags: ['t1', 't2'],
				parentId: 'g',
				createdAt: 1_600_000_003_999,
			},
			{
				...place,
				id: 'b',
				type: 'bookmark',
				title: 'Lose',
				url: 'https://example.org/',
				note: undefined,
				tags: ['t3'],
				createdAt: 1_600_000_004_000,
			},
		];
		const html = toBookmarksHtml([vault('v')], items, tags);
		const plan = planImport(
			parseBookmarksHtml(html),
			{ vaultId: 'v', items: [], tags: [] },
			'?'
		);
		expect(plan).toMatchObject({ found: 2, added: 2, folders: 3 });
		expect(readableForm(plan.items, plan.newTags)).toEqual(
			readableForm(items, tags)
		);
		// Other browsers split at every comma
		expect(html).toContain(' TAGS="Berlin Mitte,Über &quot;uns&quot;');
		expect(html).toContain(' TAGS="Doku">');
	});

	it('writes a folder for each of several vaults, and no notes', () => {
		const html = toBookmarksHtml(
			[vault('v'), vault('w')],
			[
				{
					...place,
					id: 'a',
					type: 'bookmark',
					title: 'A',
					url: 'https://a.example/',
					createdAt: 1,
				},
				{
					...place,
					id: 'n',
					type: 'note',
					content: 'A secret note',
					createdAt: 1,
				},
				{
					id: 'b',
					vaultId: 'w',
					parentId: null,
					type: 'bookmark',
					title: 'B',
					url: 'https://b.example/',
					createdAt: 1,
				},
			],
			[]
		);
		const names = (nodes: ImportNode[]): unknown[] =>
			nodes.map((n) =>
				n.children ? [n.title, ...names(n.children)] : n.title
			);
		expect(names(parseBookmarksHtml(html))).toEqual([
			['Tresor <v>', 'A'],
			['Tresor <w>', 'B'],
		]);
		expect(html).not.toContain('A secret note');
	});

	// Somebody else can have put it into a shared vault with a client of their own
	it('leaves out addresses which would run script', () => {
		const urls = [
			'javascript:alert(1)',
			' JavaScript:alert(1)',
			'java\tscript:alert(1)',
			'data:text/html,x',
			'https://a.example/',
		];
		const html = toBookmarksHtml(
			[vault('v')],
			urls.map((url, n) => ({
				...place,
				id: `${n}`,
				type: 'bookmark',
				title: `Title ${n}`,
				url,
				note: `Note ${n}`,
				createdAt: 1,
			})),
			[]
		);
		expect(parseBookmarksHtml(html)).toMatchObject([
			{ title: 'Title 4', url: 'https://a.example/', note: 'Note 4' },
		]);
		expect(html).not.toMatch(/script|data:|Title [0-3]|Note [0-3]/i);
	});

	it('writes every folder of a cycle once', () => {
		const folder = (id: string, parentId: string): ReadableItem => ({
			id,
			vaultId: 'v',
			parentId,
			type: 'folder',
			name: `folder ${id}`,
			createdAt: 1,
		});
		const html = toBookmarksHtml(
			[vault('v')],
			[folder('a', 'b'), folder('b', 'a'), folder('c', 'gone')],
			[]
		);
		for (const id of ['a', 'b', 'c'])
			expect(html.split(`folder ${id}<`)).toHaveLength(2);
	});

	it('does not trust its own attribute for tags', () => {
		const tagsOf = (attribute: string) =>
			parseBookmarksHtml(
				`<DL><DT><A HREF="https://a.example" TAGS="x, ,y" WIRELOCK_TAGS='${attribute}'>A</A></DL>`
			)[0].tags;
		expect(tagsOf('["a, b", ""]')).toEqual(['a, b']);
		for (const bad of ['', '{', '{"a":1}', '[1]', 'null'])
			expect(tagsOf(bad)).toEqual(['x', 'y']);
	});
});
