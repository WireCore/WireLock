import { describe, it, expect } from 'vitest';
import {
	childrenOf,
	descendantIds,
	canMove,
	folderPath,
	folderUrls,
	titleOf,
	normalizeUrl,
	shortUrl,
	domainOf,
	folderOptions,
	previewOf,
	folderTree,
	labelsOf,
	urlsOfFolders,
	readable,
	tagsOf,
} from './items';
import type { Note, ReadableItem, Tag } from '../types/items';

const folder = (
	id: string,
	parentId: string | null = null,
	createdAt = 1
): ReadableItem => ({
	id,
	vaultId: 'v',
	type: 'folder',
	name: id,
	parentId,
	createdAt,
});
const bookmark = (
	id: string,
	parentId: string | null = null,
	createdAt = 1
): ReadableItem => ({
	id,
	vaultId: 'v',
	type: 'bookmark',
	title: id,
	url: `https://${id}.example/`,
	parentId,
	createdAt,
});
const note = (content: string, createdAt = 1): ReadableItem => ({
	id: 'n',
	vaultId: 'v',
	type: 'note',
	content,
	parentId: null,
	createdAt,
});

const tree = [
	folder('a'),
	folder('b', 'a'),
	bookmark('x', 'a'),
	bookmark('y', 'b'),
	bookmark('z'),
];
// Two folders containing each other, as concurrent moves could leave them
const cycle = [folder('a', 'b'), folder('b', 'a'), bookmark('x', 'b')];

