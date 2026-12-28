// What a sync leaves to a page which is unlocked: it needs the keys
import {
	compareEntries,
	isHidden,
	mergeEntry,
	oldKeysIn,
	same,
	writeMerge,
	type Entry,
	type Mark,
	type MergedEntry,
	type Replica,
	type ReplicaPatch,
	type ReplicaStore,
	type Side,
	type StoredRecord,
} from '@wirelock/client';
import {
	copyId,
	createVault,
	openItem,
	openVault,
	openVaultName,
	randomId,
	sealItem,
	withVaultName,
	type AccountRecord,
	type ItemContent,
	type ItemRecord,
	type VaultRecord,
} from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import { openVaults, type OpenVaults } from './open';
import {
	ACCOUNT,
	ITEM,
	VAULT,
	StorageError,
	isShared,
	type AnyVault,
} from './records';
import { report } from './report';
import { may, rightsOf } from './rights';
import { createKeys, loginItem, ownerOf } from './server';
import { conflictKey, createReplicaStore, readPending } from './serverArea';
import { statusItem, syncInUse, type SyncStatus } from './syncRunner';
import { withItemsLock } from './vault';

interface Seen {
	record: StoredRecord;
	mark: Mark;
}

// Of an entry, or of a vault with two names. `mine` or `theirs` null: it does
// not open, so only the other side can be chosen, or this one as it is.
export type OpenMerge = { key: string; seen: Seen } & (
	| ({
			kind: 'item';
			mine: Entry | null;
			theirs: Entry | null;
			// In its vault the user may only read: the version of the server stays
			denied?: true;
	  } & Partial<MergedEntry>)
	| {
			kind: 'vault';
			mine: string | null;
			theirs: string | null;
			denied?: true;
	  }
);

// `both`: as two entries
export type Decision = Side | 'both' | Entry;

type OpenVault = Omit<
	OpenVaults extends Map<string, infer Vault> ? Vault : never,
	'name'
>;
type Vaults = (id?: string) => Promise<OpenVault | null>;

// Also of a vault which was removed here. Those of organisations by the way of
// `openVaults` alone, which gives out only the keys this device has accepted.
function vaultKeys({ records, marks }: Replica, opened: Opened): Vaults {
	let shared: Promise<OpenVaults> | undefined;
	const openAllShared = () =>
		openVaults(
			{
				vaults: new Map(
					[...records].flatMap(([key, record]) =>
						key.startsWith(VAULT) && isShared(record)
							? [[key.slice(VAULT.length), record as AnyVault]]
							: []
					)
				),
			},
			opened
		);
	return async (id = '') => {
		const mark = marks.get(VAULT + id);
		const record = records.get(VAULT + id) ?? mark?.base;
		if (!record) return null;
		if (isShared(record))
			return (await (shared ??= openAllShared())).get(id) ?? null;
		return openVault(id, record as VaultRecord, opened.userKey).catch(
			() => null
		);
	};
}

const sealEntry = async (
	{ v, t, content }: Entry,
	id: string,
	{ key, version }: OpenVault
): Promise<StoredRecord> => ({
	...(await sealItem(v, key, id, content, version)),
	...(version !== undefined && { kv: version }),
	...(Number.isFinite(t) && { t: t! }),
});

async function openEntry(
	key: string,
	record: StoredRecord | null | undefined,
	vaults: Vaults
): Promise<Entry | null> {
	const vault = await vaults(record?.v);
	if (!record || !vault) return null;
	const id = key.slice(ITEM.length);
	const { key: vaultKey, version } = vault;
	return openItem(id, record as ItemRecord, vaultKey, version).then(
		(content) => ({ v: record.v!, t: record.t, content }),
		() => null
	);
}

// Not while the server has the vault with another key: until the entries here are
// resealed, one of the two would look as if it did not open
function hasItsKey({ records, marks }: Replica, vault: string): boolean {
	const record = records.get(VAULT + vault);
	const { theirs } = marks.get(VAULT + vault) ?? {};
	const there = (theirs?.server ?? theirs)?.record;
	return !!record && (!there || there.key === record.key);
}

