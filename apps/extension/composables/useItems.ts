import { shallowRef, watch } from 'vue';
import {
	MAX_TIME,
	createVault as newVault,
	isDate,
	randomId,
	sealItem,
	withVaultName,
	type BackupContent,
	type BackupItem,
} from '@wirelock/core';
import type {
	Item,
	NewTag,
	Place,
	ReadableItem,
	Tag,
	Trashed,
	Vault,
} from '../types/items';
import {
	MAX_VAULT_NAME,
	canMove,
	descendantIds,
	readable,
} from '../utils/items';
import { isElsewhere, openContent, openItems, openVaults } from '../utils/open';
import {
	ITEM,
	VAULT,
	StorageError,
	readRecords,
	writeRecords,
	type Records,
} from '../utils/records';
import { report } from '../utils/report';
import { MAX_TAG_NAME, tagFinder, tagKey } from '../utils/tags';
import { planRestore, type OnDuplicate } from '../utils/transfer';
import { isTrashed, purgeExpired, trashGroup } from '../utils/trash';
import { urlKey } from '../utils/url';
import {
	areaName,
	areaOf,
	storedMethod,
	withItemsLock,
	withVaultLock,
} from '../utils/vault';
import { useAuth } from './useAuth';
import { useApp } from './useApp';

type State = Awaited<ReturnType<typeof current>>;
interface Written {
	items: ReadableItem[];
	// Created along with them
	tags: Tag[];
}

const { userKey, accountId, confirmVault } = useAuth();

// Singletons: one store per page. Shallow, as every change replaces the list:
// thousands of entries as reactive objects would make the page stall
const _items = shallowRef<Item[]>([]);
const _trash = shallowRef<Trashed[]>([]);
const _tags = shallowRef<Tag[]>([]);
const _vaults = shallowRef<Vault[]>([]);
let listening = false;
let generation = 0;
let newest: Promise<void>;
let clearing: Promise<void> | undefined;

// Nothing readable stays behind when the page locks
watch(
	accountId,
	() => {
		_items.value = [];
		_trash.value = [];
		_tags.value = [];
		_vaults.value = [];
		clearing = undefined;
	},
	{ flush: 'sync' }
);

const entriesOf = ({ items }: Records, vaultId: string) =>
	[...items].filter(([, item]) => item.v === vaultId).map(([id]) => id);

// Nothing new goes into a folder in the trash either
const isGone = (records: Records, id: string, vaultId: string) =>
	isElsewhere(records, id, vaultId) || isTrashed(records.items.get(id)?.t);

