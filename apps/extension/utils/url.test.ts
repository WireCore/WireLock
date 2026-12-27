import { describe, expect, it } from 'vitest';
import type { Bookmark, ReadableItem } from '../types/items';
import { bookmark, folder } from '../test/pages';
import { duplicateGroups, findSame, urlKey } from './url';

const PAGE = 'https://example.com/a?b=1&c=2';

describe('urlKey', () => {
	it.each([
		'http://example.com/a?b=1&c=2',
		'https://www.example.com/a?b=1&c=2',
		'https://example.com/a/?b=1&c=2',
		'https://example.com:443/a?b=1&c=2',
		'http://example.com:80/a?b=1&c=2',
		'https://EXAMPLE.com/a?b=1&c=2',
		'https://example.com/a?b=1&c=2#part',
		'https://example.com/a?utm_source=x&b=1&utm_medium=y&c=2',
		'https://example.com/a?b=1&c=2&fbclid=x',
		'https://example.com/a?gclid=x&b=1&c=2',
	])('is the same for %s', (url) => {
		expect(urlKey(url)).toBe(urlKey(PAGE));
	});

	it.each([
		'https://example.com/A?b=1&c=2',
		'https://example.com/a?b=1&c=3',
		'https://example.com/a?c=2&b=1',
		'https://example.com/a',
		'https://example.com/a?b=1&c=2#/route',
		'https://example.com/a?b=1&c=2#!route',
		'https://example.com:8443/a?b=1&c=2',
		'https://sub.example.com/a?b=1&c=2',
		'ftp://example.com/a?b=1&c=2',
	])('differs for %s', (url) => {
		expect(urlKey(url)).not.toBe(urlKey(PAGE));
	});

	it('ignores the slash and tracking of a bare host', () => {
		expect(urlKey('https://example.com/?utm_source=x')).toBe(
			urlKey('http://www.example.com')
		);
	});

	it('leaves what is no address as it is', () => {
		expect(urlKey('Not an address/')).toBe('Not an address/');
	});
});

describe('findSame', () => {
	const at = (id: string, url: string, createdAt: number) =>
		({ ...bookmark(id), vaultId: id, url, createdAt }) as ReadableItem;

	it('finds the bookmarks of all vaults, the newest first', () => {
		const items = [
			{ ...folder('f'), vaultId: 'v' },
			at('old', 'http://example.com/a/', 1),
			at('new', 'https://www.example.com/a', 3),
			at('other', 'https://example.com/b', 2),
		];
		expect(
			findSame(items, 'https://example.com/a#top').map((i) => i.id)
		).toEqual(['new', 'old']);
	});
});

describe('duplicateGroups', () => {
	const at = (id: string, url: string, createdAt: number, keep?: true) =>
		({
			...bookmark(id),
			vaultId: id,
			url,
			createdAt,
			...(keep && { keep }),
		}) as Bookmark;
	const ids = (items: ReadableItem[]) =>
		duplicateGroups(items).map((group) => group.map((i) => i.id));

	const all: ReadableItem[] = [
		{ ...folder('f'), vaultId: 'v' },
		at('new', 'https://www.example.com/a#top', 5),
		at('alone', 'https://example.com/b', 9),
		at('old', 'http://example.com/a/', 1),
		at('x', 'https://x.example/', 7),
		at('y', 'https://x.example/?utm_source=x', 7),
	];

	it('keeps each shared vault apart from all others', () => {
		const page = 'https://example.com/a';
		const own = [at('one', page, 1), at('two', page, 2)];
		const team = at('team', page, 3);
		const more = { ...at('more', page, 4), vaultId: 'team' };
		const found = (items: ReadableItem[]) =>
			duplicateGroups(items, ['team', 'other']).map((g) =>
				g.map((i) => i.id)
			);
		expect(found([...own, team])).toEqual([['one', 'two']]);
		expect(found([...own, team, more, at('other', page, 5)])).toEqual([
			['team', 'more'],
			['one', 'two'],
		]);
	});

	it('finds the same address, the older entry first, the newest group first', () => {
		expect(ids(all)).toEqual([
			['x', 'y'],
			['old', 'new'],
		]);
		expect(ids([...all].reverse())).toEqual(ids(all));
		expect(ids([])).toEqual([]);
	});

	it('leaves out what is kept, until another one comes', () => {
		const kept = [
			at('a', 'https://a.example/', 1, true),
			at('b', 'https://a.example/', 2, true),
		];
		expect(ids(kept)).toEqual([]);
		expect(ids([...kept, at('c', 'https://a.example/', 3)])).toEqual([
			['a', 'b', 'c'],
		]);
	});

	it('is quick with 5,000 entries', () => {
		const many = Array.from({ length: 5_000 }, (_, i) =>
			at(`i${i}`, `https://${i % 2_500}.example/`, i)
		);
		const start = performance.now();
		expect(duplicateGroups(many)).toHaveLength(2_500);
		expect(performance.now() - start).toBeLessThan(1_000);
	});
});
