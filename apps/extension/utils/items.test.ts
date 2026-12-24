import { describe, it, expect } from 'vitest';
import {
	childrenOf,
	descendantIds,
	canMove,
	folderPath,
	folderUrls,
	titleOf,
	normalizeUrl,
} from './items';
import type { Item } from '../types/items';

const folder = (
	id: string,
	parentId: string | null = null,
	createdAt = 1
): Item => ({ id, type: 'folder', name: id, parentId, createdAt });
const bookmark = (
	id: string,
	parentId: string | null = null,
	createdAt = 1
): Item => ({
	id,
	type: 'bookmark',
	title: id,
	url: `https://${id}.example/`,
	parentId,
	createdAt,
});
const note = (content: string, createdAt = 1): Item => ({
	id: 'n',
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

	it('terminates on cyclic data', () => {
		expect(descendantIds(cycle, 'a').sort()).toEqual(['a', 'b', 'x']);
		expect(folderPath(cycle, 'a').map((f) => f.id)).toEqual(['b', 'a']);
		expect(folderUrls(cycle, 'a')).toEqual(['https://x.example/']);
		expect(canMove(cycle, 'a', 'b')).toBe(false);
	});

	it('titles a note with its first non-empty line, at most 60 long', () => {
		expect(titleOf(note('\n  \nfirst\nsecond'))).toBe('first');
		expect(titleOf(note('x'.repeat(80)))).toBe('x'.repeat(60));
		expect(titleOf(folder('f'))).toBe('f');
		expect(titleOf(bookmark('b'))).toBe('b');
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
