// What an import or a backup adds to the store
import {
	copyId,
	isBackupItem,
	isDate,
	randomId,
	type BackupContent,
	type BackupItem,
	type ItemContent,
	type TagContent,
} from '@wirelock/core';
import type {
	Bookmark,
	Folder,
	Place,
	ReadableItem,
	Tag,
	Trashed,
	Vault,
} from '../types/items';
import type { ImportNode } from './bookmarksHtml';
import { MAX_VAULT_NAME, groupByParent, normalizeUrl, shortUrl } from './items';
import { MAX_TAG_NAME, countColors, tagFinder, tagKey } from './tags';
import { backupTime, isExpired } from './trash';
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

// The folders of a vault by parent and name, the first one of several.
// `without`: ids of those which are not to be found, but hold others
function folderNames(
	items: ReadableItem[],
	vaultId: string,
	without = new Set<string>()
) {
	const folders = new Map<string | null, Map<string, string>>();
	const foldersAt = (parentId: string | null) => {
		let names = folders.get(parentId);
		if (!names) folders.set(parentId, (names = new Map<string, string>()));
		return names;
	};
	const there = groupByParent(
		items.filter((i) => i.type === 'folder' && i.vaultId === vaultId)
	);
	for (const [parentId, children] of there)
		for (const child of children) {
			const names = foldersAt(parentId);
			if (
				child.type === 'folder' &&
				!without.has(child.id) &&
				!names.has(child.name.trim())
			)
				names.set(child.name.trim(), child.id);
		}
	return foldersAt;
}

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

	const foldersAt = folderNames(target.items, vaultId);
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

// What happens to an entry which is there already
export type OnDuplicate = 'keep' | 'both' | 'replace';

export interface RestorePlan {
	// New ones
	vaults: Pick<Vault, 'id' | 'name'>[];
	// To write: new ones, and replaced ones under the id they have
	items: ReadableItem[];
	trash: (ReadableItem & { deletedAt: number })[];
	// New ones, and those which get another colour
	tags: Tag[];
	// Bookmarks and notes, also in the trash
	added: number;
	replaced: number;
	kept: number;
	// Entries of any type which are damaged, which no form would take or which
	// have expired
	skipped: number;
}

type EntryContent = Exclude<ItemContent, TagContent>;
interface Saved<T extends ItemContent = EntryContent> {
	id: string;
	content: T;
	t?: number;
}
const isSaved =
	<T extends ItemContent['type']>(...types: T[]) =>
	(
		item: Saved<ItemContent>
	): item is Saved<Extract<ItemContent, { type: T }>> =>
		types.some((type) => type === item.content.type);

const cut = (name: string, max: number) => name.trim().slice(0, max).trim();

// Only the fields we know, always in the same order. None if no form would take
// it: the backup may be made by anyone.
function fitting(content: ItemContent): ItemContent | null {
	const { type, parentId, createdAt } = content;
	if (!isDate(createdAt)) return null;
	const base = { parentId, createdAt };
	if (type === 'folder' || type === 'tag') {
		const { name } = content;
		if (!name.trim()) return null;
		return type === 'folder'
			? { ...base, type, name }
			: {
					...base,
					type,
					name: cut(name, MAX_TAG_NAME),
					color: content.color,
				};
	}
	const { tags } = content;
	if (type === 'note') {
		const { title, content: text } = content;
		return { ...base, type, title, content: text, tags };
	}
	const { title, note, keep } = content;
	const url = normalizeUrl(content.url);
	if (!url) return null;
	return {
		...base,
		type,
		title: title.trim() ? title : shortUrl(url),
		url,
		note,
		tags,
		keep,
	};
}

// An empty list of tags is the same as none
const comparable = (item: ReadableItem) =>
	JSON.stringify(fitting(item), (key, value: unknown) =>
		key === 'tags' && Array.isArray(value) && value.length === 0
			? undefined
			: value
	);
const isSame = (a: ReadableItem, b: ReadableItem) =>
	comparable(a) === comparable(b);

