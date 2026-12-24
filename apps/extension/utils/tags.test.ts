import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Tag } from '../types/items';
import {
	MAX_TAG_NAME,
	TAG_COLORS,
	rarestColor,
	tagCss,
	tagKey,
	uniqueNames,
	withColors,
} from './tags';

const tag = (color: string): Tag => ({
	id: color,
	vaultId: 'v',
	name: color,
	color,
	createdAt: 1,
});

describe('tags', () => {
	it('compares names without case, spaces around and Unicode form', () => {
		expect(tagKey(' Küche ')).toBe(tagKey('KU\u0308CHE'));
		expect(tagKey('Kuche')).not.toBe(tagKey('Küche'));
	});

	it('has the ten colours of docs/format.md, all in the stylesheet', async () => {
		const css = await readFile(
			resolve(import.meta.dirname, '../assets/style.css'),
			'utf8'
		);
		expect(TAG_COLORS.map(({ name }) => name).join(' ')).toBe(
			'red orange amber lime green teal cyan blue purple pink'
		);
		for (const { name, hue } of TAG_COLORS)
			expect(css).toContain(
				`--tag-${name}: oklch(var(--tl) 0.15 ${hue});`
			);
	});

	it('shows a colour which it does not know as neutral', () => {
		expect(tagCss('red')).toBe('var(--tag-red)');
		for (const color of ['mauve', '', 'red); color: blue'])
			expect(tagCss(color)).toBe('var(--wc-muted)');
	});

	it('picks the colour which is used least, the first of several', () => {
		expect(rarestColor([])).toBe('red');
		expect(rarestColor([tag('red'), tag('mauve')])).toBe('orange');
		const all = TAG_COLORS.map(({ name }) => tag(name));
		expect(rarestColor([...all, ...all].filter((_, i) => i !== 4))).toBe(
			'green'
		);
	});

	it('takes each typed name once, as the vault writes it', () => {
		const long = 'x'.repeat(MAX_TAG_NAME);
		const typed = [' RED ', 'red', '', ' ', 'New', 'new', `${long}y`];
		expect(uniqueNames(typed, [tag('red')])).toEqual(['red', 'New', long]);
	});

	it('gives each new name another colour, or the one from before', () => {
		const tags = [tag('red')];
		const colors = new Map([['b', 'mauve']]);
		expect(withColors(['Red', 'a', 'b', 'c'], tags, colors)).toEqual([
			tags[0],
			{ name: 'a', color: 'orange' },
			{ name: 'b', color: 'mauve' },
			{ name: 'c', color: 'amber' },
		]);
	});
});
