import { describe, expect, it } from 'vitest';
import type { ReadableItem } from '../types/items';
import { bookmark, folder } from '../test/pages';
import { findSame, urlKey } from './url';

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