describe('items', () => {
	it('sorts folders, bookmarks, notes and then by age', () => {
		const items = [
			note('n', 0),
			bookmark('late', null, 3),
			bookmark('early', null, 2),
			folder('f', null, 9),
			bookmark('nested', 'f'),
		];
		expect(childrenOf(items, null).map((i) => i.id)).toEqual([
			'f',
			'early',
			'late',
			'n',
		]);
	});

	it('lists an entry at the top whose folder is missing or none', () => {
		const items = [
			bookmark('lost', 'gone'),
			bookmark('inside', 'lost'),
			folder('f', 'gone'),
			bookmark('kept', 'f'),
		];
		expect(childrenOf(items, null).map((i) => i.id)).toEqual([
			'f',
			'lost',
			'inside',
		]);
		expect(childrenOf(items, 'f').map((i) => i.id)).toEqual(['kept']);
	});

	it('lists entries and folders whose parent is gone at the top', () => {
		const items = [folder('f', 'gone'), bookmark('lost', 'gone')];
		expect(childrenOf(items, null).map((i) => i.id)).toEqual(['f', 'lost']);
	});

	it('lists a cycle once at the top', () => {
		const items = [
			folder('b', 'a', 2),
			folder('a', 'b', 1),
			// Hangs on the cycle, older than it: stays inside its folder
			folder('c', 'b', 0),
		];
		expect(childrenOf(items, null).map((i) => i.id)).toEqual(['a']);
		expect(childrenOf(items, 'a').map((i) => i.id)).toEqual(['b']);
		expect(childrenOf(items, 'b').map((i) => i.id)).toEqual(['c']);
		// The way back ends at the top
		expect(folderPath(items, 'c').map((f) => f.id)).toEqual([
			'a',
			'b',
			'c',
		]);
		expect(folderPath(items, 'a').map((f) => f.id)).toEqual(['a']);
	});

	it('leaves out what does not open', () => {
		const damaged = {
			id: 'x',
			vaultId: 'v',
			type: 'unreadable',
			parentId: null,
		} as const;
		expect(readable([damaged, ...tree])).toEqual(tree);
	});

	it('forbids moving an item into itself or a descendant', () => {
		expect(canMove(tree, 'a', 'a')).toBe(false);
		expect(canMove(tree, 'a', 'b')).toBe(false);
		expect(canMove(tree, 'b', null)).toBe(true);
		expect(canMove(tree, 'z', 'b')).toBe(true);
	});

	it('collects descendants, path and urls', () => {
		expect(descendantIds(tree, 'a').sort()).toEqual(['a', 'b', 'x', 'y']);
		expect(folderPath(tree, 'b').map((f) => f.id)).toEqual(['a', 'b']);
		expect(folderPath(tree, null)).toEqual([]);
		expect(folderUrls(tree, 'a')).toEqual([
			'https://x.example/',
			'https://y.example/',
		]);
	});

	// Chrome gives the entries by their random ids
	it('gives the urls in the order of the list', () => {
		const items = [
			bookmark('x', 'a', 3),
			bookmark('y', 'a', 1),
			folder('a'),
			bookmark('z', 'a', 2),
		];
		expect(folderUrls(items, 'a')).toEqual(
			['y', 'z', 'x'].map((id) => `https://${id}.example/`)
		);
	});

	it('terminates on cyclic data', () => {
		expect(descendantIds(cycle, 'a').sort()).toEqual(['a', 'b', 'x']);
		expect(folderPath(cycle, 'a').map((f) => f.id)).toEqual(['a']);
		expect(folderPath(cycle, 'b').map((f) => f.id)).toEqual(['a', 'b']);
		expect(folderUrls(cycle, 'a')).toEqual(['https://x.example/']);
		expect(canMove(cycle, 'a', 'b')).toBe(false);
	});

	it('titles a note with its first non-empty line, at most 60 long', () => {
		expect(titleOf(note('\n  \nfirst\nsecond'))).toBe('first');
		expect(titleOf(note('x'.repeat(80)))).toBe('x'.repeat(60));
		expect(titleOf(folder('f'))).toBe('f');
		expect(titleOf(bookmark('b'))).toBe('b');
	});

	it('titles a note with its own title, unless it is blank', () => {
		const titled = (title: string) => ({
			...(note('first') as Note),
			title,
		});
		expect(titleOf(titled(' Own '))).toBe('Own');
		expect(titleOf(titled('  '))).toBe('first');
		expect(titleOf({ ...titled('Own'), content: '' })).toBe('Own');
		expect(titleOf(note('  '))).toBe('');
	});

	it.each([
		['example.com', 'https://example.com/'],
		[' https://a.b ', 'https://a.b/'],
		['localhost:8100/x', 'https://localhost:8100/x'],
		['chrome://extensions', 'chrome://extensions'],
		['javascript:alert(1)', null],
		[' JavaScript:alert(1)', null],
		['java\tscript:alert(1)', null],
		['data:text/html,x', null],
		['', null],
		['   ', null],
	])('normalizes %j to %j', (input, expected) => {
		expect(normalizeUrl(input)).toBe(expected);
	});
});

describe('addresses as shown', () => {
	it('drops the scheme and a trailing slash', () => {
		expect(shortUrl('https://example.com/')).toBe('example.com');
		expect(shortUrl('http://example.com/a/?b=1')).toBe(
			'example.com/a/?b=1'
		);
	});

	it('shows the host, or the whole address without one', () => {
		expect(domainOf('https://docs.example.com/a')).toBe('docs.example.com');
		expect(domainOf('mailto:a@example.com')).toBe('mailto:a@example.com');
		expect(domainOf('not an address')).toBe('not an address');
	});
});

describe('folders to choose from', () => {
	const tree = [folder('b'), folder('a'), folder('c', 'a'), bookmark('x')];

	it('are listed by path', () => {
		expect(folderOptions(tree).map((o) => o.label)).toEqual([
			'a',
			'a / c',
			'b',
		]);
	});

	it('leave out a folder and what is inside it', () => {
		expect(folderOptions(tree, 'a').map((o) => o.value)).toEqual(['b']);
	});
});