// `null`: there is nothing to merge, or not before the next sync, which brings
// back a vault that is missing. `isCopy`: "theirs" is no later version, but
// another copy, so every difference counts.
export async function openMerge(
	now: Replica,
	key: string,
	opened: Opened,
	isCopy = false
): Promise<OpenMerge | null> {
	const record = now.records.get(key);
	const mark = now.marks.get(key);
	const other = mark?.theirs?.record;
	if (!record || !mark || !other || record.key !== other.key) return null;
	const seen = { record, mark };
	if (key.startsWith(VAULT)) {
		// Sealed anew first: `sealWaiting`
		if (record.nameVersion !== undefined) return null;
		const id = key.slice(VAULT.length);
		const shared = isShared(record) && (await vaultKeys(now, opened)(id));
		const nameOf = async (vault: StoredRecord) => {
			if (!isShared(record))
				return openVault(
					...([id, vault as VaultRecord, opened.userKey] as const)
				).then(
					({ name }) => name,
					() => null
				);
			if (!shared) return null;
			const { version, key: by } = shared;
			return openVaultName(id, version!, by, vault.name!).catch(
				() => null
			);
		};
		const rights = rightsOf(record as AnyVault, now.vaults.has(id));
		return {
			...{ key, seen, kind: 'vault' },
			...{ mine: await nameOf(record), theirs: await nameOf(other) },
			...(!may(rights, 'manage') && { denied: true as const }),
		};
	}
	if ([record, other].some(({ v }) => !hasItsKey(now, v!))) return null;
	const vaults = vaultKeys(now, opened);
	const open = (stored?: StoredRecord | null) =>
		openEntry(key, stored, vaults);
	const [mine, theirs] = [await open(record), await open(other)];
	const vault = now.records.get(VAULT + record.v) as AnyVault | undefined;
	const denied = !isCopy && !may(rightsOf(vault, now.vaults.has(record.v!)));
	const both = {
		...{ key, seen, kind: 'item' as const, mine, theirs },
		...(denied && { denied: true as const }),
	};
	if (!mine || !theirs) return both;
	if (isCopy) return { ...both, ...compareEntries(mine, theirs) };
	const base = await open(mark.base);
	const sent = await open(mark.sent);
	// One which does not open any more leaves nothing to compare with
	const canCompare = (!mark.base || !!base) && (!mark.sent || !!sent);
	const merged = canCompare
		? mergeEntry(base, sent, mine, theirs)
		: mergeEntry(null, undefined, mine, theirs);
	const isTheirs = merged.conflicts.length === 0 && merged.from === 'theirs';
	return denied && !isTheirs ? both : { ...both, ...merged };
}

// Of those with a version of another device: what the user can decide, and what
// does not open here, so that only the version of this device is of use
export async function sortMerges(now: Replica, opened: Opened) {
	const [open, closed]: string[][] = [[], []];
	for (const [key, { theirs }] of now.marks) {
		const record = now.records.get(key);
		if (!theirs?.record || !record) continue;
		if (key.startsWith(ITEM) && isHidden(now, record.v!)) continue;
		((await openMerge(now, key, opened)) ? open : closed).push(key);
	}
	return { open, closed };
}

// What needs no user. Undefined: they have to choose.
export function decided(merge: OpenMerge): Decision | undefined {
	if (merge.kind === 'vault')
		return merge.mine !== null && merge.mine === merge.theirs
			? 'theirs'
			: undefined;
	return merge.conflicts?.length === 0
		? (merge.from ?? merge.merged)
		: undefined;
}

// Two of the same folder, tag or vault would tear apart what is in them. One in
// the trash would come back, and one whose vault is gone could not stay.
export function canKeepBoth(now: Replica, merge: OpenMerge): boolean {
	if (merge.kind === 'vault' || merge.denied) return false;
	const { mine, theirs } = merge;
	const isEntry = (entry: Entry | null) =>
		['bookmark', 'note'].includes(entry?.content.type ?? '') &&
		!Number.isFinite(entry?.t);
	const vault = VAULT + mine?.v;
	return (
		isEntry(mine) &&
		isEntry(theirs) &&
		(now.vaults.has(mine!.v) || now.marks.has(vault))
	);
}

