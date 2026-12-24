// Search over the decrypted entries; only in memory, nothing is written
import type { ReadableItem, Tag } from '../types/items';
import { shortUrl, tagsOf, titleOf } from './items';
import { tagKey } from './tags';

export interface Filter {
	query: string;
	// As `tagKey` gives them
	tagKeys: string[];
}

// Without case and accents, `ß` as `ss`
const fold = (text: string) =>
	text
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replaceAll('ß', 'ss');

function decoded(url: string): string {
	try {
		return decodeURI(url);
	} catch {
		return url;
	}
}

// Stored addresses name an umlaut domain in punycode, and the platform has no
// way back: the typed word goes there instead.
// shortcut: whole labels only, so `müll` does not find `müller.de`; decode
// punycode here if that is missed
function punycode(word: string): string | undefined {
	// eslint-disable-next-line no-control-regex
	if (!/[^\x00-\x7f]/.test(word)) return;
	try {
		// Lower case also for the escapes of a path, as the folded text has them
		return shortUrl(
			new URL(`https://${shortUrl(word.toLowerCase())}`).href
		).toLowerCase();
	} catch {
		return;
	}
}

// One tag per name, written and coloured as the oldest of its vaults' tags
export function tagChoices(
	tags: Tag[]
): { key: string; name: string; color: string }[] {
	const all = new Map(
		[...tags]
			.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
			.map(({ name, color }) => [
				tagKey(name),
				{ key: tagKey(name), name, color },
			])
	);
	return [...all.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Folds the text of the entries once, to be searched with every key press
export function searchIndex(items: ReadableItem[], tags: Tag[]) {
	const entries = items.flatMap((item) => {
		if (item.type === 'folder') return [];
		const own = tagsOf(item, tags).map((tag) => tag.name);
		const address = item.type === 'bookmark' ? item.url : '';
		return {
			item,
			tagKeys: new Set(own.map(tagKey)),
			text: fold(
				[
					titleOf(item),
					item.type === 'bookmark' ? item.note : item.content,
					...own,
				].join('\n')
			),
			address: fold(`${address}\n${decoded(address)}`),
		};
	});

	return ({ query, tagKeys }: Filter) => {
		const words = query
			.split(/\s+/)
			.filter(Boolean)
			.map((word) => {
				const host = punycode(word);
				return { word: fold(word), host };
			});
		return entries
			.filter(
				(entry) =>
					tagKeys.every((key) => entry.tagKeys.has(key)) &&
					words.every(
						({ word, host }) =>
							entry.text.includes(word) ||
							entry.address.includes(word) ||
							(!!host && entry.address.includes(host))
					)
			)
			.map((entry) => entry.item);
	};
}

export const searchEntries = (
	items: ReadableItem[],
	tags: Tag[],
	filter: Filter
) => searchIndex(items, tags)(filter);