describe('previewOf', () => {
	const note = (content: string) =>
		({
			id: 'n',
			vaultId: 'v',
			type: 'note',
			content,
			parentId: null,
			createdAt: 1,
		}) as const;

	it('is the second line with text', () => {
		expect(previewOf(note('Title\n\n second \nthird'))).toBe('second');
		expect(previewOf(note('Title'))).toBe('');
	});

	it('is the first line with text under a title', () => {
		const titled = (content: string, title: string) => ({
			...note(content),
			title,
		});
		expect(previewOf(titled('\n first \nsecond', 'Title'))).toBe('first');
		expect(previewOf(titled('', 'Title'))).toBe('');
		expect(previewOf(titled('first\nsecond', '  '))).toBe('second');
	});
});

describe('folderTree', () => {
	const folder = (id: string, parentId: string | null, createdAt = 0) =>
		({
			id,
			vaultId: 'v',
			type: 'folder',
			name: id,
			parentId,
			createdAt,
		}) as const;

	it('lists folders depth first with their depth', () => {
		const tree = folderTree([
			folder('b', null, 2),
			folder('a1', 'a', 3),
			folder('a', null, 1),
			folder('a2', 'a1', 4),
			folder('lost', 'gone', 5),
		]);

		expect(tree.map((n) => [n.folder.id, n.depth])).toEqual([
			['a', 0],
			['a1', 1],
			['a2', 2],
			['b', 0],
			['lost', 0],
		]);
	});

	it('lists the folders of a cycle once, as a root with its children', () => {
		const tree = folderTree([folder('a', 'b', 1), folder('b', 'a', 2)]);

		expect(tree.map((n) => [n.folder.id, n.depth])).toEqual([
			['a', 0],
			['b', 1],
		]);
	});
});

describe('the tags of an entry', () => {
	const tag = (id: string, name: string): Tag => ({
		id,
		vaultId: 'v',
		name,
		color: 'red',
		createdAt: 1,
	});

	it('are those which are there, by name', () => {
		const tags = [tag('1', 'Vue'), tag('2', 'Äpfel'), tag('3', 'Doku')];
		const item = { ...bookmark('a'), tags: ['1', 'gone', '3', '2'] };
		expect(tagsOf(item, tags).map((t) => t.name)).toEqual([
			'Äpfel',
			'Doku',
			'Vue',
		]);
		expect(tagsOf(bookmark('a'), tags)).toEqual([]);
		expect(tagsOf(folder('f'), tags)).toEqual([]);
	});
});

describe('urlsOfFolders', () => {
	it('gives every folder what folderUrls does, also in a cycle', () => {
		const items = [
			// Of the same age: they stay in the order of the list
			bookmark('late', 'b', 5),
			bookmark('one', 'b', 2),
			bookmark('two', 'a', 2),
			bookmark('three', 'b', 2),
			folder('a'),
			folder('b', 'a'),
			folder('empty', 'a'),
			{ ...note('Not a link'), parentId: 'a' },
			bookmark('top', null, 1),
			bookmark('lost', 'gone', 1),
			folder('orphan', 'gone'),
			bookmark('kept', 'orphan', 3),
			...cycle.map((i) => ({
				...i,
				id: `cycle-${i.id}`,
				parentId: i.parentId && `cycle-${i.parentId}`,
			})),
		];
		const urlsIn = urlsOfFolders(items);
		expect(urlsIn('a')).toEqual(
			['one', 'two', 'three', 'late'].map((i) => `https://${i}.example/`)
		);
		expect(urlsIn('empty')).toEqual([]);
		expect(urlsIn('cycle-a')).toHaveLength(1);
		for (const { id } of items)
			expect(urlsIn(id)).toEqual(folderUrls(items, id));
	});
});

describe('labelsOf', () => {
	it('labels every folder as folderLabel does, also in a cycle', () => {
		const folder = (id: string, parentId: string | null) => ({
			id,
			vaultId: 'v',
			parentId,
			createdAt: 1,
			type: 'folder' as const,
			name: id.toUpperCase(),
		});
		const items = [
			folder('a', null),
			folder('b', 'a'),
			folder('c', 'd'),
			folder('d', 'c'),
		];
		const labels = labelsOf(items);
		expect(labels.get('b')).toBe('A / B');
		for (const { id } of items)
			expect(labels.get(id)).toBe(folderLabel(items, id));
	});
});