// What to write for a decision, and for `both` what comes in addition. `vaultKey`:
// of the vault it is sealed for, as `writeMerge` needs it. Null: the vault is gone.
export async function resolve(
	now: Replica,
	{ key, seen, ...merge }: OpenMerge,
	choice: Decision,
	opened: Opened
): Promise<{
	record: StoredRecord;
	added: Map<string, StoredRecord>;
	vaultKey: string | undefined;
} | null> {
	const vaults = vaultKeys(now, opened);
	// Of an organisation: the one it was opened with, not the one which is there
	const vaultKeyIn = async (v?: string) =>
		(await vaults(v))?.wrap ?? now.records.get(VAULT + v)?.key;
	const added = new Map<string, StoredRecord>();
	const theirs = seen.mark.theirs!.record!;
	const seal = async (entry: Entry, id: string) => {
		const vault = await vaults(entry.v);
		return vault && sealEntry(entry, id, vault);
	};
	const vaultId =
		merge.kind === 'vault'
			? key.slice(VAULT.length)
			: ('merged' in merge && merge.mine?.v) || seen.record.v;
	const vault = now.records.get(VAULT + vaultId) as AnyVault | undefined;
	const rights = rightsOf(vault, now.vaults.has(vaultId ?? ''));
	// The server would refuse anything but its own version
	const needed = merge.kind === 'vault' ? 'manage' : 'write';
	if (choice !== 'theirs' && !may(rights, needed))
		throw new StorageError('right');
	const id = key.slice(ITEM.length);
	if (choice === 'both') {
		// The version of the server keeps the id, as other devices know it. Here
		// nobody else has seen the other one, so nothing changes for them.
		const entry = 'merged' in merge ? merge.mine : null;
		if (!entry) throw new Error('Nothing to keep');
		const { records, marks } = now;
		const next = freeId(
			id,
			(other) =>
				records.has(ITEM + other) ||
				records.has(VAULT + other) ||
				marks.has(ITEM + other)
		);
		const copy = await seal(entry, next);
		if (!copy) return null;
		added.set(ITEM + next, copy);
		return { record: theirs, added, vaultKey: await vaultKeyIn(entry.v) };
	}
	if (typeof choice === 'string') {
		const { t, ...rest } = choice === 'mine' ? seen.record : theirs;
		const time =
			'merged' in merge &&
			merge.merged &&
			!merge.conflicts?.includes('trash')
				? merge.merged.t
				: t;
		return {
			record: { ...rest, ...(Number.isFinite(time) && { t: time }) },
			added,
			vaultKey: await vaultKeyIn(rest.v),
		};
	}
	const record = await seal(choice, id);
	return record && { record, added, vaultKey: await vaultKeyIn(choice.v) };
}

// Writes what `resolve` returns. False: it has changed meanwhile, or the vault is
// gone.
export async function closeMerge(
	store: ReplicaStore,
	merge: OpenMerge,
	choice: Decision,
	opened: Opened
): Promise<boolean> {
	const result = await resolve(await store.read(), merge, choice, opened);
	if (!result) return false;
	const { record, added, vaultKey } = result;
	return writeMerge(store, merge.key, merge.seen, record, vaultKey, added);
}

// Goes with the `theirs` of the mark
const setSign = (key: string): Promise<void> =>
	withItemsLock(async () => {
		const name = conflictKey(key);
		// A sync may have solved it since
		if (!Object.values(await readPending([key])).some((m) => m.theirs))
			return;
		if (!(name in (await browser.storage.local.get(name))))
			await browser.storage.local.set({
				[name]: { key, at: Date.now() },
			});
	});

// Merges what fits together. The rest waits for the user, with a sign that a
// page has looked at it: which fields differ would show without a key.
async function mergeOne(
	store: ReplicaStore,
	key: string,
	opened: Opened
): Promise<void> {
	for (;;) {
		const merge = await openMerge(await store.read(), key, opened);
		if (!merge) return;
		const choice = decided(merge);
		if (choice === undefined) {
			return setSign(key);
		}
		try {
			if (await closeMerge(store, merge, choice, opened)) return;
		} catch (error) {
			if (error instanceof StorageError && error.code === 'right')
				return setSign(key);
			throw error;
		}
	}
}

// Many records are sealed again, which takes a while. `seal` returns what to
// write, and that happens only if nothing at all has changed since: a new entry
// would else keep a key which is replaced.
async function replace(
	store: ReplicaStore,
	seal: (now: Replica) => Promise<ReplicaPatch | null>
): Promise<void> {
	for (let attempt = 1; attempt <= 5; attempt++) {
		const { records, marks, ...rest } = await store.read();
		const seen = {
			records: new Map(records),
			marks: new Map(marks),
			...rest,
		};
		const patch = await seal(seen);
		if (!patch) return;
		let done = false;
		await store.apply((now) => {
			// The store reads everything anew after a write of somebody else
			done =
				now.records.size === seen.records.size &&
				[...now.records].every(
					([key, record]) => seen.records.get(key) === record
				);
			return done ? patch : {};
		});
		if (done) return;
	}
}

