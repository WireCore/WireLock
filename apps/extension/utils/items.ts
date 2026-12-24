import type { Folder, Item, Note } from '../types/items';

const TYPE_ORDER = { folder: 0, bookmark: 1, note: 2 };
const MAX_TITLE = 60;
// Would run script in whatever opens the address
const FORBIDDEN_PROTOCOLS = ['javascript:', 'data:', 'vbscript:'];

export const byOrder = (a: Item, b: Item) =>
	TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || a.createdAt - b.createdAt;

export function childrenOf(items: Item[], parentId: string | null): Item[] {
	return items.filter((i) => i.parentId === parentId).sort(byOrder);
}

// Depth first; a folder whose parent is gone is a root
export function folderTree(items: Item[]): { folder: Folder; depth: number }[] {
	const folders = items
		.filter((i): i is Folder => i.type === 'folder')
		.sort(byOrder);
	const ids = new Set(folders.map((f) => f.id));
	const below = (
		parentId: string | null,
		depth: number
	): { folder: Folder; depth: number }[] =>
		folders
			.filter(
				(f) =>
					(f.parentId !== null && ids.has(f.parentId)
						? f.parentId
						: null) === parentId
			)
			.flatMap((folder) => [
				{ folder, depth },
				...below(folder.id, depth + 1),
			]);
	return below(null, 0);
}

// Includes `id`; a Set visits every member once, so cycles end
export function descendantIds(items: Item[], id: string): string[] {
	const ids = new Set([id]);
	for (const parent of ids) {
		for (const item of items) {
			if (item.parentId === parent) ids.add(item.id);
		}
	}
	return [...ids];
}

export function canMove(
	items: Item[],
	id: string,
	target: string | null
): boolean {
	return target === null || !descendantIds(items, id).includes(target);
}

// Root first
export function folderPath(items: Item[], id: string | null): Folder[] {
	const path: Folder[] = [];
	const seen = new Set<string>();
	while (id !== null && !seen.has(id)) {
		seen.add(id);
		const folder = items.find((i) => i.id === id);
		if (folder?.type !== 'folder') break;
		path.unshift(folder);
		id = folder.parentId;
	}
	return path;
}

export function folderUrls(items: Item[], id: string): string[] {
	const ids = new Set(descendantIds(items, id));
	return items.flatMap((i) =>
		i.type === 'bookmark' && i.parentId !== null && ids.has(i.parentId)
			? [i.url]
			: []
	);
}

export function titleOf(item: Item): string {
	if (item.type === 'folder') return item.name;
	if (item.type === 'bookmark') return item.title;
	const line = item.content.split('\n').find((l) => l.trim()) ?? '';
	return line.trim().slice(0, MAX_TITLE);
}

// The line below the title of a note
export function previewOf(note: Note): string {
	const [, second = ''] = note.content.split('\n').filter((l) => l.trim());
	return second.trim().slice(0, MAX_TITLE);
}

// Folders to choose from, as paths; never `without` or anything inside it
export function folderOptions(
	items: Item[],
	without?: string
): { value: string; label: string }[] {
	const gone = new Set(without ? descendantIds(items, without) : []);
	return items
		.filter((i) => i.type === 'folder' && !gone.has(i.id))
		.map((folder) => ({
			value: folder.id,
			label: folderLabel(items, folder.id),
		}))
		.sort((a, b) => a.label.localeCompare(b.label));
}

export function folderLabel(items: Item[], id: string | null): string {
	return folderPath(items, id)
		.map((f) => f.name)
		.join(' / ');
}

export function longDate(time: number, locale: string): string {
	return new Intl.DateTimeFormat(locale, { dateStyle: 'long' }).format(time);
}

export function shortUrl(url: string): string {
	return url.replace(/^https?:\/\//, '').replace(/\/$/, '');
}

export function domainOf(url: string): string {
	try {
		return new URL(url).hostname || url;
	} catch {
		return url;
	}
}

export function normalizeUrl(input: string): string | null {
	const text = input.trim();
	if (!text) return null;
	// `host:8080` looks like a scheme but is none
	const hasScheme =
		/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/:]+:\d+([/?#]|$)/.test(text);
	try {
		const url = new URL(hasScheme ? text : `https://${text}`);
		return FORBIDDEN_PROTOCOLS.includes(url.protocol) ? null : url.href;
	} catch {
		return null;
	}
}
