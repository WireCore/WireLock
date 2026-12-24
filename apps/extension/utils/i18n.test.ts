import { describe, expect, it } from 'vitest';
import de from '../locales/de.json';
import en from '../locales/en.json';
import messagesDe from '../public/_locales/de/messages.json';
import messagesEn from '../public/_locales/en/messages.json';

// Every text with its key path, e.g. `description.message`
function texts(value: object, prefix = ''): [string, unknown][] {
	return Object.entries(value).flatMap(([key, child]) =>
		typeof child === 'object' && child !== null
			? texts(child as object, `${prefix}${key}.`)
			: [[`${prefix}${key}`, child]]
	);
}

describe.each([
	['locales', de, en],
	['_locales messages', messagesDe, messagesEn],
])('%s', (_name, german, english) => {
	it('has the same keys in German and English, none empty', () => {
		const keys = (value: object) =>
			texts(value)
				.map(([key]) => key)
				.sort();
		expect(keys(german)).toEqual(keys(english));

		for (const [key, text] of [...texts(german), ...texts(english)]) {
			expect(String(text).trim(), key).not.toBe('');
		}
	});
});