const marked = ({ records, marks, revisions }: Replica, key: string): Mark =>
	marks.get(key) ?? {
		revision: revisions.get(key) ?? 0,
		base: records.get(key) ?? null,
	};

const marksOf = (now: Replica, sealed: Map<string, StoredRecord>) =>
	[...sealed.keys()].map((key) => [key, marked(now, key)] as const);

const NEW: Mark = { revision: 0, base: null };

// Always the same one for the same entry: restoring its backup finds it again
function freeId(id: string, isTaken: (id: string) => boolean): string {
	try {
		for (let n = 1; ; n++) {
			const next = copyId(id, n);
			if (!isTaken(next)) return next;
		}
	} catch {
		return randomId();
	}
}

function renamed(content: ItemContent, ids: Map<string, string>): ItemContent {
	const { parentId } = content;
	const next = { ...content, parentId: ids.get(parentId ?? '') ?? parentId };
	if ('tags' in next && next.tags)
		next.tags = next.tags.map((id) => ids.get(id) ?? id);
	return next;
}

// Entries whose id belongs to somebody else on the server get another one, with
// everything that names them
async function renameItems(
	now: Replica,
	keys: string[],
	opened: Opened
): Promise<ReplicaPatch | null> {
	const { records, marks } = now;
	const vaults = vaultKeys(now, opened);
	const open = new Map<string, { entry: Entry; key: OpenVault }>();
	const cached = new Map<string, OpenVault | null>();
	const keyOf = async (id: string) => {
		if (!cached.has(id)) cached.set(id, await vaults(id));
		return cached.get(id) ?? null;
	};
	const isNew = (key: string) => {
		const mark = marks.get(key);
		return !!records.get(key) && mark?.base === null && !mark.theirs;
	};
	const wanted = new Set(keys.filter(isNew));
	const concerned = new Set([...wanted].map((key) => records.get(key)!.v));
	await Promise.all(
		[...records].map(async ([key, record]) => {
			if (!key.startsWith(ITEM) || !concerned.has(record?.v)) return;
			const vault = await keyOf(record!.v!);
			const entry = await openEntry(key, record, async () => vault);
			if (entry) open.set(key, { entry, key: vault! });
		})
	);
	const ids = new Map<string, string>();
	const given = new Set<string>();
	for (const key of wanted) {
		if (!open.has(key)) continue;
		const id = key.slice(ITEM.length);
		const next = freeId(
			id,
			(other) =>
				given.has(other) ||
				records.has(ITEM + other) ||
				records.has(VAULT + other)
		);
		given.add(next);
		ids.set(id, next);
	}
	if (ids.size === 0) return null;
	const sealed = new Map<string, StoredRecord>();
	const from = new Map<string, string>();
	await Promise.all(
		[...open].map(async ([key, { entry, key: vault }]) => {
			const id = key.slice(ITEM.length);
			const content = renamed(entry.content, ids);
			const isChanged =
				JSON.stringify(content) !== JSON.stringify(entry.content);
			const next = ids.get(id) ?? id;
			if (next === id && !isChanged) return;
			from.set(ITEM + next, key);
			sealed.set(
				ITEM + next,
				await sealEntry({ ...entry, content }, next, vault)
			);
		})
	);
	const next = {
		records: new Map<string, StoredRecord | undefined>(sealed),
		marks: new Map<string, Mark | undefined>(),
	};
	// The source of a copy goes only as it was copied, and under its new id
	const sources = new Map([...from].map(([key, old]) => [old, key]));
	const movedOn = (mark: Mark): Mark => {
		const key = sources.get(mark.moved?.key ?? '');
		if (!mark.moved || !key) return mark;
		const { record } = mark.moved;
		const source = records.get(mark.moved.key)!;
		const isSame = same({ ...source, k: record.k }, record);
		const moved = { key, record: isSame ? sealed.get(key)! : record };
		return { ...mark, moved };
	};
	for (const [key, mark] of marks)
		if (mark.moved) next.marks.set(key, movedOn(mark));
	for (const [key, old] of from) {
		const mark = movedOn(marked(now, old));
		const { moved } = mark;
		next.marks.set(key, key === old ? mark : { ...NEW, moved });
		if (key === old) continue;
		next.records.set(old, undefined);
		next.marks.set(old, undefined);
	}
	return next;
}