// Every folder after the one it is in. A ring is opened at one of its folders.
function topDown(
	folders: Saved[],
	folderOf: (item: Saved) => Saved | undefined
): Map<Saved, Saved | undefined> {
	const inside = Map.groupBy(folders, folderOf);
	const order = new Map<Saved, Saved | undefined>();
	const walk = (roots: Saved[]) => {
		for (const root of roots) order.set(root, undefined);
		const queue = [...roots];
		for (const folder of queue)
			for (const child of inside.get(folder) ?? [])
				if (!order.has(child)) {
					order.set(child, folder);
					queue.push(child);
				}
	};
	walk(inside.get(undefined) ?? []);
	for (const folder of folders) {
		if (order.has(folder)) continue;
		// Up into the ring, which it may only hang on
		let start = folder;
		for (const seen = new Set<Saved>(); !seen.has(start);) {
			seen.add(start);
			start = folderOf(start)!;
		}
		walk([start]);
	}
	return order;
}

// Where a folder of the backup is in the store
interface Placed {
	id: string;
	vaultId: string;
	depth: number;
	above?: Placed;
}

// What restoring `content`, as `openBackup` gives it, changes in the store.
// `takenIds`: of all vaults and entries there, also of other accounts and of
// what does not open. Without `now` nothing in the trash counts as expired.
export function planRestore(
	content: BackupContent,
	current: {
		vaults: Vault[];
		items: ReadableItem[];
		trash: Trashed[];
		tags: Tag[];
		takenIds: Set<string>;
	},
	mode: OnDuplicate,
	now?: number
): RestorePlan {
	const plan: RestorePlan = {
		vaults: [],
		items: [],
		trash: [],
		tags: [],
		added: 0,
		replaced: 0,
		kept: 0,
		skipped: 0,
	};
	const taken = new Set(current.takenIds);
	const savedIds = new Set(
		content.vaults.flatMap((vault) => [
			vault.id,
			// Not checked yet
			...vault.items.map((item: BackupItem | null) => item?.id),
		])
	);
	// What cannot have its own id gets that of the first copy which is free, so
	// that restoring again finds it there. "Both" makes another copy every time.
	function freeId(
		wanted: string,
		fits: (id: string) => boolean = () => true
	) {
		for (let n = 0; ; n++) {
			const id =
				n > 0 && mode === 'both' ? randomId() : copyId(wanted, n);
			if (taken.has(id) || !fits(id)) continue;
			// Another entry of the backup, which will want it
			if (n > 0 && savedIds.has(id)) continue;
			taken.add(id);
			return id;
		}
	}
	// What has the id `wanted` in the store, or the one it got from `freeId`
	function findStored<T>(
		wanted: string,
		find: (id: string) => T | undefined
	): T | undefined {
		for (let n = 0; ; n++) {
			const id = copyId(wanted, n);
			if (n > 0 && savedIds.has(id)) continue;
			const found = find(id);
			if (found !== undefined) return found;
			// Its own one may be free by now, or did not fit
			if (n > 0 && !current.takenIds.has(id)) return undefined;
		}
	}

	// By id, else by name one which no other vault of the backup has by id
	const known = new Set(current.vaults.map((vault) => vault.id));
	const vaultIds = new Map(
		content.vaults.map((vault) => [
			vault.id,
			findStored(vault.id, (id) => (known.has(id) ? id : undefined)),
		])
	);
	const byId = new Set(vaultIds.values());
	const others = current.vaults.filter((vault) => !byId.has(vault.id));
	function vaultFor(vault: BackupContent['vaults'][number]): string {
		const stored = vaultIds.get(vault.id);
		if (stored) return stored;
		const name = cut(vault.name, MAX_VAULT_NAME);
		const at = others.findIndex((other) => other.name.trim() === name);
		if (at >= 0) return others.splice(at, 1)[0].id;
		const id = freeId(vault.id);
		plan.vaults.push({ id, name });
		return id;
	}

	const seen = new Set<string>();
	const parts = content.vaults.map((vault) => ({
		vaultId: vaultFor(vault),
		all: vault.items.flatMap((item): Saved<ItemContent>[] => {
			const fits =
				isBackupItem(item) &&
				!seen.has(item.id) &&
				fitting(item.content);
			if (fits) seen.add(item.id);
			if (
				!fits ||
				(now !== undefined &&
					fits.type !== 'tag' &&
					isExpired(item.t, now))
			) {
				plan.skipped++;
				return [];
			}
			return [{ id: item.id, content: fits, t: item.t }];
		}),
	}));

	const storedTags = new Map(current.tags.map((tag) => [tag.id, tag]));
	const savedTags = new Map(
		parts.flatMap(({ all }) =>
			all.filter(isSaved('tag')).map((tag) => [tag.id, tag])
		)
	);
	const finders = new Map<string, ReturnType<typeof tagFinder>>();
	const tagIds = new Map<string, string>();
	// The tag of the backup in the vault `vaultId`: by id, by name or new
	function tagIn(vaultId: string, { id, content }: Saved<TagContent>) {
		const key = `${vaultId} ${id}`;
		let found = tagIds.get(key);
		if (found) return found;
		let finder = finders.get(vaultId);
		if (!finder)
			finders.set(vaultId, (finder = tagFinder(current.tags, vaultId)));
		found =
			findStored(id, (at) =>
				storedTags.get(at)?.vaultId === vaultId ? at : undefined
			) ??
			finder.named(content, {
				id: freeId(id),
				createdAt: content.createdAt,
			});
		tagIds.set(key, found);
		return found;
	}
	const coloured = new Set<string>();
	for (const { vaultId, all } of parts)
		for (const tag of all.filter(isSaved('tag'))) {
			const { color } = tag.content;
			const stored = storedTags.get(tagIn(vaultId, tag));
			if (mode !== 'replace' || !stored || coloured.has(stored.id))
				continue;
			coloured.add(stored.id);
			if (stored.color !== color) plan.tags.push({ ...stored, color });
		}

	const active = new Map(current.items.map((i) => [i.id, i]));
	const deleted = new Map(current.trash.map((i) => [i.id, i]));
	// The entry of the store which has the same id, wherever it is now. One in
	// the trash only is the same if it was deleted at the same time.
	const sameId = ({ id, content, t }: Saved) =>
		findStored(id, (at) => {
			const gone = deleted.get(at);
			return [
				active.get(at),
				gone && backupTime(gone.deletedAt) === t ? gone : undefined,
			].find((i): i is ReadableItem => i?.type === content.type);
		});
	const savedParents = new Map(
		parts.flatMap(({ all }) =>
			all
				.filter(isSaved('folder'))
				.filter((i) => i.t === undefined)
				.map((i) => [i.id, i.content.parentId])
		)
	);
	// Whether an entry of the store names a folder which is missing there and
	// comes back with its id: the entry then shows somewhere else
	const isWaiting = ({ id, parentId }: ReadableItem) =>
		parentId !== null &&
		!active.has(parentId) &&
		savedParents.has(parentId) &&
		!isInside(parentId, id, savedParents);
	// An entry may name a tag or folder which is gone or has not arrived yet.
	// That is no difference: `item` cannot name it.
	function isUnchanged(stored: ReadableItem, item: ReadableItem): boolean {
		const { parentId } = stored;
		const same = { ...stored };
		if (
			parentId !== item.parentId &&
			!isWaiting(stored) &&
			active.get(parentId ?? '')?.type !== 'folder'
		)
			same.parentId = null;
		if (same.type !== 'folder' && item.type !== 'folder')
			same.tags = same.tags?.filter(
				(id) => storedTags.has(id) || item.tags?.includes(id)
			);
		return isSame(same, item);
	}
	// Those which an entry of the backup has by id, not by its address or name
	const claimed = new Set(
		parts.flatMap(({ all }) =>
			all
				.filter(isSaved('folder', 'bookmark', 'note'))
				.flatMap((i) =>
					i.t === undefined ? (sameId(i)?.id ?? []) : []
				)
		)
	);

	const waiting = current.items.filter(isWaiting).map((i) => i.id);

	// Where everything is after the restore. An entry of the store may name a
	// folder which is missing there, and which the backup brings back.
	const parents = new Map(
		[...current.items, ...current.trash].map((i) => [i.id, i.parentId])
	);
	function isInside(
		start: string | null,
		id: string,
		folders = parents
	): boolean {
		const seen = new Set<string>();
		for (
			let at = start;
			at && !seen.has(at);
			at = folders.get(at) ?? null
		) {
			if (at === id) return true;
			seen.add(at);
		}
		return false;
	}

	for (const { vaultId, all } of parts) {
		const folders = all.filter(isSaved('folder'));
		const byId = new Map<string | null, Saved>(
			folders.map((folder) => [folder.id, folder])
		);
		// Nothing active is in a folder in the trash
		const folderOf = ({ content, t }: Saved) => {
			const folder = byId.get(content.parentId);
			return t === undefined && folder?.t !== undefined
				? undefined
				: folder;
		};
		const namesAt = folderNames(
			current.items,
			vaultId,
			new Set([...(mode === 'replace' ? claimed : []), ...waiting])
		);
		const byUrl = Map.groupBy(
			current.items.filter(
				(i): i is Bookmark =>
					i.type === 'bookmark' && i.vaultId === vaultId
			),
			(i) => urlKey(i.url)
		);

		const put = (
			{ content, t }: Saved,
			to: Place & { id: string },
			stored?: ReadableItem
		) => {
			const item: ReadableItem = { ...content, ...to };
			if (item.type !== 'folder' && item.tags)
				item.tags = [
					...new Set(
						item.tags.flatMap((id) => {
							const tag = savedTags.get(id);
							return tag ? tagIn(to.vaultId, tag) : [];
						})
					),
				];
			const entry = item.type === 'folder' ? 0 : 1;
			if (stored && isUnchanged(stored, item)) plan.kept += entry;
			else {
				if (stored) plan.replaced += entry;
				else plan.added += entry;
				parents.set(item.id, item.parentId);
				if (t === undefined) plan.items.push(item);
				else plan.trash.push({ ...item, deletedAt: t });
			}
		};
		// Never into another vault: one which went there keeps its place
		const replace = (
			item: Saved,
			stored: ReadableItem,
			parentId: string | null
		) =>
			put(
				item,
				{
					id: stored.id,
					vaultId: stored.vaultId,
					parentId:
						stored.vaultId === vaultId ? parentId : stored.parentId,
				},
				stored
			);

		const places = new Map<Saved, Placed>();
		for (const [folder, parent] of topDown(folders, folderOf)) {
			let above = parent && places.get(parent);
			if (above && above.depth >= MAX_DEPTH) above = above.above;
			if (above?.vaultId !== vaultId) above = undefined;
			const parentId = above?.id ?? null;
			const isActive = folder.t === undefined;
			const name = (folder.content as Folder).name.trim();
			const same =
				isActive || mode !== 'both' ? sameId(folder) : undefined;
			const there =
				same?.id ??
				(isActive ? namesAt(parentId).get(name) : undefined);
			// Under its own id it could close a ring
			const id =
				there ?? freeId(folder.id, (free) => !isInside(parentId, free));
			if (!there) put(folder, { id, vaultId, parentId });
			else if (same && isActive && mode === 'replace')
				replace(
					folder,
					same,
					// Only where the store has a ring: this opens it
					isInside(parentId, same.id) ? null : parentId
				);
			places.set(folder, {
				id,
				vaultId: same?.vaultId ?? vaultId,
				depth: (above?.depth ?? 0) + 1,
				above,
			});
		}

		for (const item of all.filter(isSaved('bookmark', 'note'))) {
			const folder = folderOf(item);
			const place = folder && places.get(folder);
			const parentId = place?.vaultId === vaultId ? place.id : null;
			const isActive = item.t === undefined;
			let same = mode === 'both' ? undefined : sameId(item);
			if (!same && isActive && mode !== 'both') {
				const { content } = item;
				same = (
					(content.type === 'bookmark' &&
						byUrl.get(urlKey(content.url))) ||
					[]
				).find((i) => mode === 'keep' || !claimed.has(i.id));
			}
			if (!same) {
				const id = freeId(item.id);
				put(item, { id, vaultId, parentId });
			} else if (isActive && mode === 'replace') {
				claimed.add(same.id);
				replace(item, same, parentId);
			} else plan.kept++;
		}
	}

	for (const { created } of finders.values()) plan.tags.push(...created);
	return plan;
}