async function read(call: number) {
	if (!accountId.value || !userKey.value) throw new StorageError('locked');
	const opened = { accountId: accountId.value, userKey: userKey.value };
	// Once per unlock
	await (clearing ??= purgeExpired().catch(report));
	const records = await withItemsLock(async () =>
		readRecords(areaOf(await storedMethod()))
	);
	const vaults = await openVaults(records, opened);
	const { items, trash, tags } = await openItems(records, vaults, opened);
	// A newer call has read newer data, and a locked page shows nothing
	if (call !== generation || accountId.value !== opened.accountId) return;
	_items.value = items;
	_trash.value = trash;
	_tags.value = tags;
	_vaults.value = [...vaults]
		.map(([id, { name }]) => ({
			id,
			name,
			size:
				entriesOf(records, id).length -
				tags.filter((tag) => tag.vaultId === id).length,
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
}

// A superseded call ends as the newest one does: only then are the items there
function load(): Promise<void> {
	const call = ++generation;
	return (newest = read(call).then(
		() => (call === generation ? undefined : newest),
		(error: unknown) => {
			if (call === generation) throw error;
			return newest;
		}
	));
}

// Call inside the items lock. What is stored now, for a page that is still open
async function current() {
	const method = await storedMethod();
	const opened = await confirmVault(areaOf(method));
	if (!opened) throw new StorageError('locked');
	const records = await readRecords(areaOf(method));
	const vaults = await openVaults(records, opened);
	return { method, opened, records, vaults };
}

// Call inside the items lock. A folder which changes its vault takes along what
// opens inside it, and one in the trash brings back what was deleted along with
// it, also both at once. Tags follow into another vault by name; missing ones
// and `newTags` of `item` are created, those named in `removedTags` leave it.
// All in one write: a refused one changes nothing.
async function write(
	{ method, opened, records, vaults }: State,
	item: ReadableItem,
	newTags: NewTag[] = [],
	removedTags: string[] = []
): Promise<Written> {
	const { vaultId } = item;
	const vault = vaults.get(vaultId);
	if (!vault) throw new StorageError('noVault');
	let written = [item];
	const stored = records.items.get(item.id);
	const from = stored?.v;
	const back = isTrashed(stored?.t);
	const moved = !!from && from !== vaultId;
	const takesAlong = item.type === 'folder' && (back || moved);
	let created: Tag[] = [];
	if (
		takesAlong ||
		newTags.length > 0 ||
		removedTags.length > 0 ||
		tagIds(item).some((id) => records.items.get(id)?.v !== vaultId)
	) {
		const { items, trash, tags } = await openItems(records, vaults, opened);
		if (takesAlong) {
			const deleted = back ? readable(trashGroup(trash, item.id)) : [];
			const live = moved
				? readable(items).filter((i) => i.vaultId === from)
				: [];
			const inside = new Set(
				descendantIds([...deleted, ...live], item.id)
			);
			inside.delete(item.id);
			for (const child of live)
				if (inside.has(child.id)) written.push({ ...child, vaultId });
			for (const { id } of deleted) {
				const record = records.items.get(id);
				// Without the `deletedAt` of the list
				const content =
					record && (await openContent(id, record, vaults));
				if (inside.has(id) && content && content.type !== 'tag')
					written.push({ ...content, id, vaultId });
			}
		}
		const finder = tagFinder(tags, vaultId);
		const names = new Set(removedTags.map(tagKey));
		const removed = new Set(
			tags.filter((i) => names.has(tagKey(i.name))).map((i) => i.id)
		);
		const added = newTags.map((tag) =>
			finder.named({
				...tag,
				name: checkedName(tag.name, MAX_TAG_NAME),
			})
		);
		written = written.map((i) => {
			// Comes back within its vault, as it is
			if (!moved && i.id !== item.id) return i;
			const own = i.id === item.id;
			const ids = tagIds(i);
			const more = own ? added : [];
			if (ids.length + more.length === 0) return i;
			const kept = own ? ids.filter((id) => !removed.has(id)) : ids;
			const all = [...finder.moved(kept, !moved), ...more];
			return { ...i, tags: [...new Set(all)] };
		});
		created = finder.created;
	}
	const sealed = await Promise.all([
		...written.map(async ({ id, vaultId, ...content }) => [
			ITEM + id,
			// What comes back within its vault stays as it is
			id !== item.id && vaultId === from
				? { ...records.items.get(id), t: undefined }
				: await sealItem(vaultId, vault.key, id, content),
		]),
		...created.map(async (tag) => [
			ITEM + tag.id,
			await sealTag(vault.key, tag),
		]),
	]);
	await writeRecords(
		method,
		Object.fromEntries(sealed) as Record<string, unknown>
	);
	return { items: written, tags: created };
}

const tagIds = (item: ReadableItem) =>
	(item.type !== 'folder' && item.tags) || [];

// `before`: fields of a later version, which stay
const sealTag = (
	key: CryptoKey,
	{ id, vaultId, name, color, createdAt }: Tag,
	before?: object
) =>
	sealItem(vaultId, key, id, {
		...before,
		type: 'tag',
		parentId: null,
		name,
		color,
		createdAt,
	});

// Shows what was written, unless the page has been locked meanwhile
function show(account: string, { items, tags }: Written) {
	if (accountId.value !== account) return;
	const ids = new Set([...items, ...tags].map((i) => i.id));
	_items.value = [..._items.value.filter((i) => !ids.has(i.id)), ...items];
	_trash.value = _trash.value.filter((i) => !ids.has(i.id));
	_tags.value = [..._tags.value.filter((i) => !ids.has(i.id)), ...tags];
}

// With `newTags` the tags of the stored entry are changed, not those of `item`,
// which another page may have changed since. A new one whose name is taken by
// now is that tag. `removedTags` are names.
async function save(
	item: ReadableItem,
	newTags?: NewTag[],
	removedTags?: string[]
): Promise<ReadableItem> {
	const { id, vaultId, ...fields } = item;
	const [written, account] = await withItemsLock(async () => {
		const state = await current();
		const { opened, records, vaults } = state;
		const stored = records.items.get(id);
		const before = stored && (await openContent(id, stored, vaults));
		if (
			newTags &&
			fields.type !== 'folder' &&
			(before?.type === 'bookmark' || before?.type === 'note')
		)
			fields.tags = before.tags;
		// Kept beside the entries of the address it had
		if (
			fields.type === 'bookmark' &&
			before?.type === 'bookmark' &&
			urlKey(before.url) !== urlKey(fields.url)
		)
			fields.keep = undefined;
		// No such folder in this vault. One which the entry has already may still
		// arrive through sync.
		if (
			fields.parentId !== null &&
			(isGone(records, fields.parentId, vaultId) ||
				(records.items.get(fields.parentId)?.v !== vaultId &&
					(stored?.v !== vaultId ||
						before?.parentId !== fields.parentId)))
		)
			fields.parentId = null;
		// Under the lock: another page may have moved the target into it
		const back = isTrashed(stored?.t);
		if (
			fields.type === 'folder' &&
			fields.parentId !== null &&
			(back || before?.parentId !== fields.parentId)
		) {
			const { items, trash } = await openItems(records, vaults, opened);
			const all = readable([...items, ...trashGroup(trash, id)]);
			if (!canMove(all, id, fields.parentId)) {
				if (!back) throw new StorageError('cycle');
				// As `restore` does
				fields.parentId = null;
			}
		}
		// Keeps what the caller does not know; `undefined` removes a field
		const content = Object.fromEntries(
			Object.entries({ ...before, ...fields }).filter(
				([, value]) => value !== undefined
			)
		) as unknown as typeof fields;
		return [
			await write(
				state,
				{ ...content, id, vaultId },
				newTags,
				removedTags
			),
			opened.accountId,
		] as const;
	});
	show(account, written);
	return written.items[0];
}

// What an import adds, with the tags it needs: all in one write or nothing
async function addAll(entries: ReadableItem[], newTags: Tag[]): Promise<void> {
	const [items, account] = await withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		const keyOf = (vaultId: string) => {
			const vault = vaults.get(vaultId);
			if (!vault) throw new StorageError('noVault');
			return vault.key;
		};
		const own = new Set(entries.map((i) => i.id));
		// Another page may have deleted or moved a folder
		const isThere = ({ vaultId, parentId }: ReadableItem) => {
			if (parentId === null || own.has(parentId)) return true;
			const folder = records.items.get(parentId);
			return folder?.v === vaultId && !isTrashed(folder.t);
		};
		const placed = entries.map((i) =>
			isThere(i) ? i : { ...i, parentId: null }
		);
		const sealed = await Promise.all([
			...placed.map(async ({ id, vaultId, ...content }) => [
				ITEM + id,
				await sealItem(vaultId, keyOf(vaultId), id, content),
			]),
			...newTags.map(async (tag) => [
				ITEM + tag.id,
				await sealTag(keyOf(tag.vaultId), tag),
			]),
		]);
		await writeRecords(
			method,
			Object.fromEntries(sealed) as Record<string, unknown>
		);
		return [placed, opened.accountId] as const;
	});
	show(account, { items, tags: newTags });
}

// All vaults of the account as they are stored now, with the trash. `unreadable`:
// how many entries are missing in it.
async function backupContent(): Promise<{
	content: BackupContent;
	unreadable: number;
}> {
	return withItemsLock(async () => {
		const { opened, records, vaults } = await current();
		const items = new Map(
			[...vaults.keys()].map((id) => [id, [] as BackupItem[]])
		);
		let unreadable = 0;
		await Promise.all(
			[...records.items].map(async ([id, record]) => {
				const account = records.vaults.get(record.v)?.account;
				if (account !== undefined && account !== opened.accountId)
					return;
				const content = await openContent(id, record, vaults);
				if (!content) return void unreadable++;
				// Restoring leaves out what has no date: this one never expires
				const t = isDate(record.t) ? record.t : MAX_TIME;
				items.get(record.v)?.push({
					id,
					content,
					...(isTrashed(record.t) && { t }),
				});
			})
		);
		const all = [...vaults].map(([id, { name }]) => ({
			id,
			name,
			items: items.get(id) ?? [],
		}));
		return { content: { vaults: all }, unreadable };
	});
}

// Into the open account: all in one write or nothing. The list follows with the
// next load.
function restoreBackup(content: BackupContent, mode: OnDuplicate) {
	return changeVaults(async ({ method, opened, records, vaults }) => {
		const { items, trash, tags } = await openItems(records, vaults, opened);
		const plan = planRestore(
			content,
			{
				vaults: [...vaults].map(([id, { name }]) => ({
					id,
					name,
					size: 0,
				})),
				items: readable(items),
				trash,
				tags,
				takenIds: new Set([
					...records.vaults.keys(),
					...records.items.keys(),
					// Vaults which may still arrive through sync
					...[...records.items.values()].map(({ v }) => v),
				]),
			},
			mode,
			Date.now()
		);
		const keys = new Map([...vaults].map(([id, { key }]) => [id, key]));
		const made = await Promise.all(
			plan.vaults.map(async ({ id, name }) => {
				const { accountId, userKey } = opened;
				const vault = await newVault(accountId, userKey, name, id);
				keys.set(id, vault.key);
				return [VAULT + id, vault.record] as const;
			})
		);
		const sealed = await Promise.all([
			...[...plan.items, ...plan.trash].map(async (item) => {
				const { id, vaultId, deletedAt, ...content } = {
					deletedAt: undefined,
					...item,
				};
				const record = await sealItem(
					vaultId,
					keys.get(vaultId)!,
					id,
					content
				);
				return [ITEM + id, { ...record, t: deletedAt }] as const;
			}),
			...plan.tags.map(async (tag) => {
				const stored = records.items.get(tag.id);
				const before =
					stored && (await openContent(tag.id, stored, vaults));
				const key = keys.get(tag.vaultId)!;
				return [
					ITEM + tag.id,
					await sealTag(key, tag, before ?? undefined),
				] as const;
			}),
		]);
		const written = Object.fromEntries<unknown>([...made, ...sealed]);
		await writeRecords(method, written);
		const { added, replaced, kept, skipped } = plan;
		const changed = Object.keys(written).length > 0;
		return { added, replaced, kept, skipped, changed };
	});
}

// Within its vault or into another one, folders with everything inside
async function moveItem(id: string, to: Place): Promise<void> {
	const nothing: Written = { items: [], tags: [] };
	const [written, account] = await withItemsLock(async () => {
		const state = await current();
		const { opened, records, vaults } = state;
		const { vaultId, parentId } = to;
		const { items } = await openItems(records, vaults, opened);
		const all = readable(items);
		const item = all.find((i) => i.id === id);
		if (!item) throw new Error('No such entry');
		// Also with a folder which has not arrived yet
		if (item.vaultId === vaultId && item.parentId === parentId)
			return [nothing, opened.accountId] as const;
		// First: its folders are gone with it
		if (!vaults.has(vaultId)) throw new StorageError('noVault');
		if (!canMove(all, id, parentId)) throw new StorageError('cycle');
		if (
			parentId !== null &&
			!all.some(
				(i) =>
					i.id === parentId &&
					i.type === 'folder' &&
					i.vaultId === vaultId
			)
		)
			throw new Error('No such folder');
		return [
			await write(state, { ...item, vaultId, parentId }),
			opened.accountId,
		] as const;
	});
	show(account, written);
}

// With everything inside, and tells whether it moved anything. The records stay
// as they are, but for the time. The list follows with the next load, not at
// once: a dialog has to close before the view it returns the focus to changes
async function moveToTrash(id: string): Promise<boolean> {
	return withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		const stored = records.items.get(id);
		// Another page was faster
		if (!stored || isTrashed(stored.t)) return false;
		const { items } = await openItems(records, vaults, opened);
		const all = readable(items);
		if (!all.some((i) => i.id === id)) throw new Error('No such entry');
		const t = Date.now();
		await writeRecords(
			method,
			Object.fromEntries(
				descendantIds(all, id).map((i) => [
					ITEM + i,
					{ ...records.items.get(i), t },
				])
			)
		);
		return true;
	});
}

