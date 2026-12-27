import { computed } from 'vue';
import {
	createVault as newVault,
	randomId,
	sealItem,
	withVaultName,
} from '@wirelock/core';
import type { NewTag, Place, ReadableItem, Tag, Vault } from '../types/items';
import {
	MAX_VAULT_NAME,
	canMove,
	descendantIds,
	readable,
} from '../utils/items';
import { onlyChanged } from '../utils/changes';
import { isElsewhere, openContent, openItems } from '../utils/open';
import {
	ITEM,
	VAULT,
	StorageError,
	isShared,
	readRecords,
	writeRecords,
	type Records,
} from '../utils/records';
import { report } from '../utils/report';
import { removeRecords } from '../utils/serverArea';
import { ORGS, ORG_KEYS, VAULT_KEYS } from '../utils/sharedKeys';
import { checkRemovable, statusItem, syncInUse } from '../utils/syncRunner';
import { MAX_TAG_NAME, tagFinder, tagKey } from '../utils/tags';
import { isTrashed, trashGroup } from '../utils/trash';
import { urlKey } from '../utils/url';
import { areaOf, storedMethod, watchArea, withItemsLock } from '../utils/vault';
import {
	_items,
	_tags,
	_trash,
	_vaults,
	changeVaults,
	current,
	entriesOf,
	load,
	sealTag,
	show,
	type State,
	type Written,
} from './itemStore';
import { useApp } from './useApp';
import { useAuth } from './useAuth';
import { useDuplicates } from './useDuplicates';
import { useTransfer } from './useTransfer';

const { userKey } = useAuth();
let listening = false;

// Nothing new goes into a folder in the trash either
const isGone = (records: Records, id: string, vaultId: string) =>
	isElsewhere(records, id, vaultId) || isTrashed(records.items.get(id)?.t);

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

