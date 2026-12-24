import type { Folder, Item } from '../types/items';

const TYPE_ORDER = { folder: 0, bookmark: 1, note: 2 };
const MAX_TITLE = 60;
// Would run script in whatever opens the address
const FORBIDDEN_PROTOCOLS = ['javascript:', 'data:', 'vbscript:'];

export function childrenOf(items: Item[], parentId: string | null): Item[] {
	return items
		.filter((i) => i.parentId === parentId)
		.sort(
			(a, b) =>
				TYPE_ORDER[a.type] - TYPE_ORDER[b.type] ||
				a.createdAt - b.createdAt
		);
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