// Call inside the items lock. Those of `ids` which are bookmarks outside the
// trash, as stored now
async function bookmarksOf({ records, vaults }: State, ids: string[]) {
	const all = await Promise.all(
		ids.map(async (id) => {
			const record = records.items.get(id);
			if (!record || isTrashed(record.t)) return [];
			const content = await openContent(id, record, vaults);
			return content?.type === 'bookmark'
				? [{ id, record, content }]
				: [];
		})
	);
	return all.flat();
}

// The chosen entry gets the notes and tags of the others, which go to the
// trash. The list follows as after `moveToTrash`.
async function mergeDuplicates(
	keepId: string,
	otherIds: string[]
): Promise<void> {
	await withItemsLock(async () => {
		const state = await current();
		const { method, opened, records, vaults } = state;
		const [chosen] = await bookmarksOf(state, [keepId]);
		const others = (await bookmarksOf(state, otherIds)).filter(
			({ content }) =>
				chosen && urlKey(content.url) === urlKey(chosen.content.url)
		);
		// Another page was faster
		if (others.length === 0) throw new StorageError('changed');
		const { v: vaultId } = chosen.record;
		const all = [chosen, ...others];

		const notes = new Set(
			all.map(({ content }) => content.note?.trim()).filter(Boolean)
		);
		const { tags } = others.some(({ content }) => content.tags?.length)
			? await openItems(records, vaults, opened)
			: { tags: [] };
		const finder = tagFinder(tags, vaultId);
		const names = new Map(tags.map((tag) => [tag.id, tagKey(tag.name)]));
		const seen = new Set<string>();
		const ids = all
			.flatMap(({ record, content }) =>
				finder.moved(content.tags ?? [], record.v === vaultId)
			)
			// By name: a vault can have two tags of the same one
			.filter((id) => {
				const name = names.get(id) ?? id;
				return !seen.has(name) && seen.add(name);
			});

		const { key } = vaults.get(vaultId)!;
		const t = Date.now();
		const sealed = await Promise.all(
			finder.created.map(async (tag) => [
				ITEM + tag.id,
				await sealTag(key, tag),
			])
		);
		await writeRecords(method, {
			...(Object.fromEntries(sealed) as Record<string, unknown>),
			...Object.fromEntries(
				others.map(({ id, record }) => [ITEM + id, { ...record, t }])
			),
			[ITEM + keepId]: await sealItem(vaultId, key, keepId, {
				...chosen.content,
				...(notes.size > 0 && { note: [...notes].join('\n\n') }),
				...(ids.length > 0 && { tags: ids }),
			}),
		});
	});
}

