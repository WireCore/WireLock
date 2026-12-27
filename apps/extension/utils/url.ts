import type { Bookmark, ReadableItem } from '../types/items';

const TRACKING = /^(utm_[^=]*|fbclid|gclid)(=|$)/i;
// Not a place in the page, but the page itself in some apps
const ROUTE = /^#(\/|!)/;

// Two addresses with the same key show the same page. For comparison only.
export function urlKey(url: string): string {
	let key: URL;
	try {
		key = new URL(url);
	} catch {
		return url;
	}
	if (!/^https?:$/.test(key.protocol)) return key.href;
	key.protocol = 'https:';
	key.hostname = key.hostname.replace(/^www\./, '');
	key.pathname = key.pathname.replace(/\/$/, '');
	// Not `searchParams`, which would write the others anew
	key.search = key.search
		.slice(1)
		.split('&')
		.filter((part) => !TRACKING.test(part))
		.join('&');
	if (!ROUTE.test(key.hash)) key.hash = '';
	return key.href;
}

// The bookmarks of an address, the newest first
export function findSame(items: ReadableItem[], url: string): Bookmark[] {
	const key = urlKey(url);
	return items
		.filter(
			(i): i is Bookmark => i.type === 'bookmark' && urlKey(i.url) === key
		)
		.sort((a, b) => b.createdAt - a.createdAt);
}

const byAge = (a: Bookmark, b: Bookmark) =>
	a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);

// Bookmarks which share their address, unless all of them are to be kept: the
// older ones first, and the group with the newest entry first. Each vault of `shared`
// is a place of its own, as merging must not cross its border.
export function duplicateGroups(
	items: ReadableItem[],
	shared: string[] = []
): Bookmark[][] {
	const bookmarks = items.filter((i) => i.type === 'bookmark');
	const placeOf = (id: string) => (shared.includes(id) ? id : '');
	const keyOf = (i: Bookmark) => `${placeOf(i.vaultId)} ${urlKey(i.url)}`;
	return [...Map.groupBy(bookmarks, keyOf).values()]
		.filter((group) => group.length > 1 && !group.every((i) => i.keep))
		.map((group) => group.sort(byAge))
		.sort((a, b) => byAge(b.at(-1)!, a.at(-1)!));
}
