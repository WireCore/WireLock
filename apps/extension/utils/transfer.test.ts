import { DOMParser } from 'linkedom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
	MAX_TIME,
	type BackupContent,
	type BackupItem,
	type BookmarkContent,
	type ItemContent,
	type NoteContent,
} from '@wirelock/core';
import type { Folder, ReadableItem, Tag, Trashed } from '../types/items';
import { parseBookmarksHtml, type ImportNode } from './bookmarksHtml';
import { MAX_VAULT_NAME, folderLabel } from './items';
import { MAX_TAG_NAME, rarestColor } from './tags';
import {
	countBookmarks,
	planImport,
	planRestore,
	type OnDuplicate,
} from './transfer';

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

describe('planRestore', () => {
	const NOW = 100 * 86_400_000;
	const DAY = 86_400_000;
	// Ids of the form `randomId` gives, readable in a failure
	const id = (name: string) => name.padEnd(21, '_') + 'A';
	const V = id('vault');
	const [F, G, B, N, T] = ['f', 'g', 'b', 'n', 't'].map(id);

	const item = (
		name: string,
		content: Partial<ItemContent> & { type: ItemContent['type'] },
		t?: number
	): BackupItem => ({
		id: name,
		content: { parentId: null, createdAt: 1, ...content } as ItemContent,
		...(t !== undefined && { t }),
	});
	const dir = (
		name: string,
		parentId: string | null = null,
		t?: number,
		title = name
	) => item(name, { type: 'folder', name: title, parentId }, t);
	const link = (
		name: string,
		url: string,
		more: Partial<BookmarkContent> = {},
		t?: number
	) => item(name, { type: 'bookmark', title: name, url, ...more }, t);
	const text = (name: string, more: Partial<NoteContent> = {}, t?: number) =>
		item(name, { type: 'note', content: name, ...more }, t);
	const label = (name: string, title: string, color = 'red') =>
		item(name, { type: 'tag', name: title, color });
	const one = (...items: BackupItem[]): BackupContent => ({
		vaults: [{ id: V, name: 'Privat', items }],
	});

	type Current = Parameters<typeof planRestore>[1];
	const EMPTY: Current = {
		vaults: [],
		items: [],
		trash: [],
		tags: [],
		takenIds: new Set(),
	};
	// The store with `content` in it, in vaults of the same ids
	function holding(content: BackupContent): Current {
		const all = content.vaults.flatMap((vault) =>
			vault.items.map(({ id, content, t }) => ({
				...content,
				id,
				vaultId: vault.id,
				...(t !== undefined && { deletedAt: t }),
			}))
		);
		return {
			vaults: content.vaults.map(({ id, name }) => ({
				id,
				name,
				size: 0,
			})),
			items: all.filter(
				(i) => i.type !== 'tag' && !('deletedAt' in i)
			) as ReadableItem[],
			trash: all.filter((i) => 'deletedAt' in i) as Trashed[],
			tags: all.flatMap((i) =>
				i.type === 'tag'
					? {
							id: i.id,
							vaultId: i.vaultId,
							name: i.name,
							color: i.color,
							createdAt: i.createdAt,
						}
					: []
			),
			takenIds: new Set([
				...content.vaults.map((vault) => vault.id),
				...all.map((i) => i.id),
			]),
		};
	}
	const run = (
		content: BackupContent,
		current: Current = EMPTY,
		mode: OnDuplicate = 'keep'
	) => planRestore(content, current, mode, NOW);
	const NOTHING = { vaults: [], items: [], trash: [], tags: [] };
	const MODES = ['keep', 'both', 'replace'] as const;

	const full = (): BackupContent => ({
		vaults: [
			{
				id: V,
				name: 'Privat',
				items: [
					// Not in the order of the tree
					link(B, 'https://b.example/', {
						parentId: G,
						note: 'Text',
						tags: [T],
					}),
					dir(G, F),
					dir(F),
					text(N, { title: 'Titel', tags: [] }),
					label(T, 'Doku', 'mauve'),
					dir(id('gone'), F, NOW - DAY),
					link(
						id('inside'),
						'https://c.example/',
						{ parentId: id('gone') },
						NOW - DAY
					),
				],
			},
			{ id: id('work'), name: 'Arbeit', items: [text(id('other'))] },
			{ id: id('none'), name: 'Leer', items: [] },
		],
	});

	it.each(MODES)('restores everything into an empty store: %s', (mode) => {
		const content = full();
		const plan = run(content, EMPTY, mode);
		const all = holding(content);
		const byId = (a: { id: string }, b: { id: string }) =>
			a.id < b.id ? -1 : 1;
		expect(plan.vaults).toEqual(
			content.vaults.map(({ id, name }) => ({ id, name }))
		);
		expect(plan.items.sort(byId)).toEqual(all.items.sort(byId));
		expect(plan.trash.sort(byId)).toEqual(all.trash.sort(byId));
		expect(plan.tags).toEqual(all.tags);
		// Folders and tags are not counted
		expect(plan).toMatchObject({
			added: 4,
			replaced: 0,
			kept: 0,
			skipped: 0,
		});
	});

	it.each(['keep', 'replace'] as const)(
		'changes nothing in the same store: %s',
		(mode) => {
			expect(run(full(), holding(full()), mode)).toEqual({
				...NOTHING,
				added: 0,
				replaced: 0,
				kept: 4,
				skipped: 0,
			});
		}
	);

	it('keeps both under new ids, with one tree of folders and tags', () => {
		const plan = run(full(), holding(full()), 'both');
		expect(plan).toMatchObject({
			vaults: [],
			tags: [],
			added: 4,
			replaced: 0,
			kept: 0,
		});
		const ids = [...plan.items, ...plan.trash].map((i) => i.id);
		for (const { items } of full().vaults)
			for (const { id } of items) expect(ids).not.toContain(id);
		expect(plan.items).toHaveLength(3);
		expect(plan.items.find((i) => i.type === 'bookmark')).toMatchObject({
			parentId: G,
			tags: [T],
			note: 'Text',
		});
		// What was deleted together stays together
		const [gone, inside] = plan.trash;
		expect(gone).toMatchObject({ type: 'folder', parentId: F });
		expect(inside).toMatchObject({
			parentId: gone.id,
			deletedAt: gone.deletedAt,
		});
	});

	it('points to the new ids of what gets one', () => {
		// Another account has them all
		const content = full();
		const taken = holding(content).takenIds;
		const plan = run(content, { ...EMPTY, takenIds: taken });
		const { vaults, items, trash, tags } = plan;
		expect(vaults).toHaveLength(3);
		for (const { id } of [...vaults, ...items, ...trash, ...tags])
			expect(taken).not.toContain(id);
		const named = (name: string) =>
			items.find((i) => i.type === 'folder' && i.name === name)!;
		expect(named(G).parentId).toBe(named(F).id);
		expect(items.find((i) => i.type === 'bookmark')).toMatchObject({
			vaultId: vaults[0].id,
			parentId: named(G).id,
			tags: [tags[0].id],
		});
		expect(trash[1].parentId).toBe(trash[0].id);
		expect(trash[0].parentId).toBe(named(F).id);
	});

	it('replaces the content and keeps the id', () => {
		const other = id('mine');
		const current = holding(
			one(
				dir(F),
				dir(G),
				link(B, 'https://moved.example/', { parentId: G }),
				link(other, 'http://www.same.example', { note: 'Weg' })
			)
		);
		const content = one(
			dir(F, null, undefined, 'Umbenannt'),
			link(B, 'https://b.example/', { parentId: F }),
			link(id('new'), 'https://same.example/')
		);
		const plan = run(content, current, 'replace');
		expect(plan).toMatchObject({ added: 0, replaced: 2, kept: 0 });
		expect(plan.items).toEqual([
			expect.objectContaining({ id: F, name: 'Umbenannt' }),
			expect.objectContaining({
				id: B,
				url: 'https://b.example/',
				parentId: F,
			}),
			{
				id: other,
				vaultId: V,
				type: 'bookmark',
				title: id('new'),
				url: 'https://same.example/',
				parentId: null,
				createdAt: 1,
			},
		]);
		expect(run(content, current)).toMatchObject({
			...NOTHING,
			kept: 2,
		});
	});

	it.each(['keep', 'replace'] as const)(
		'leaves entries alone which name a missing tag or folder: %s',
		(mode) => {
			const lost = id('lost');
			const content = one(
				label(T, 'Doku'),
				text(N, { tags: [lost, T] }),
				link(B, 'https://b.example/', { parentId: lost, tags: [lost] }),
				dir(F, lost)
			);
			expect(run(content, holding(content), mode)).toEqual({
				...NOTHING,
				added: 0,
				replaced: 0,
				kept: 2,
				skipped: 0,
			});
			// Only the store misses them: what comes back is what they name
			const current = holding(content);
			const back = one(
				label(lost, 'Wieder da'),
				label(T, 'Doku'),
				text(N, { tags: [lost, T] })
			);
			expect(run(back, current, mode)).toMatchObject({
				items: [],
				tags: [{ id: lost }],
				kept: 1,
			});
		}
	);

	it('restores that two entries are kept', () => {
		const content = one(
			link(B, 'https://b.example/', { keep: true }),
			link(id('two'), 'https://b.example/', { keep: true })
		);
		expect(run(content).items).toMatchObject([
			{ id: B, keep: true },
			{ id: id('two'), keep: true },
		]);
		expect(run(content, holding(content), 'replace')).toMatchObject({
			items: [],
			kept: 2,
		});
	});

	it('takes an empty list of tags for none', () => {
		const none = one(link(B, 'https://b.example/'), text(N));
		const empty = one(
			link(B, 'https://b.example/', { tags: [] }),
			text(N, { tags: [] })
		);
		for (const [content, there] of [
			[none, empty],
			[empty, none],
		])
			expect(run(content, holding(there), 'replace')).toMatchObject({
				items: [],
				replaced: 0,
				kept: 2,
			});
	});

	it('replaces an entry which has a tag more or another folder', () => {
		const content = one(label(T, 'Doku'), dir(F), text(N));
		const current = holding(
			one(label(T, 'Doku'), dir(F), text(N, { parentId: F, tags: [T] }))
		);
		expect(run(content, current, 'replace')).toMatchObject({
			replaced: 1,
			items: [{ id: N, parentId: null }],
		});
	});

	it('replaces no entry twice', () => {
		const current = holding(one(link(B, 'https://a.example/')));
		const content = one(
			link(id('one'), 'https://a.example/'),
			link(id('two'), 'https://a.example/', { note: 'x' })
		);
		const plan = run(content, current, 'replace');
		expect(plan.items.map((i) => i.id)).toEqual([B, id('two')]);
		expect(plan).toMatchObject({ added: 1, replaced: 1 });
		// The one of the same id first
		const own = one(
			link(id('one'), 'https://a.example/'),
			link(B, 'https://a.example/', { note: 'x' })
		);
		expect(run(own, current, 'replace').items).toMatchObject([
			{ id: id('one') },
			{ id: B, note: 'x' },
		]);
	});

	it('compares addresses only within the vault', () => {
		const current = holding({
			vaults: [
				{ id: V, name: 'Privat', items: [] },
				{
					id: id('work'),
					name: 'Arbeit',
					items: [link(id('there'), 'https://b.example/')],
				},
			],
		});
		expect(run(one(link(B, 'https://b.example/')), current)).toMatchObject({
			added: 1,
			kept: 0,
			items: [{ id: B, vaultId: V }],
		});
	});

	it('leaves entries where they went into another vault', () => {
		const work = id('work');
		const current = holding({
			vaults: [
				{ id: V, name: 'Privat', items: [label(T, 'Doku')] },
				{
					id: work,
					name: 'Arbeit',
					items: [
						dir(F),
						link(B, 'https://b.example/', { parentId: F }),
					],
				},
			],
		});
		const content = one(
			label(T, 'Doku'),
			dir(F),
			link(B, 'https://b.example/', { note: 'Alt', tags: [T] }),
			text(N, { parentId: F })
		);
		const kept = run(content, current);
		// A folder of another vault is no place for it
		expect(kept.items).toMatchObject([
			{ id: N, vaultId: V, parentId: null },
		]);
		const plan = run(content, current, 'replace');
		expect(plan.tags).toMatchObject([{ vaultId: work, name: 'Doku' }]);
		expect(plan.items).toMatchObject([
			{
				id: B,
				vaultId: work,
				parentId: F,
				note: 'Alt',
				tags: [plan.tags[0].id],
			},
			{ id: N, vaultId: V, parentId: null },
		]);
	});

	it.each(MODES)(
		'takes different types for different entries: %s',
		(mode) => {
			const current = holding(one(dir(F), text(N), label(T, 'Doku')));
			const plan = run(
				one(text(F), dir(N), link(T, 'https://t.example/')),
				current,
				mode
			);
			expect(plan).toMatchObject({ added: 2, replaced: 0, kept: 0 });
			expect(plan.items).toHaveLength(3);
			for (const { id } of plan.items)
				expect([F, N, T]).not.toContain(id);
		}
	);

	it.each(MODES)('makes no folder twice: %s', (mode) => {
		const mine = [id('m1'), id('m2')];
		const current = holding(
			one(
				dir(mine[0], null, undefined, 'Arbeit'),
				dir(mine[1], mine[0], undefined, 'Tief')
			)
		);
		const plan = run(
			one(
				dir(F, null, undefined, 'Arbeit '),
				dir(G, F, undefined, 'Tief'),
				// Another place
				dir(id('top'), null, undefined, 'Tief'),
				text(N, { parentId: G })
			),
			current,
			mode
		);
		expect(plan.items).toMatchObject([
			{ id: id('top'), parentId: null },
			{ id: N, parentId: mine[1] },
		]);
	});

	it('finds the vault by id, then by name, else makes it', () => {
		const vaults = [
			{ id: id('v1'), name: 'Eins', size: 0 },
			{ id: id('v2'), name: 'Zwei', size: 0 },
		];
		const long = 'x'.repeat(MAX_VAULT_NAME);
		const content: BackupContent = {
			vaults: [
				// Its name is that of a vault which another one has by id
				{ id: id('x'), name: 'Eins', items: [text(id('1'))] },
				{ id: id('v1'), name: 'Alt', items: [text(id('2'))] },
				{ id: id('y'), name: ' Zwei', items: [text(id('3'))] },
				{ id: id('taken'), name: `${long}y`, items: [text(id('4'))] },
			],
		};
		const plan = run(content, {
			...EMPTY,
			vaults,
			takenIds: new Set([id('v1'), id('v2'), id('taken')]),
		});
		expect(plan.vaults).toEqual([
			{ id: id('x'), name: 'Eins' },
			{ id: expect.any(String) as string, name: long },
		]);
		const made = plan.vaults[1].id;
		expect(made).not.toBe(id('taken'));
		expect(plan.items.map((i) => i.vaultId)).toEqual([
			id('x'),
			id('v1'),
			id('v2'),
			made,
		]);
	});

	it('finds tags by id, then by name; their colour changes only with replace', () => {
		const mine = id('mine');
		const current = holding(
			one(label(T, 'Neuer Name', 'red'), label(mine, 'Krypto', 'blue'))
		);
		const long = 'y'.repeat(MAX_TAG_NAME);
		const content = one(
			label(T, 'Alter Name', 'green'),
			label(id('t2'), ' KRYPTO', 'pink'),
			label(id('t3'), `${long}z`, 'mauve'),
			text(N, { tags: [T, id('t2'), id('t3'), id('lost'), T] })
		);
		const made = { id: id('t3'), name: long, color: 'mauve' };
		for (const mode of ['keep', 'both'] as const) {
			const plan = run(content, current, mode);
			expect(plan.tags).toMatchObject([made]);
			expect(plan.items).toMatchObject([{ tags: [T, mine, id('t3')] }]);
		}
		expect(run(content, current, 'replace').tags).toMatchObject([
			{ id: T, name: 'Neuer Name', color: 'green' },
			{ id: mine, name: 'Krypto', color: 'pink' },
			made,
		]);
	});

	describe('trash', () => {
		const t = NOW - DAY;

		it.each(MODES)('leaves out and counts what has expired: %s', (mode) => {
			const old = NOW - 30 * DAY;
			const content = one(
				dir(F, null, old),
				text(N, { parentId: F }, old),
				text(id('left'), { parentId: F }, t)
			);
			const plan = run(content, EMPTY, mode);
			expect(plan).toMatchObject({ items: [], added: 1, skipped: 2 });
			// Where the server counts the days
			expect(planRestore(content, EMPTY, mode)).toMatchObject({
				trash: [{ id: F }, { id: N }, { id: id('left') }],
				added: 2,
				skipped: 0,
			});
			expect(plan.trash).toMatchObject([
				{ id: id('left'), parentId: null, deletedAt: t },
			]);
		});

		it('leaves an active entry where it is', () => {
			const current = holding(one(dir(F), text(N, { parentId: F })));
			const content = one(
				dir(F, null, t),
				text(N, { parentId: F, content: 'Alt' }, t)
			);
			for (const mode of ['keep', 'replace'] as const)
				expect(run(content, current, mode)).toMatchObject({
					...NOTHING,
					kept: 1,
				});
			const { items, trash, added } = run(content, current, 'both');
			expect(items).toEqual([]);
			expect(added).toBe(1);
			expect(trash.map((i) => i.id)).not.toContain(N);
			expect(trash.map((i) => i.id)).not.toContain(F);
			expect(trash[1]).toMatchObject({
				parentId: trash[0].id,
				deletedAt: t,
			});
		});

		it.each(MODES)('adds what the store has in its trash: %s', (mode) => {
			const current = holding(
				one(dir(F, null, t), link(B, 'https://b.example/', {}, t))
			);
			const plan = run(
				one(dir(F), link(B, 'https://b.example/', { parentId: F })),
				current,
				mode
			);
			expect(plan).toMatchObject({ trash: [], added: 1, kept: 0 });
			const [folder, bookmark] = plan.items;
			expect([F, B]).not.toContain(folder.id);
			expect([F, B]).not.toContain(bookmark.id);
			expect(bookmark.parentId).toBe(folder.id);
		});

		it('takes a later deletion for another one, as one group', () => {
			const group = (time: number) =>
				one(dir(F, null, time), text(N, { parentId: F }, time));
			const { trash } = run(group(t), holding(group(t + 5)));
			expect(trash).toHaveLength(2);
			expect(trash[0].id).not.toBe(F);
			expect(trash[1]).toMatchObject({
				parentId: trash[0].id,
				deletedAt: t,
			});
		});

		it('puts no active entry into a folder in the trash', () => {
			expect(
				run(one(dir(F, null, t), text(N, { parentId: F }))).items
			).toMatchObject([{ id: N, parentId: null }]);
		});
	});

	it.each(MODES)('ends rings, and what is in no folder: %s', (mode) => {
		const content: BackupContent = {
			vaults: [
				{
					id: V,
					name: 'Privat',
					items: [
						dir(F, G),
						dir(G, F),
						dir(id('self'), id('self')),
						dir(id('lost'), id('nowhere')),
						text(id('note'), { parentId: N }),
						text(N, { parentId: id('away') }),
					],
				},
				{ id: id('work'), name: 'Arbeit', items: [dir(id('away'))] },
			],
		};
		for (const current of [EMPTY, holding(content)]) {
			const { items } = run(content, current, mode);
			const parents = new Map(items.map((i) => [i.id, i.parentId]));
			for (let next of parents.keys())
				for (let steps = 0; parents.get(next); steps++) {
					next = parents.get(next)!;
					expect(steps).toBeLessThan(items.length);
				}
			for (const i of items)
				if (i.type === 'note') expect(i.parentId).toBeNull();
		}
		expect(run(content).items).toMatchObject([
			{ id: id('lost'), parentId: null },
			{ id: F, parentId: null },
			{ id: G, parentId: F },
			{ id: id('self'), parentId: null },
			{ parentId: null },
			{ parentId: null },
			{ id: id('away'), vaultId: id('work') },
		]);
	});

	it('makes no ring with the folders of the store', () => {
		const current = holding(one(dir(F, G), dir(G)));
		const plan = run(one(dir(F), dir(G, F)), current, 'replace');
		expect(plan.items).toMatchObject([
			{ id: F, parentId: null },
			{ id: G, parentId: F },
		]);
	});

	it('makes a folder again which is inside another one by now', () => {
		const [work, archive, newer] = ['work', 'archive', 'newer'].map(id);
		const content = one(
			dir(work, null, undefined, 'Work'),
			dir(archive, null, undefined, 'Archive'),
			link(B, 'https://b.example/', { parentId: archive })
		);
		const current = holding(
			one(
				dir(work, null, undefined, 'Work'),
				dir(newer, work, undefined, 'Archive')
			)
		);
		expect(run(content, current, 'replace').items).toMatchObject([
			{ id: archive, name: 'Archive', parentId: null },
			{ id: B, parentId: archive },
		]);
	});

	it('moves no folder into one inside it', () => {
		const [docs, newer] = ['docs', 'newer'].map(id);
		const content = one(
			dir(docs, null, undefined, 'Docs'),
			dir(F, docs, undefined, 'F')
		);
		const current = holding(
			one(dir(F, null, undefined, 'F'), dir(newer, F, undefined, 'Docs'))
		);
		expect(run(content, current, 'replace').items).toMatchObject([
			{ id: docs, name: 'Docs', parentId: null },
			{ id: F, parentId: docs },
		]);
	});

	it('finds a folder by name inside one which has the same id', () => {
		const there = id('there');
		const current = holding(one(dir(F), dir(there, F, undefined, 'Tief')));
		const content = one(
			dir(F),
			dir(G, F, undefined, 'Tief'),
			text(N, { parentId: G })
		);
		expect(run(content, current, 'replace').items).toMatchObject([
			{ id: N, parentId: there },
		]);
	});

	it.each(MODES)(
		'makes no ring with a folder which was missing: %s',
		(mode) => {
			// Still names the folder it was in, which is not there
			const lost = id('lost');
			const current = holding(one(dir(F, lost)));
			const [made, ...rest] = run(
				one(dir(F), dir(lost, F)),
				current,
				mode
			).items;
			expect(made).toMatchObject({ name: lost, parentId: F });
			expect(made.id).not.toBe(lost);
			expect(rest).toEqual([]);
		}
	);

	it('opens a ring of the store instead of moving a folder into it', () => {
		const [a, b] = ['a', 'b'].map(id);
		const current = holding(one(dir(a, b), dir(b, a)));
		const content = one(dir(F, null, undefined, a), dir(b, F));
		expect(run(content, current, 'replace').items).toMatchObject([
			{ id: b, parentId: null },
		]);
	});

	const isRing = (parents: Map<string, string | null>, from: string) => {
		let next: string | null | undefined = from;
		for (let steps = 0; next; steps++) {
			if (steps > parents.size) return true;
			next = parents.get(next);
		}
		return false;
	};
	// Always the same ones
	function* randomPairs() {
		let seed = 1;
		const random = (n: number) => {
			seed = (seed * 48_271) % 2_147_483_647;
			return seed % n;
		};
		const pick = <T>(all: T[]) => all[random(all.length)];
		const W = id('work');
		const folders = ['a', 'b', 'c', 'd', 'e'].map(id);
		const notes = ['x', 'y', 'z'].map(id);
		// `whole`: one without rings, and no parent in another vault
		function side(vaults: string[], whole: boolean): BackupContent {
			const items = new Map(vaults.map((v) => [v, [] as BackupItem[]]));
			const vaultOf = new Map(folders.map((f) => [f, pick(vaults)]));
			const parents = new Map<string, string | null>();
			for (const name of [...folders, ...notes]) {
				if (random(4) === 0) continue;
				const vault = vaultOf.get(name) ?? pick(vaults);
				let parent = random(3) ? pick(folders) : null;
				parents.set(name, parent);
				if (
					whole &&
					((parent && vaultOf.get(parent) !== vault) ||
						isRing(parents, name))
				)
					parents.set(name, (parent = null));
				const t = random(5) ? undefined : NOW - DAY;
				items
					.get(vault)!
					.push(
						folders.includes(name)
							? dir(name, parent, t, pick(['P', 'Q', 'R']))
							: text(name, { parentId: parent }, t)
					);
			}
			return {
				vaults: vaults.map((v) => ({
					id: v,
					name: v,
					items: items.get(v)!,
				})),
			};
		}

		for (let round = 0; round < 500; round++) {
			const vaults = round % 2 ? [V] : [V, W];
			const current = holding(side(vaults, true));
			const content = side(vaults, round % 3 > 0);
			yield { content, current, round };
		}
	}

	describe('the same backup again', () => {
		const t = NOW - DAY;
		// The store after `plan` was written
		function after(current: Current, plan: ReturnType<typeof run>) {
			const put = <T extends { id: string }>(old: T[], more: T[]) => [
				...new Map([...old, ...more].map((i) => [i.id, i])).values(),
			];
			const next: Current = {
				vaults: [
					...current.vaults,
					...plan.vaults.map((vault) => ({ ...vault, size: 0 })),
				],
				items: put(current.items, plan.items),
				trash: put(current.trash, plan.trash),
				tags: put(current.tags, plan.tags),
				takenIds: new Set(current.takenIds),
			};
			for (const { id } of [
				...plan.vaults,
				...plan.items,
				...plan.trash,
				...plan.tags,
			])
				next.takenIds.add(id);
			return next;
		}
		const again = (
			content: BackupContent,
			current: Current,
			mode: OnDuplicate
		) => {
			const first = run(content, current, mode);
			return { first, second: run(content, after(current, first), mode) };
		};
		const TWICE = ['keep', 'replace'] as const;

		it.each(TWICE)(
			'finds what it brought back beside the trash: %s',
			(mode) => {
				const saved = one(
					dir(F),
					text(N, { parentId: F }),
					link(B, 'https://b.example/', { parentId: F })
				);
				const current = holding(
					one(
						dir(F, null, t),
						text(N, { parentId: F }, t),
						link(B, 'https://b.example/', { parentId: F }, t)
					)
				);
				const { first, second } = again(saved, current, mode);
				expect(first).toMatchObject({ added: 2, kept: 0 });
				expect(second).toMatchObject({ ...NOTHING, added: 0, kept: 2 });
			}
		);

		it.each(TWICE)('finds a group deleted at another time: %s', (mode) => {
			const group = (time: number) =>
				one(dir(F, null, time), text(N, { parentId: F }, time));
			const { first, second } = again(
				group(t),
				holding(group(t + 5)),
				mode
			);
			expect(first.trash).toHaveLength(2);
			expect(second).toMatchObject({ ...NOTHING, added: 0, kept: 1 });
		});

		it.each([1e300, -9e15])('finds what has no date: %s', (time) => {
			const current = holding(
				one(dir(F, null, time), text(N, { parentId: F }, time))
			);
			// As a backup holds it
			const saved = one(
				dir(F, null, MAX_TIME),
				text(N, { parentId: F }, MAX_TIME)
			);
			for (const mode of TWICE)
				expect(run(saved, current, mode)).toMatchObject({
					...NOTHING,
					added: 0,
					kept: 1,
				});
		});

		it.each(TWICE)(
			'finds vaults of one name whose ids are taken: %s',
			(mode) => {
				const saved: BackupContent = {
					vaults: [
						{ id: V, name: 'Same', items: [text(N)] },
						{ id: id('work'), name: 'Same', items: [text(B)] },
					],
				};
				const current = {
					...EMPTY,
					takenIds: new Set([V, id('work'), N, B]),
				};
				const { first, second } = again(saved, current, mode);
				expect(first.vaults).toHaveLength(2);
				expect(first.added).toBe(2);
				expect(second).toMatchObject({ ...NOTHING, added: 0, kept: 2 });
			}
		);

		it.each(TWICE)(
			'takes no entry of the backup for a copy: %s',
			(mode) => {
				// The backup was made after N had come back beside the trash
				const trashed = holding(one(text(N, {}, t)));
				const [copy] = run(one(text(N)), trashed, mode).items;
				const saved = one(
					text(N, { content: 'First' }),
					text(copy.id, { content: 'Second' })
				);
				const { first, second } = again(saved, trashed, mode);
				expect(
					first.items
						.map((i) => i.type === 'note' && i.content)
						.sort()
				).toEqual(['First', 'Second']);
				expect(second).toMatchObject({ ...NOTHING, added: 0, kept: 2 });
			}
		);

		it.each(TWICE)('keeps an entry and its copy apart: %s', (mode) => {
			const [copy] = run(
				one(text(N)),
				holding(one(text(N, {}, t))),
				mode
			).items;
			const both = (time?: number) =>
				one(
					text(N, { content: 'First' }, time),
					text(copy.id, { content: 'Second' }, time)
				);
			const { first, second } = again(both(), holding(both(t)), mode);
			expect(new Set(first.items.map((i) => i.id)).size).toBe(2);
			expect(second).toMatchObject({ ...NOTHING, added: 0, kept: 2 });
		});

		it.each(TWICE)('finds a tag which was renamed since: %s', (mode) => {
			const saved = one(label(T, 'Doc'), text(N, { tags: [T] }));
			// Another vault has the tag
			const current = holding({
				vaults: [
					{ id: V, name: 'Privat', items: [] },
					{
						id: id('work'),
						name: 'Arbeit',
						items: [label(T, 'Doc')],
					},
				],
			});
			const first = run(saved, current, mode);
			expect(first.tags).toHaveLength(1);
			const renamed = {
				...first,
				tags: first.tags.map((tag) => ({ ...tag, name: 'Renamed' })),
			};
			expect(run(saved, after(current, renamed), mode)).toMatchObject({
				...NOTHING,
				kept: 1,
			});
		});

		it('makes copies every time with both', () => {
			const saved = one(text(N), text(B, {}, t));
			const { first, second } = again(saved, holding(saved), 'both');
			for (const plan of [first, second])
				expect(plan).toMatchObject({ added: 2, kept: 0 });
			const ids = [first, second].flatMap((plan) =>
				[...plan.items, ...plan.trash].map((i) => i.id)
			);
			expect(new Set([N, B, ...ids]).size).toBe(6);
		});

		it.each(TWICE)('changes nothing: %s, random pairs', (mode) => {
			for (const { content, current, round } of randomPairs())
				expect(
					again(content, current, mode).second,
					`round ${round}`
				).toMatchObject({ ...NOTHING, added: 0, replaced: 0 });
		});
	});

	it('keeps the tree whole, whatever is there: random pairs', () => {
		for (const { content, current, round } of randomPairs()) {
			const saved = content.vaults.flatMap((vault) => vault.items);
			for (const mode of MODES) {
				const plan = run(content, current, mode);
				const where = `round ${round}, ${mode}`;
				const written = [...plan.items, ...plan.trash].map((i) => i.id);
				expect(new Set(written).size, where).toBe(written.length);
				expect(plan.added + plan.replaced + plan.kept, where).toBe(
					saved.filter((i) => i.content.type === 'note').length
				);
				for (const item of current.trash)
					expect(written, where).not.toContain(item.id);

				const before = new Map(current.items.map((i) => [i.id, i]));
				const after = new Map(before);
				for (const item of plan.items) after.set(item.id, item);
				const parents = new Map(
					[...after].map(([i, item]) => [i, item.parentId])
				);
				for (const [i, item] of after) {
					expect(isRing(parents, i), where).toBe(false);
					const { type, vaultId, parentId } = item;
					const old = before.get(i);
					if (old) {
						expect(old, where).toMatchObject({ type, vaultId });
						continue;
					}
					if (parentId !== null)
						expect(after.get(parentId), where).toMatchObject({
							type: 'folder',
							vaultId,
						});
				}
			}
		}
	});

	it('nests folders only so deep', () => {
		const chain = Array.from({ length: 60 }, (_, i) =>
			dir(id(`d${i}`), i ? id(`d${i - 1}`) : null)
		);
		const { items } = run(one(...chain, text(N, { parentId: id('d59') })));
		expect(items).toHaveLength(61);
		const depth = (i: string) => folderLabel(items, i).split(' / ').length;
		expect(depth(id('d49'))).toBe(50);
		expect(depth(id('d59'))).toBe(50);
		expect(items.at(-1)!.parentId).toBe(id('d59'));
	});

	it('leaves out and counts what does not fit', () => {
		const bad = [
			null,
			5,
			{ id: 'short', content: text(N).content },
			{ id: id('type'), content: { ...text(N).content, type: 'x' } },
			{ ...text(id('time')), t: 'now' },
			text(id('late'), {}, 1e300),
			text(id('early'), {}, -9e15),
			text(id('date'), { createdAt: 1e300 }),
			link(id('script'), 'javascript:alert(1)'),
			link(id('empty'), ' '),
			dir(id('blank'), null, undefined, ' '),
			label(id('tag'), ' '),
			// Twice, also as another type
			text(N, { content: 'Zweiter' }),
			dir(N),
		] as BackupItem[];
		const plan = run(one(text(N), ...bad));
		expect(plan).toMatchObject({ added: 1, skipped: bad.length });
		expect(plan.items).toMatchObject([{ id: N, content: N }]);
		// Also in another vault
		const { skipped } = run({
			vaults: [
				...one(text(N)).vaults,
				{ id: id('work'), name: 'Arbeit', items: [text(N)] },
			],
		});
		expect(skipped).toBe(1);
	});

	it('takes over known fields only, with a clean address', () => {
		const more = { extra: 'x', id: 'y', vaultId: 'z' };
		const { items } = run(
			one(
				link(B, ' HTTPS://B.example ', { title: ' ', ...more }),
				text(N, more as object)
			)
		);
		expect(items).toEqual([
			{
				id: B,
				vaultId: V,
				parentId: null,
				createdAt: 1,
				type: 'bookmark',
				title: 'b.example',
				url: 'https://b.example/',
			},
			{
				id: N,
				vaultId: V,
				parentId: null,
				createdAt: 1,
				type: 'note',
				content: N,
			},
		]);
	});

	it('plans 5,000 entries under 1 s', () => {
		const many = one(
			...Array.from({ length: 100 }, (_, i) =>
				dir(id(`f${i}`), i ? id(`f${i >> 1}`) : null)
			),
			...Array.from({ length: 5_000 }, (_, i) =>
				link(id(`b${i}`), `https://${i}.example/`, {
					parentId: id(`f${i % 100}`),
				})
			)
		);
		const current = holding(many);
		for (const mode of MODES) {
			const start = performance.now();
			const { added, kept } = run(many, current, mode);
			expect(performance.now() - start).toBeLessThan(1_000);
			expect(added + kept).toBe(5_000);
		}
	});
});