// With `newTags` the tags of the stored entry are changed, not those of `item`,
// which another page may have changed since. A new one whose name is taken by
// now is that tag. `removedTags` are names. `known`: the entry as the form began
// with it; what it did not change stays as stored.
async function save(
	item: ReadableItem,
	newTags?: NewTag[],
	removedTags?: string[],
	known?: ReadableItem
): Promise<ReadableItem> {
	const { id, ...fields } = item;
	let { vaultId } = item;
	const [written, account] = await withItemsLock(async () => {
		const state = await current();
		const { opened, records, vaults } = state;
		const stored = records.items.get(id);
		const before = stored && (await openContent(id, stored, vaults));
		if (known && before?.type === fields.type)
			Object.assign(fields, onlyChanged(fields, known, before));
		// Its place too
		if (
			known &&
			before &&
			before.type !== 'tag' &&
			known.vaultId === vaultId &&
			known.parentId === fields.parentId
		) {
			vaultId = stored.v;
			fields.parentId = before.parentId;
		}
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
						!isShared(records.vaults.get(v)) &&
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
// name must be free in its vault, unless it is the one the tag has. `known` as in
// `save`.
async function saveTag(
	input: NewTag & Pick<Tag, 'vaultId'> & { id?: string },
	known?: NewTag
) {
	const [tag, account] = await withItemsLock(async () => {
		const { method, opened, records, vaults } = await current();
		const { vaultId } = input;
		const vault = vaults.get(vaultId);
		if (!vault) throw new StorageError('noVault');
		const id = input.id ?? randomId();
		const stored = records.items.get(id);
		const before = stored && (await openContent(id, stored, vaults));
		if (stored && (before?.type !== 'tag' || stored.v !== vaultId))
			throw new Error('No such tag');
		const typed = {
			name: checkedName(input.name, MAX_TAG_NAME),
			color: input.color,
		};
		const { name, color } =
			known && before ? onlyChanged(typed, known, before) : typed;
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

// `known`: the name which the form began with
function renameVault(id: string, input: string, known?: string): Promise<void> {
	return changeVaults(async (state) => {
		const typed = checkedName(input, MAX_VAULT_NAME);
		const { record, key } = ownVault(state, id);
		const now = state.vaults.get(id)?.name ?? '';
		const { name } =
			known === undefined
				? { name: typed }
				: onlyChanged({ name: typed }, { name: known }, { name: now });
		if (name === now) return;
		await writeRecords(state.method, {
			[VAULT + id]: await withVaultName(id, record, key, name),
		});
	});
}

// Also one which does not open or is damaged
async function hasVaultRecord(id: string): Promise<boolean> {
	const area = areaOf(await storedMethod());
	const data = await area.get(VAULT + id);
	return Reflect.get(data, VAULT + id) !== undefined;
}

// The records of a vault, to see whether they are still the ones shown
async function recordsIn(id: string): Promise<Map<string, string>> {
	const records = await readRecords(areaOf(await storedMethod()));
	return new Map(
		entriesOf(records, id).map((i) => [
			i,
			JSON.stringify(records.items.get(i)),
		])
	);
}

// With every entry which names it, readable or not. With a server only while it
// is there: what the others have changed is known then, and nothing unsent goes.
// One which the server has no more goes also if it does not open here.
async function deleteVault(id: string): Promise<void> {
	const shown = await recordsIn(id);
	const isOnServer = (await storedMethod()) === 'server';
	if (isOnServer && !(await syncInUse())) throw new StorageError('noServer');
	return changeVaults(async (state) => {
		const { lostVaults = [] } = await statusItem.getValue();
		const isLost = isOnServer && lostVaults.includes(id);
		const owner = state.records.vaults.get(id)?.account;
		if (!isLost || owner !== state.opened.accountId) ownVault(state, id);
		let back = new Set<string>();
		if (isOnServer) {
			back = await checkRemovable(id);
			// The user has not seen that yet
			for (const i of entriesOf(state.records, id))
				if (shown.get(i) !== JSON.stringify(state.records.items.get(i)))
					throw new StorageError('changed');
		}
		const own = [...state.vaults.keys()].filter(
			(other) => !isShared(state.records.vaults.get(other))
		);
		if (own.length === 1 && own[0] === id) throw new StorageError('inUse');
		const gone = [
			VAULT + id,
			...entriesOf(state.records, id).map((i) => ITEM + i),
		];
		await (isOnServer
			? removeRecords(gone, back)
			: writeRecords(state.method, {}, gone));
	});
}

// Writes of other pages
function listen() {
	const { savingMethod } = useApp();
	watchArea(
		() => savingMethod.value,
		(keys) => {
			if (!userKey.value) return;
			if (
				keys.some(
					(key) => key.startsWith(ITEM) || key.startsWith(VAULT)
				)
			)
				// The list keeps its last state
				void load().catch(report);
		}
	);
	// The way to the key of a shared vault is another one
	browser.storage.onChanged.addListener((changes, area) => {
		const isOther = [ORGS, ORG_KEYS, VAULT_KEYS].some((key) => {
			const { oldValue = [], newValue = [] } =
				Reflect.get(changes, key) ?? {};
			return JSON.stringify(oldValue) !== JSON.stringify(newValue);
		});
		if (area === 'local' && isOther && userKey.value)
			void load().catch(report);
	});
}

// Without what is only for reading: where something is written, nothing of an
// organisation is offered
const ownVaults = computed(() => _vaults.value.filter((v) => !v.shared));
const ownItems = computed(() => {
	const shared = _vaults.value.filter((v) => v.shared).map(({ id }) => id);
	return shared.length > 0
		? _items.value.filter((i) => !shared.includes(i.vaultId))
		: _items.value;
});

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
		ownVaults,
		ownItems,
		load,
		save,
		moveItem,
		moveToTrash,
		restore,
		emptyTrash,
		remove,
		saveTag,
		removeTag,
		createVault,
		renameVault,
		deleteVault,
		hasVaultRecord,
		...useTransfer(),
		...useDuplicates(),
	};
}
