// What an import adds to a vault
import { randomId } from '@wirelock/core';
import type { ReadableItem, Tag } from '../types/items';
import type { ImportNode } from './bookmarksHtml';
import { groupByParent, normalizeUrl, shortUrl } from './items';
import { MAX_TAG_NAME, countColors, tagFinder, tagKey } from './tags';
import { urlKey } from './url';

// Deeper folders become neighbours of the one on this level
const MAX_DEPTH = 50;

export interface ImportPlan {
	// To write: bookmarks and new folders
	items: ReadableItem[];
	newTags: Tag[];
	// Bookmarks: `found` is the sum of the next three
	found: number;
	added: number;
	existing: number;
	// Their address cannot be saved
	skipped: number;
	// New ones
	folders: number;
	// Names of tags which are too long and get cut
	shortened: number;
}

export const countBookmarks = (node: ImportNode): number =>
	node.type === 'bookmark'
		? 1
		: (node.children ?? []).reduce((n, c) => n + countBookmarks(c), 0);

// `items` and `tags`: of all open vaults. `unnamed`: for a folder without a name
export function planImport(
	nodes: ImportNode[],
	target: { vaultId: string; items: ReadableItem[]; tags: Tag[] },
	unnamed: string
): ImportPlan {
	const { vaultId, tags } = target;
	const now = Date.now();
	const items: ReadableItem[] = [];
	const known = new Set(
		target.items.flatMap((i) =>
			i.type === 'bookmark' ? urlKey(i.url) : []
		)
	);
	let found = 0;
	let skipped = 0;

	// By parent and name, the first one of several
	const folders = new Map<string | null, Map<string, string>>();
	const foldersAt = (parentId: string | null) => {
		let names = folders.get(parentId);
		if (!names) folders.set(parentId, (names = new Map<string, string>()));
		return names;
	};
	const there = groupByParent(
		target.items.filter((i) => i.type === 'folder' && i.vaultId === vaultId)
	);
	for (const [parentId, children] of there)
		for (const child of children) {
			const names = foldersAt(parentId);
			if (child.type === 'folder' && !names.has(child.name.trim()))
				names.set(child.name.trim(), child.id);
		}

	const finder = tagFinder(tags, vaultId);
	const colors = countColors(tags.filter((tag) => tag.vaultId === vaultId));
	const tagIds = new Map<string, string>();
	const shortened = new Set<string>();
	const tagId = (input: string) => {
		const full = input.trim();
		const name = full.slice(0, MAX_TAG_NAME).trim();
		if (name !== full) shortened.add(tagKey(full));
		const key = tagKey(name);
		let id = tagIds.get(key);
		if (!id) {
			const color = colors.rarest();
			const before = finder.created.length;
			id = finder.named({ name, color });
			if (finder.created.length > before) colors.add(color);
			tagIds.set(key, id);
		}
		return id;
	};

	const base = ({ createdAt }: ImportNode, parentId: string | null) => ({
		id: randomId(),
		vaultId,
		parentId,
		createdAt:
			createdAt && createdAt > 0 && createdAt <= now ? createdAt : now,
	});

	function addBookmark(node: ImportNode, parentId: string | null) {
		found++;
		// `place:` is a query of Firefox, not an address
		const address = node.url ?? '';
		const url = /^\s*place:/i.test(address) ? null : normalizeUrl(address);
		if (!url) return void skipped++;
		if (known.has(urlKey(url))) return;
		items.push({
			...base(node, parentId),
			type: 'bookmark',
			title: node.title.trim() || shortUrl(url),
			url,
			...(node.note?.trim() && { note: node.note.trim() }),
			...(node.tags?.length && {
				tags: [...new Set(node.tags.map(tagId))],
			}),
		});
	}

	// `path`: the ids of the folders above, beginning with the vault
	function addFolder(node: ImportNode, path: (string | null)[]) {
		const above = path.slice(0, MAX_DEPTH);
		const parentId = above.at(-1) ?? null;
		const children = node.children ?? [];
		const name = node.title.trim() || unnamed;
		const names = foldersAt(parentId);
		const before = items.length;
		let id = names.get(name);
		const isNew = id === undefined;
		if (id === undefined) {
			const folder = base(node, parentId);
			id = folder.id;
			names.set(name, id);
			items.push({ ...folder, type: 'folder', name });
		}
		addAll(children, [...above, id]);
		// Nothing of what it holds is new
		if (isNew && children.length > 0 && items.length === before + 1) {
			items.pop();
			names.delete(name);
		}
	}

	function addAll(all: ImportNode[], path: (string | null)[]) {
		for (const node of all)
			if (node.type === 'folder') addFolder(node, path);
			else addBookmark(node, path.at(-1) ?? null);
	}
	addAll(nodes, [null]);

	const added = items.filter((i) => i.type === 'bookmark').length;
	return {
		items,
		newTags: finder.created,
		found,
		added,
		existing: found - added - skipped,
		skipped,
		folders: items.length - added,
		shortened: shortened.size,
	};
}
