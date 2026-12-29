import type {
	Folder,
	Item,
	Note,
	Place,
	ReadableItem,
	Tag,
	Vault,
} from '../types/items';

const TYPE_ORDER = { folder: 0, bookmark: 1, note: 2 };
const MAX_TITLE = 60;
export const MAX_VAULT_NAME = 60;
// Would run script in whatever opens the address
const FORBIDDEN_PROTOCOLS = ['javascript:', 'data:', 'vbscript:'];

// The views leave out what does not open
export const readable = <T extends Item>(items: T[]) =>
	items.filter(
		(i): i is Exclude<T, { type: 'unreadable' }> => i.type !== 'unreadable'
	);

export const unreadableOf = <T extends Item>(items: T[]) =>
	items.filter(
		(i): i is Extract<T, { type: 'unreadable' }> => i.type === 'unreadable'
	);

export const byOrder = (a: ReadableItem, b: ReadableItem) =>
	TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || a.createdAt - b.createdAt;

const foldersOf = (items: ReadableItem[]) =>
	new Map(
		items
			.filter((i): i is Folder => i.type === 'folder')
			.map((f) => [f.id, f])
	);

// Whether `folder` is the one of a cycle which shows at the top
function startsCycle(folders: Map<string, Folder>, folder: Folder): boolean {
	const seen = new Set<string>();
	let next = folders.get(folder.parentId ?? '');
	while (next && !seen.has(next.id)) {
		if (next.id === folder.id) return true;
		if ((byOrder(next, folder) || next.id.localeCompare(folder.id)) < 0)
			return false;
		seen.add(next.id);
		next = folders.get(next.parentId ?? '');
	}
	return false;
}

// The folder in which an entry is shown. One whose folder is gone or does not
// open is shown at the top, and so is one folder of a cycle
const shownIn = (folders: Map<string, Folder>, i: ReadableItem) =>
	i.parentId !== null &&
	folders.has(i.parentId) &&
	!(i.type === 'folder' && startsCycle(folders, i))
		? i.parentId
		: null;

export function childrenOf<T extends ReadableItem>(
	items: T[],
	parentId: string | null
): T[] {
	const folders = foldersOf(items);
	return items.filter((i) => shownIn(folders, i) === parentId).sort(byOrder);
}

// `childrenOf` for all folders at once
export function groupByParent(
	items: ReadableItem[]
): Map<string | null, ReadableItem[]> {
	const folders = foldersOf(items);
	return Map.groupBy([...items].sort(byOrder), (i) => shownIn(folders, i));
}

// Depth first, every folder once. A folder whose parent is gone is a root, and
// so is the first one of a cycle: it must stay reachable to be repaired.
export function folderTree(
	items: ReadableItem[]
): { folder: Folder; depth: number }[] {
	const folders = items
		.filter((i): i is Folder => i.type === 'folder')
		.sort(byOrder);
	const ids = new Set(folders.map((f) => f.id));
	const seen = new Set<string>();
	const walk = (
		folder: Folder,
		depth: number
	): { folder: Folder; depth: number }[] => {
		if (seen.has(folder.id)) return [];
		seen.add(folder.id);
		return [
			{ folder, depth },
			...folders
				.filter((f) => f.parentId === folder.id)
				.flatMap((f) => walk(f, depth + 1)),
		];
	};
	const tree = folders
		.filter((f) => f.parentId === null || !ids.has(f.parentId))
		.flatMap((f) => walk(f, 0));
	// What is left is in a cycle
	return [...tree, ...folders.flatMap((f) => walk(f, 0))];
}

// Includes `id`; a Set visits every member once, so cycles end
export function descendantIds(items: ReadableItem[], id: string): string[] {
	const inside = Map.groupBy(items, (item) => item.parentId);
	const ids = new Set([id]);
	for (const parent of ids)
		for (const child of inside.get(parent) ?? []) ids.add(child.id);
	return [...ids];
}

