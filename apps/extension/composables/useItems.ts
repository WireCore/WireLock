import { computed } from 'vue';
import { writeMove, type Move, type StoredRecord } from '@wirelock/client';
import {
	copyId,
	createVault as newVault,
	movedId,
	randomId,
	sealVaultName,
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
import {
	isElsewhere,
	openContent,
	openItems,
	sealContent,
} from '../utils/open';
import {
	ITEM,
	VAULT,
	StorageError,
	isShared,
	readRecords,
	translate,
	writeRecords,
	type Records,
} from '../utils/records';
import { readClosed } from '../utils/orgVaults';
import { report } from '../utils/report';
import { may, mayMove } from '../utils/rights';
import {
	createReplicaStore,
	isTooLarge,
	readPending,
	removeRecords,
	unsentIn,
} from '../utils/serverArea';
import { ORGS, ORG_KEYS, VAULT_KEYS } from '../utils/sharedKeys';
import {
	checkRemovable,
	deleteThere,
	statusItem,
	syncInUse,
} from '../utils/syncRunner';
import { MAX_TAG_NAME, tagFinder, tagKey } from '../utils/tags';
import { isTrashed, trashGroup } from '../utils/trash';
import { urlKey } from '../utils/url';
import { areaOf, storedMethod, watchArea, withItemsLock } from '../utils/vault';
import {
	_isLoaded,
	_items,
	_tags,
	_trash,
	_shared,
	_locked,
	_closed,
	_vaults,
	changeVaults,
	current,
	isTurned,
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
import { LossError } from './useServer';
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
// All in one write: a refused one changes nothing. Across the border of an
// organisation nothing is written yet: `writing` does it with `crossing`.
async function write(
	{ method, opened, records, vaults, rights }: State,
	item: ReadableItem,
	newTags: NewTag[] = [],
	removedTags: string[] = []
): Promise<Written & { crossing?: Crossing }> {
	const { vaultId } = item;
	const vault = vaults.get(vaultId);
	if (!vault) throw new StorageError('noVault');
	if (isTurned(rights, vaultId)) throw new StorageError('movedShared');
	let written = [item];
	const stored = records.items.get(item.id);
	const from = stored?.v;
	const back = isTrashed(stored?.t);
	const moved = !!from && from !== vaultId;
	const crosses = moved && (rights.has(from) || rights.has(vaultId));
	if (crosses && !mayMove(rights.get(from), rights.get(vaultId)))
		throw new StorageError('right');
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
	if (crosses) {
		const copies = await copiesOf(records, written, vaultId);
		const moves = copies.map(async ({ entry, copy }): Promise<Move> => {
			const { id, vaultId, ...content } = copy;
			const record = await sealContent(id, vaultId, content, vaults);
			const target = { key: ITEM + id, record };
			return { entry, target, opened: vault.wrap };
		});
		const added = created.map(
			async (tag) => [ITEM + tag.id, await sealTag(tag, vaults)] as const
		);
		const crossing = {
			moves: await Promise.all(moves),
			added: new Map<string, StoredRecord>(await Promise.all(added)),
		};
		return { items: copies.map((i) => i.copy), tags: created, crossing };
	}
	const sealed = await Promise.all([
		...written.map(async ({ id, vaultId, ...content }) => [
			ITEM + id,
			// What comes back within its vault stays as it is
			id !== item.id && vaultId === from
				? { ...records.items.get(id), t: undefined }
				: await sealContent(id, vaultId, content, vaults),
		]),
		...created.map(async (tag) => [
			ITEM + tag.id,
			await sealTag(tag, vaults),
		]),
	]);
	await writeRecords(
		method,
		Object.fromEntries(sealed) as Record<string, unknown>,
		[],
		vaults
	);
	return { items: written, tags: created };
}

interface Crossing {
	moves: Move[];
	added: Map<string, StoredRecord>;
}

// `first`, or the next copy of it which nothing has here
function freeId(records: Records, pending: object, first: string): string {
	let id = first;
	for (
		let n = 1;
		records.items.has(id) || Object.hasOwn(pending, ITEM + id);
		n++
	)
		id = copyId(first, n);
	return id;
}

// With their ids in the vault of an organisation, or out of one: an entry never changes
// its vault across that border
async function copiesOf(
	records: Records,
	items: ReadableItem[],
	vaultId: string
): Promise<{ entry: Move['entry']; copy: ReadableItem }[]> {
	const pending = await readPending();
	const ids = new Map(
		await Promise.all(
			items.map(async ({ id }) => {
				const first = await movedId(id, vaultId);
				return [id, freeId(records, pending, first)] as const;
			})
		)
	);
	return items.map((i) => ({
		entry: { key: ITEM + i.id, record: records.items.get(i.id)! },
		copy: {
			...i,
			id: ids.get(i.id)!,
			parentId: ids.get(i.parentId ?? '') ?? i.parentId,
		},
	}));
}

// What stands in the way of a move, for the user. Anything else has changed meanwhile.
const REFUSED = new Map([
	['A-NATR', 'right'],
	['moving', 'onTheWay'],
	['conflict', 'unmerged'],
] as const);

// Runs `task` inside the items lock, and shows what it wrote. A move across the border
// of an organisation is written after it, as `writeMove` takes the locks itself. What
// has changed in between is prepared anew.
async function writing(
	task: () => Promise<readonly [Awaited<ReturnType<typeof write>>, string]>
): Promise<Written> {
	for (let tries = 1; ; tries++) {
		const [{ crossing, ...written }, account] = await withItemsLock(task);
		if (crossing) {
			const { moves, added } = crossing;
			if (moves.some(({ target }) => isTooLarge(target.record)))
				throw new StorageError('tooLarge');
			const problem = await writeMove(
				createReplicaStore(),
				moves,
				added
			).catch((error: unknown) => {
				throw translate('server', error);
			});
			if (problem) {
				const code = REFUSED.get(problem.reason as 'moving');
				if (!code && tries < 3) continue;
				throw new StorageError(code ?? 'changed');
			}
		}
		show(account, written);
		return written;
	}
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
	const written = await writing(async () => {
		const { id: given, ...fields } = item;
		let shown = given;
		let { vaultId } = item;
		const state = await current();
		const { method, opened, records, vaults, rights } = state;
		let there = records.items.get(shown);
		// Under this id across the border of an organisation it is another entry
		const isOther =
			!!known &&
			!!there &&
			there.v !== known.vaultId &&
			(rights.has(there.v) || rights.has(known.vaultId));
		let isShared = isOther && rights.has(there!.v);
		if (isOther) there = undefined;
		// Another window has moved it across that border. The form follows, unless the
		// user has chosen a place too, but only into a private vault: others would read
		// what was typed, and anybody there can take the id.
		if (
			method === 'server' &&
			known &&
			!there &&
			known.vaultId === vaultId &&
			known.parentId === fields.parentId
		) {
			for (const other of vaults.keys()) {
				const copy = await movedId(shown, other);
				const found = records.items.get(copy);
				if (found?.v !== other) continue;
				if (rights.has(other)) isShared = true;
				else {
					shown = copy;
					there = found;
					break;
				}
			}
			if (!there && isShared) throw new StorageError('movedShared');
		}
		// Gone from the vault of an organisation, or on the way into one, or its vault
		// is out of reach or does not open: a new entry, and what is there stays for
		// the others
		const from = there?.v ?? known?.vaultId ?? vaultId;
		const isNew =
			(isOther && !there) ||
			(method === 'server' &&
				from !== vaultId &&
				(!records.vaults.has(from) ||
					(!there && (rights.has(from) || rights.has(vaultId))) ||
					(rights.has(from) && !vaults.has(from))));
		let id = shown;
		if (isNew) {
			id = await movedId(shown, vaultId);
			// Only in a private vault it can be nothing but the earlier copy
			if (rights.has(vaultId) || records.items.get(id)?.v !== vaultId)
				id = freeId(records, await readPending(), id);
		}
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
	return written.items[0];
}

// Within its vault or into another one, folders with everything inside. Returns the id
// it has then.
async function moveItem(id: string, to: Place): Promise<string> {
	const nothing: Written = { items: [], tags: [] };
	const { items } = await writing(async () => {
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
	return items[0]?.id ?? id;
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
		// What does not open goes alone, and only here: the others may still open it
		if (!all.some((i) => i.id === id) && !isShared(stored))
			throw new Error('No such entry');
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
		const content = await openContent(id, stored, vaults);
		const parentId =
			content && content.type !== 'tag' ? content.parentId : null;
		const dropped =
			parentId !== null &&
			(!records.items.has(parentId) ||
				isGone(records, parentId, stored.v) ||
				// Another device may have moved it into this one
				!canMove(readable([...items, ...group]), id, parentId));
		if (content && dropped)
			restored.set(
				ITEM + id,
				await sealContent(
					id,
					stored.v,
					{ ...content, parentId: null },
					vaults
				)
			);
		await writeRecords(method, Object.fromEntries(restored), [], vaults);
		return dropped;
	});
}

// For good: the given ones with what was deleted along with them, or all of
// the account, also what does not open, but nothing which others have to delete
async function emptyTrash(ids?: string[]): Promise<void> {
	await withItemsLock(async () => {
		const { method, opened, records, vaults, rights } = await current();
		let gone: string[];
		if (ids) {
			const { trash } = await openItems(records, vaults, opened);
			gone = ids.flatMap((id) => trashGroup(trash, id).map((i) => i.id));
		} else
			gone = [...records.items]
				.filter(
					([, { v, t }]) =>
						isTrashed(t) &&
						may(rights.get(v), 'manage') &&
						records.vaults.get(v)?.account === opened.accountId &&
						records.vaults.get(v)?.sealed === undefined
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
		const { method, opened, records, vaults, rights } = await current();
		const { vaultId } = input;
		if (isTurned(rights, vaultId)) throw new StorageError('movedShared');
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
		const record = await sealTag(tag, vaults, before ?? undefined);
		await writeRecords(method, { [ITEM + id]: record }, [], vaults);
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
	return { record, ...vault };
}

// One of an organisation, or `false`. It is for all who have it, so whoever manages it
function managed({ records, rights }: State, id: string): boolean {
	if (!isShared(records.vaults.get(id))) return false;
	if (isTurned(rights, id) || !may(rights.get(id), 'manage'))
		throw new StorageError('right');
	return true;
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
		const isOfOrg = managed(state, id);
		const { record, key, version } = ownVault(state, id);
		const now = state.vaults.get(id)?.name ?? '';
		const { name } =
			known === undefined
				? { name: typed }
				: onlyChanged({ name: typed }, { name: known }, { name: now });
		if (name === now) return;
		let next: typeof record;
		if (isOfOrg) {
			next = { ...record };
			next.name = await sealVaultName(id, version!, key, name);
			delete next.nameVersion;
		} else next = await withVaultName(id, record, key, name);
		await writeRecords(
			state.method,
			{ [VAULT + id]: next },
			[],
			state.vaults
		);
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
// `LossError`, for one of an organisation: something in it cannot be sent, and is not in
// `accepted`. That stays until the server has deleted the vault.
// `closed`: the `stamp` of `readClosed` which the user was shown, for one that does not open.
async function deleteVault(
	id: string,
	accepted: string[] = [],
	closed?: string
): Promise<void> {
	const shown = await recordsIn(id);
	const isOnServer = (await storedMethod()) === 'server';
	const syncFirst = async () => {
		if (isOnServer && !(await syncInUse()))
			throw new StorageError('noServer');
	};
	await syncFirst();
	const isLostNow = async () =>
		isOnServer &&
		((await statusItem.getValue()).lostVaults ?? []).includes(id);
	const check = async (state: State) => {
		const isLost = await isLostNow();
		const { account, org } = state.records.vaults.get(id) ?? {};
		const isMine = account === state.opened.accountId;
		if (isMine && org && !isLost && closed !== undefined) {
			const now = (await readClosed(state.opened, org)).closed.get(id);
			if (now?.stamp !== closed) throw new StorageError('changed');
		} else if (!isLost || !isMine) ownVault(state, id);
		let back = new Set<string>();
		const unsent =
			!isLost && managed(state, id)
				? await unsentIn({ vaults: [id] })
				: [];
		if (isOnServer) {
			back = await checkRemovable(id, unsent);
			// The user has not seen that yet
			for (const i of entriesOf(state.records, id))
				if (shown.get(i) !== JSON.stringify(state.records.items.get(i)))
					throw new StorageError('changed');
		}
		const own = [...state.vaults.keys()].filter(
			(other) => !isShared(state.records.vaults.get(other))
		);
		if (own.length === 1 && own[0] === id) throw new StorageError('inUse');
		return { back, unsent };
	};
	const given = await changeVaults(async (state) => {
		const { unsent } = await check(state);
		if (unsent.some((key) => !accepted.includes(key)))
			throw new LossError(new Map([['unsent', unsent]]));
		return unsent.length > 0 ? createReplicaStore().read() : undefined;
	});
	if (given) {
		await deleteThere(id, given);
		await syncFirst();
	}
	return changeVaults(async (state) => {
		const { back, unsent } = await check(state);
		if (unsent.length > 0) throw new StorageError('unsent');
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
	// The way to the key of a shared vault is another one, or an old key is there
	browser.storage.onChanged.addListener((changes, area) => {
		const isOther = [ORGS, ORG_KEYS, VAULT_KEYS, 'srv:old'].some((key) => {
			const { oldValue = [], newValue = [] } =
				Reflect.get(changes, key) ?? {};
			return JSON.stringify(oldValue) !== JSON.stringify(newValue);
		});
		if (area === 'local' && isOther && userKey.value)
			void load().catch(report);
	});
}

// Without those of organisations, and those which only show until the server has them
// with the new key
const ownVaults = computed(() =>
	_vaults.value.filter((v) => !v.shared && !v.sealed)
);
// Where something new may go
const writable = computed(() => _vaults.value.filter((v) => may(v)));
const writableItems = computed(() => {
	const closed = _vaults.value.filter((v) => !may(v)).map(({ id }) => id);
	return closed.length > 0
		? _items.value.filter((i) => !closed.includes(i.vaultId))
		: _items.value;
});
const byId = computed(() => new Map(_vaults.value.map((v) => [v.id, v])));
// As the page knows it; each write asks again
const mayIn = (vaultId: string, needed?: 'manage') =>
	may(byId.value.get(vaultId), needed);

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
		// Those of organisations, also what does not open
		sharedCount: _shared,
		lockedVaults: _locked,
		closedVaults: _closed,
		isLoaded: _isLoaded,
		ownVaults,
		writable,
		writableItems,
		mayIn,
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