// Seals the entries of the vault `id`, which open with the key it has here, for
// the vault `to`
async function resealFor(
	{ records }: Replica,
	id: string,
	key: CryptoKey,
	to: { id: string; key: CryptoKey }
) {
	const sealed = new Map<string, StoredRecord>();
	await Promise.all(
		[...records].map(async ([name, record]) => {
			if (!name.startsWith(ITEM) || record?.v !== id) return;
			// What does not open with it came with the other key
			const entry = await openEntry(name, record, async () => ({ key }));
			if (!entry) return;
			const item = name.slice(ITEM.length);
			sealed.set(name, await sealEntry({ ...entry, v: to.id }, item, to));
		})
	);
	return sealed;
}

// A new vault whose id belongs to somebody else on the server: as with an entry
async function renameVault(
	now: Replica,
	id: string,
	{ accountId, userKey }: Opened
): Promise<ReplicaPatch | null> {
	const { records, marks } = now;
	const record = records.get(VAULT + id);
	if (!record || marks.get(VAULT + id)?.base !== null) return null;
	const old = await openVault(id, record as VaultRecord, userKey);
	const newId = freeId(id, (other) => records.has(VAULT + other));
	const next = await createVault(accountId, userKey, old.name, newId);
	const sealed = await resealFor(now, id, old.key, next);
	return {
		records: new Map<string, StoredRecord | undefined>([
			...sealed,
			[VAULT + newId, next.record],
			[VAULT + id, undefined],
		]),
		marks: new Map<string, Mark | undefined>([
			...marksOf(now, sealed),
			[VAULT + newId, NEW],
			[VAULT + id, undefined],
		]),
	};
}

// The server has a vault with this id and another key, for example because two
// devices have restored the same backup. Its key counts from now on.
async function resealVault(
	now: Replica,
	id: string,
	{ userKey }: Opened
): Promise<ReplicaPatch | null> {
	const vault = VAULT + id;
	const mine = now.records.get(vault);
	const { theirs } = now.marks.get(vault) ?? {};
	const target = theirs?.server ?? theirs;
	if (!mine || !target?.record || target.record.key === mine.key) return null;
	const there = target.record as VaultRecord;
	const own = await openVault(id, mine as VaultRecord, userKey);
	const other = await openVault(id, there, userKey);
	const sealed = await resealFor(now, id, own.key, { id, key: other.key });
	// Two names are merged like any others
	const isSame = own.name === other.name;
	const record = isSame
		? there
		: await withVaultName(id, there, other.key, own.name);
	const { revision } = target;
	const mark = isSame ? undefined : { revision, base: null, theirs: target };
	return {
		records: new Map<string, StoredRecord>([...sealed, [vault, record]]),
		marks: new Map<string, Mark | undefined>([
			...marksOf(now, sealed),
			[vault, mark],
		]),
		revisions: new Map([[vault, revision]]),
	};
}

// The server has the vault sealed to the user key of today, and here it is still sealed to
// the one from before a recovery: the old secret was entered, here or on another device. It
// is the same key if both names open with it.
async function unsealVault(
	now: Replica,
	id: string,
	{ userKey }: Opened
): Promise<ReplicaPatch | null> {
	const vault = VAULT + id;
	const mine = now.records.get(vault);
	const mark = now.marks.get(vault);
	const target = mark?.theirs?.server ?? mark?.theirs;
	const there = target?.record;
	if (mine?.sealed === undefined || !there || there.sealed !== undefined)
		return null;
	const record = { ...mine, key: there.key };
	delete record.sealed;
	await openVault(id, record as VaultRecord, userKey);
	const isNamedHere = record.name !== there.name;
	const wasNamedThere = mark?.base?.name !== there.name;
	const { revision } = target;
	// Else the next sync takes the conflict of two names for solved
	const base =
		!wasNamedThere || !mark
			? there
			: mark.base && { ...there, name: mark.base.name };
	const next: Mark | undefined = isNamedHere
		? {
				...{ revision, base },
				...(wasNamedThere && { theirs: target }),
			}
		: undefined;
	const records = new Map([...now.records, [vault, record]]);
	const marks = new Map(now.marks);
	if (next) marks.set(vault, next);
	else marks.delete(vault);
	const needed = oldKeysIn({ ...now, records, marks });
	return {
		records: new Map([[vault, record]]),
		// The own ones: `dropOldKeys`
		sealed: now.sealed.filter(
			({ keyId, own }) =>
				own || keyId !== mine.sealed || needed.has(keyId)
		),
		revisions: new Map([[vault, revision]]),
		marks: new Map([[vault, next]]),
	};
}