// They are no duplicates any more, until another one comes. The list follows as
// after `moveToTrash`.
async function keepDuplicates(ids: string[]): Promise<void> {
	await withItemsLock(async () => {
		const state = await current();
		const { method, vaults } = state;
		const found = await bookmarksOf(state, ids);
		const addresses = new Set(found.map((i) => urlKey(i.content.url)));
		if (found.length < 2 || addresses.size > 1)
			throw new StorageError('changed');
		const sealed = await Promise.all(
			found
				.filter(({ content }) => !content.keep)
				.map(async ({ id, record: { v }, content }) => [
					ITEM + id,
					await sealItem(v, vaults.get(v)!.key, id, {
						...content,
						keep: true,
					}),
				])
		);
		await writeRecords(
			method,
			Object.fromEntries(sealed) as Record<string, unknown>
		);
	});
}

// With what was deleted along with it, and tells whether it had to leave its
// folder. The list follows as after `moveToTrash`.
async function restore(id: string): Promise<boolean> {
	return withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		const stored = records.items.get(id);
		// Another page was faster
		if (stored && !isTrashed(stored.t)) return false;
		const { items, trash } = await openItems(records, vaults, opened);
		const group = trashGroup(trash, id);
		if (!stored || group.length === 0) throw new Error('No such entry');
		const restored = new Map<string, unknown>(
			group.map((i) => [
				ITEM + i.id,
				{ ...records.items.get(i.id), t: undefined },
			])
		);
		// What does not open keeps its folder: only the time is dropped
		const vault = vaults.get(stored.v);
		const content = await openContent(id, stored, vaults);
		const parentId =
			content && content.type !== 'tag' ? content.parentId : null;
		const dropped =
			parentId !== null &&
			(!records.items.has(parentId) ||
				isGone(records, parentId, stored.v) ||
				// Another device may have moved it into this one
				!canMove(readable([...items, ...group]), id, parentId));
		if (content && vault && dropped)
			restored.set(
				ITEM + id,
				await sealItem(stored.v, vault.key, id, {
					...content,
					parentId: null,
				})
			);
		await writeRecords(method, Object.fromEntries(restored));
		return dropped;
	});
}