export function canMove(
	items: ReadableItem[],
	id: string,
	target: string | null
): boolean {
	return target === null || !descendantIds(items, id).includes(target);
}

// Root first, as `childrenOf` nests them
export function folderPath(items: ReadableItem[], id: string | null): Folder[] {
	return pathIn(foldersOf(items), id);
}

function pathIn(folders: Map<string, Folder>, id: string | null): Folder[] {
	const path: Folder[] = [];
	let folder = folders.get(id ?? '');
	while (folder) {
		path.unshift(folder);
		if (startsCycle(folders, folder)) break;
		folder = folders.get(folder.parentId ?? '');
	}
	return path;
}

// Also of the folders inside: all links together, the oldest first
export function folderUrls(items: ReadableItem[], id: string): string[] {
	const ids = new Set(descendantIds(items, id));
	return items
		.filter((i) => i.type === 'bookmark')
		.filter((i) => i.parentId !== null && ids.has(i.parentId))
		.sort(byOrder)
		.map((i) => i.url);
}

// `folderUrls` of any folder, but goes through all entries only once
export function urlsOfFolders(items: ReadableItem[]): (id: string) => string[] {
	const sorted = [...items].sort(byOrder).map((item, at) => ({ item, at }));
	const inside = Map.groupBy(sorted, ({ item }) => item.parentId);
	return (id) => {
		// A Set visits every member once, so cycles end
		const ids = new Set([id]);
		const found: { url: string; at: number }[] = [];
		for (const parent of ids)
			for (const { item, at } of inside.get(parent) ?? []) {
				ids.add(item.id);
				if (item.type === 'bookmark') found.push({ url: item.url, at });
			}
		return found.sort((a, b) => a.at - b.at).map(({ url }) => url);
	};
}

const linesOf = (note: Note) =>
	note.content
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean);

export function titleOf(item: ReadableItem): string {
	if (item.type === 'folder') return item.name;
	if (item.type === 'bookmark') return item.title;
	return item.title?.trim() || (linesOf(item)[0]?.slice(0, MAX_TITLE) ?? '');
}

// The line below the title of a note
export function previewOf(note: Note): string {
	// Under a title of its own the text starts with its first line
	const line = linesOf(note)[note.title?.trim() ? 0 : 1];
	return line?.slice(0, MAX_TITLE) ?? '';
}

// Without those which are gone or have not arrived yet
export const tagsOf = (item: ReadableItem, tags: Tag[]): Tag[] =>
	tags
		.filter((tag) => item.type !== 'folder' && item.tags?.includes(tag.id))
		.sort((a, b) => a.name.localeCompare(b.name));

// Folders to choose from, as paths; never `without` or anything inside it
export function folderOptions(
	items: ReadableItem[],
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

const labelOf = (path: Folder[]) => path.map((f) => f.name).join(' / ');

export function folderLabel(items: ReadableItem[], id: string | null): string {
	return labelOf(folderPath(items, id));
}

// `folderLabel` of every folder, by id
export const labelsOf = (items: ReadableItem[]) => {
	const folders = foldersOf(items);
	return new Map(
		[...folders.keys()].map((id) => [id, labelOf(pathIn(folders, id))])
	);
};

// Where a new entry or folder goes when `folder` or `vault` is open: there, or into
// the first private one of `vaults` if it is in none of them: never unasked to others
export function placeIn(
	vaults: Vault[],
	folder?: Folder,
	vault?: Vault
): Place {
	const isIn = (id?: string) => vaults.some((v) => v.id === id);
	if (folder && isIn(folder.vaultId))
		return { vaultId: folder.vaultId, parentId: folder.id };
	const { id = '' } =
		(isIn(vault?.id) ? vault : vaults.find((v) => !v.shared)) ?? {};
	return { vaultId: id, parentId: null };
}

// Shown only where there are several
export const vaultLabel = (vaults: Vault[], id: string) =>
	vaults.length > 1 ? (vaults.find((v) => v.id === id)?.name ?? '') : '';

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