// Whether the key which the server has for the vault does not open here. Then
// `resealVault` cannot help, and nothing in the vault is sent.
async function isClosed(
	{ records, marks }: Replica,
	id: string,
	{ userKey }: Opened
): Promise<boolean> {
	const { theirs } = marks.get(VAULT + id) ?? {};
	const there = (theirs?.server ?? theirs)?.record;
	const mine = records.get(VAULT + id);
	if (!mine || !there || there.key === mine.key) return false;
	return openVault(id, there as VaultRecord, userKey).then(
		() => false,
		() => true
	);
}

// The server has none after a restored backup: the ones here are sent again.
// By itself only for the login they came from, so that no other one gets them;
// `isAsked`: the user wants this one to have them.
export async function sendMissingKeys(
	store: ReplicaStore,
	{ accountId }: Opened,
	isAsked = false
): Promise<void> {
	const { keys, owner } = await statusItem.getValue();
	const login = await loginItem.getValue();
	if (keys !== 'missing' || !login?.token) return;
	if (!isAsked && ownerOf(login) !== owner) return;
	const { records } = await store.read();
	const account = records.get(ACCOUNT + accountId);
	const vaults = new Map<string, VaultRecord>();
	for (const [key, record] of records)
		// Those of organisations are not of this account
		if (key.startsWith(VAULT) && record && !isShared(record))
			vaults.set(key.slice(VAULT.length), record as VaultRecord);
	if (!account || vaults.size === 0) return;
	await createKeys(accountId, account as unknown as AccountRecord, vaults, {
		...login,
		token: login.token,
	});
	await syncInUse();
}

// Vaults which the server has deleted, but which never left this device: a
// backup has brought them back here. One that was sent before is a question for
// the user, as another device may have deleted it.
export const restoredVaults = (
	{ lostVaults = [], refused = {} }: SyncStatus,
	marks: Map<string, Mark>
): string[] =>
	lostVaults.filter((id) => {
		const mark = marks.get(VAULT + id);
		return (
			mark?.base === null &&
			!mark.sent &&
			!mark.theirs &&
			new Map(Object.entries(refused)).get(VAULT + id) !== 'EX'
		);
	});

// One after the other: each step can be repeated, and a sync follows whatever
// it has changed.
export async function finishSync(opened: Opened): Promise<void> {
	const store = createReplicaStore();
	await sendMissingKeys(store, opened);
	const status = await statusItem.getValue();
	const { refused = {}, lostVaults = [] } = status;
	const { marks } = await store.read();
	for (const id of restoredVaults(status, marks))
		await replace(store, (now) => renameVault(now, id, opened)).catch(
			report
		);
	const taken = Object.entries(refused)
		.filter(([, code]) => code === 'EX')
		.map(([key]) => key);
	for (const key of taken) {
		const id = key.slice(VAULT.length);
		// One which was deleted on another device is not created again
		if (key.startsWith(VAULT) && !lostVaults.includes(id))
			await replace(store, (now) => renameVault(now, id, opened)).catch(
				report
			);
	}
	const items = taken.filter((key) => key.startsWith(ITEM));
	if (items.length > 0)
		await replace(store, (now) => renameItems(now, items, opened)).catch(
			report
		);

	await mergeAll(store, opened);
}

// Merges what fits together, and reseals what lies in a vault with another key.
// The rest is for the user.
export async function mergeAll(
	store: ReplicaStore,
	opened: Opened
): Promise<void> {
	const { marks } = await store.read();
	// What the server has sealed to an old key needs that, and no choice: `missingVaults`
	const open = [...marks].flatMap(([key, { theirs }]) =>
		theirs && (theirs.server ?? theirs).record?.sealed === undefined
			? [key]
			: []
	);
	for (const key of open) {
		const id = key.slice(VAULT.length);
		// One whose key does not open here must not keep the others waiting
		if (!key.startsWith(VAULT)) continue;
		await replace(store, (now) => unsealVault(now, id, opened)).catch(
			report
		);
		if (await isClosed(await store.read(), id, opened)) await setSign(key);
		else
			await replace(store, (now) => resealVault(now, id, opened)).catch(
				report
			);
	}
	for (const key of open) await mergeOne(store, key, opened);
}