// For good: the given ones with what was deleted along with them, or all of
// the account, also what does not open
async function emptyTrash(ids?: string[]): Promise<void> {
	await withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		let gone: string[];
		if (ids) {
			const { trash } = await openItems(records, vaults, opened);
			gone = ids.flatMap((id) => trashGroup(trash, id).map((i) => i.id));
		} else
			gone = [...records.items]
				.filter(
					([, { v, t }]) =>
						isTrashed(t) &&
						records.vaults.get(v)?.account === opened.accountId
				)
				.map(([id]) => id);
		await writeRecords(
			method,
			{},
			gone.map((id) => ITEM + id)
		);
	});
}

// For good, past the trash: what does not open or does not fit in there. The
// list follows as after `moveToTrash`.
async function remove(id: string): Promise<void> {
	await withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		// From the storage: another page may have added a child
		const vaultId = records.items.get(id)?.v;
		const owner = records.vaults.get(vaultId ?? '')?.account;
		if (owner !== undefined && owner !== opened.accountId)
			throw new Error('No such vault');
		const { items } = await openItems(records, vaults, opened);
		const all = readable(items).filter((i) => i.vaultId === vaultId);
		// What does not open goes alone: what names it as its folder stays
		const alone = records.items.has(id) && !all.some((i) => i.id === id);
		await writeRecords(
			method,
			{},
			(alone ? [id] : descendantIds(all, id)).map((i) => ITEM + i)
		);
	});
}

