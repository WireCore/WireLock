import { describe, expect, it } from 'vitest';
import type { Bookmark, Folder, Note, ReadableItem, Tag } from '../types/items';
import { searchEntries, searchIndex, tagChoices } from './search';

const tag = (id: string, name: string, vaultId = 'v', createdAt = 1): Tag => ({
	id,
	vaultId,
	name,
	color: 'red',
	createdAt,
});
const bookmark = (id: string, fields: Partial<Bookmark> = {}): Bookmark => ({
	id,
	vaultId: 'v',
	parentId: null,
	createdAt: 1,
	type: 'bookmark',
	title: id,
	url: 'https://example.com/',
	note: '',
	...fields,
});
const note = (id: string, fields: Partial<Note> = {}): Note => ({
	id,
	vaultId: 'v',
	parentId: null,
	createdAt: 1,
	type: 'note',
	content: '',
	...fields,
});
const found = (
	items: ReadableItem[],
	query: string,
	tags: Tag[] = [],
	tagKeys: string[] = []
) => searchEntries(items, tags, { query, tagKeys }).map((i) => i.id);

describe('searchEntries', () => {
	it('finds words in title, address, note and tag names', () => {
		const items = [
			bookmark('title', { title: 'Alpha' }),
			bookmark('address', { url: 'https://beta.example/' }),
			bookmark('remark', { note: 'gamma' }),
			note('text', { content: 'first\ndelta' }),
			note('named', { title: 'Epsilon', content: 'x' }),
			bookmark('tagged', { tags: ['t'] }),
		];
		const tags = [tag('t', 'Zeta')];
		const cases: [string, string][] = [
			['alpha', 'title'],
			['beta', 'address'],
			['gamma', 'remark'],
			['delta', 'text'],
			['epsilon', 'named'],
			['zeta', 'tagged'],
		];
		for (const [word, id] of cases)
			expect(found(items, word, tags)).toEqual([id]);
	});

	it('leaves out folders', () => {
		const folder: Folder = {
			id: 'f',
			vaultId: 'v',
			parentId: null,
			createdAt: 1,
			type: 'folder',
			name: 'Alpha',
		};
		expect(found([folder], 'alpha')).toEqual([]);
		expect(found([folder], '')).toEqual([]);
	});

	it('ignores case and accents', () => {
		const items = [
			bookmark('a', { title: 'Küche' }),
			bookmark('b', { title: 'Straße' }),
			// Decomposed, as macOS types it
			bookmark('c', { title: 'Cafe\u0301' }),
		];
		expect(found(items, 'kuche')).toEqual(['a']);
		expect(found(items, 'KÜCHE')).toEqual(['a']);
		expect(found(items, 'strasse')).toEqual(['b']);
		expect(found(items, 'STRAẞE')).toEqual(['b']);
		expect(found(items, 'café')).toEqual(['c']);
	});

	it('needs every word and every tag', () => {
		const tags = [tag('1', 'Doku'), tag('2', 'Krypto')];
		const items = [
			bookmark('both', { title: 'Web Crypto', tags: ['1', '2'] }),
			bookmark('one', { title: 'Web', tags: ['1'] }),
		];
		expect(found(items, '  web   crypto ', tags)).toEqual(['both']);
		expect(found(items, 'web missing', tags)).toEqual([]);
		expect(found(items, '', tags, ['doku', 'krypto'])).toEqual(['both']);
		expect(found(items, '', tags, ['doku'])).toEqual(['both', 'one']);
		expect(found(items, 'web', tags, ['krypto'])).toEqual(['both']);
	});

	it('counts the same tag name in two vaults as one', () => {
		const tags = [tag('1', 'Doku', 'v'), tag('2', 'doku', 'w')];
		const items = [
			bookmark('a', { tags: ['1'] }),
			bookmark('b', { vaultId: 'w', tags: ['2'] }),
		];
		expect(found(items, '', tags, ['doku'])).toEqual(['a', 'b']);
	});

	it('finds umlaut domains as typed', () => {
		const items = [
			bookmark('idn', { url: 'https://xn--mller-kva.de/' }),
			bookmark('path', { url: 'https://example.com/k%C3%BCche' }),
		];
		expect(found(items, 'müller.de')).toEqual(['idn']);
		expect(found(items, 'https://Müller.de/')).toEqual(['idn']);
		expect(found(items, 'müller')).toEqual(['idn']);
		expect(found(items, 'xn--mller')).toEqual(['idn']);
		expect(found(items, 'küche')).toEqual(['path']);
		const both = bookmark('both', {
			url: 'https://xn--mller-kva.de/k%C3%BCche',
		});
		expect(found([both], 'müller.de/küche')).toEqual(['both']);
		// A broken escape is searched as stored
		expect(
			found(
				[bookmark('x', { url: 'https://example.com/%E0%A4%A' })],
				'%e0'
			)
		).toEqual(['x']);
	});

	it('gives everything in order without words and tags', () => {
		const items = [bookmark('b'), note('a'), bookmark('c')];
		expect(found(items, '   ')).toEqual(['b', 'a', 'c']);
	});

	it('stays fast with 5000 entries', () => {
		const tags = Array.from({ length: 30 }, (_, i) =>
			tag(`t${i}`, `tag${i}`)
		);
		const items = Array.from({ length: 5000 }, (_, i) =>
			bookmark(`id${i}`, {
				title: `Eintrag über Küche ${i}`,
				url: `https://example.com/pfad/${i}?q=%C3%BC`,
				note: 'Eine längere Notiz mit ein paar Wörtern. '.repeat(3),
				tags: [`t${i % 30}`, `t${(i + 1) % 30}`],
			})
		);
		let start = performance.now();
		const search = searchIndex(items, tags);
		const built = performance.now() - start;
		start = performance.now();
		const hits = search({ query: 'kuche 4999', tagKeys: [] });
		const typed = performance.now() - start;
		expect(hits).toHaveLength(1);
		// Measured: index 70 ms, search 1 ms
		expect(built).toBeLessThan(2000);
		expect(typed).toBeLessThan(50);
	});
});

describe('tagChoices', () => {
	it('gives every name once, as the oldest tag writes and colours it', () => {
		const tags = [
			{ ...tag('2', 'doku', 'w', 2), color: 'blue' },
			tag('1', 'Doku', 'v', 1),
			tag('3', 'Abc'),
		];
		expect(tagChoices(tags)).toEqual([
			{ key: 'abc', name: 'Abc', color: 'red' },
			{ key: 'doku', name: 'Doku', color: 'red' },
		]);
	});

	it('takes the same one of equally old tags as moving does', () => {
		const tags = [tag('1', 'Doku'), tag('2', 'doku', 'w')];
		expect(tagChoices(tags)[0].name).toBe('Doku');
		expect(tagChoices([...tags].reverse())[0].name).toBe('Doku');
	});
});