// Creates a tag or changes the one with `id`, also if it is gone by now. The
// name must be free in its vault, unless it is the one the tag has.
async function saveTag(input: NewTag & Pick<Tag, 'vaultId'> & { id?: string }) {
	const [tag, account] = await withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		const { vaultId, color } = input;
		const name = checkedName(input.name, MAX_TAG_NAME);
		const vault = vaults.get(vaultId);
		if (!vault) throw new StorageError('noVault');
		const id = input.id ?? randomId();
		const stored = records.items.get(id);
		const before = stored && (await openContent(id, stored, vaults));
		if (stored && (before?.type !== 'tag' || stored.v !== vaultId))
			throw new Error('No such tag');
		const key = tagKey(name);
		if (before?.type !== 'tag' || tagKey(before.name) !== key) {
			const { tags } = await openItems(records, vaults, opened);
			if (
				tags.some(
					(i) => i.vaultId === vaultId && tagKey(i.name) === key
				)
			)
				throw new StorageError('tagExists');
		}
		const createdAt = before?.createdAt ?? Date.now();
		const tag: Tag = { id, vaultId, name, color, createdAt };
		await writeRecords(method, {
			[ITEM + id]: await sealTag(vault.key, tag, before ?? undefined),
		});
		return [tag, opened.accountId] as const;
	});
	show(account, { items: [], tags: [tag] });
	return tag;
}

// Its entries keep the id, which nothing shows any more. The list follows as
// after `moveToTrash`.
async function removeTag(id: string): Promise<void> {
	await withItemsLock(async () => {
		const { method, records, vaults } = await current();
		const record = records.items.get(id);
		// Another page was faster
		if (!record) return;
		if ((await openContent(id, record, vaults))?.type !== 'tag')
			throw new Error('No such tag');
		await writeRecords(method, {}, [ITEM + id]);
	});
}

// Call inside the items lock. A vault of the open account; no other one opens
function ownVault({ records, vaults }: State, id: string) {
	const vault = vaults.get(id);
	const record = records.vaults.get(id);
	if (!vault || !record) throw new StorageError('noVault');
	return { record, key: vault.key };
}

const changeVaults = <T>(change: (state: State) => Promise<T>) =>
	withVaultLock(() => withItemsLock(async () => change(await current())));

function checkedName(input: string, max: number): string {
	const name = input.trim();
	if (!name || name.length > max) throw new Error('Not a name');
	return name;
}

// The list follows with the next load, as after `remove`
function createVault(input: string): Promise<Vault> {
	return changeVaults(async ({ method, opened }) => {
		const name = checkedName(input, MAX_VAULT_NAME);
		const { accountId, userKey } = opened;
		const { id, record } = await newVault(accountId, userKey, name);
		await writeRecords(method, { [VAULT + id]: record });
		return { id, name, size: 0 };
	});
}

function renameVault(id: string, input: string): Promise<void> {
	return changeVaults(async (state) => {
		const name = checkedName(input, MAX_VAULT_NAME);
		const { record, key } = ownVault(state, id);
		await writeRecords(state.method, {
			[VAULT + id]: await withVaultName(id, record, key, name),
		});
	});
}

// Also one which does not open or is damaged
async function hasVaultRecord(id: string): Promise<boolean> {
	const area = areaOf(await storedMethod());
	const data = await area.get<Record<string, unknown>>(VAULT + id);
	return Reflect.get(data, VAULT + id) !== undefined;
}

// With every entry which names it, readable or not
function deleteVault(id: string): Promise<void> {
	return changeVaults(async (state) => {
		ownVault(state, id);
		if (state.vaults.size === 1) throw new StorageError('inUse');
		await writeRecords(state.method, {}, [
			VAULT + id,
			...entriesOf(state.records, id).map((i) => ITEM + i),
		]);
	});
}

// Writes of other pages
function listen() {
	const { savingMethod } = useApp();
	browser.storage.onChanged.addListener((changes, changed) => {
		if (changed !== areaName(savingMethod.value) || !userKey.value) return;
		if (
			Object.keys(changes).some(
				(key) => key.startsWith(ITEM) || key.startsWith(VAULT)
			)
		)
			// The list keeps its last state
			void load().catch(report);
	});
}

export function useItems() {
	if (!listening) {
		listen();
		listening = true;
	}
	return {
		items: _items,
		trash: _trash,
		tags: _tags,
		vaults: _vaults,
		load,
		save,
		addAll,
		backupContent,
		restoreBackup,
		moveItem,
		moveToTrash,
		mergeDuplicates,
		keepDuplicates,
		restore,
		emptyTrash,
		remove,
		saveTag,
		removeTag,
		createVault,
		renameVault,
		deleteVault,
		hasVaultRecord,
	};
}
