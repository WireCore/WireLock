// What a sync leaves to a page which is unlocked: it needs the keys
import {
	mergeEntry,
	writeMerge,
	type Entry,
	type Mark,
	type MergedEntry,
	type Replica,
	type ReplicaPatch,
	type ReplicaStore,
	type StoredRecord,
} from '@wirelock/client';
import {
	copyId,
	createVault,
	openItem,
	openVault,
	randomId,
	sealItem,
	withVaultName,
	type AccountRecord,
	type ItemContent,
	type ItemRecord,
	type VaultRecord,
} from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import { ACCOUNT, ITEM, VAULT } from './records';
import { report } from './report';
import { createKeys, loginItem } from './server';
import { conflictKey, createReplicaStore } from './serverArea';
import { ownerOf, statusItem, syncInUse } from './syncRunner';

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
	  } & Partial<MergedEntry>)
	| { kind: 'vault'; mine: string | null; theirs: string | null }
);

type Vaults = (id?: string) => Promise<CryptoKey | null>;

// Also of a vault which was removed here
const vaultKeys =
	({ records, marks }: Replica, { userKey }: Opened): Vaults =>
	async (id = '') => {
		const mark = marks.get(VAULT + id);
		const record = records.get(VAULT + id) ?? mark?.base;
		if (!record) return null;
		return openVault(id, record as VaultRecord, userKey).then(
			({ key }) => key,
			() => null
		);
	};

async function openEntry(
	key: string,
	record: StoredRecord | null | undefined,
	vaults: Vaults
): Promise<Entry | null> {
	const vault = await vaults(record?.v);
	if (!record || !vault) return null;
	const id = key.slice(ITEM.length);
	return openItem(id, record as ItemRecord, vault).then(
		(content) => ({ v: record.v!, t: record.t, content }),
		() => null
	);
}

// `null`: there is nothing to merge, or not before the next sync, which brings
// back a vault that is missing
export async function openMerge(
	now: Replica,
	key: string,
	opened: Opened
): Promise<OpenMerge | null> {
	const record = now.records.get(key);
	const mark = now.marks.get(key);
	const other = mark?.theirs?.record;
	if (!record || !mark || !other || record.key !== other.key) return null;
	const seen = { record, mark };
	if (key.startsWith(VAULT)) {
		const nameOf = (vault: StoredRecord) =>
			openVault(
				key.slice(VAULT.length),
				vault as VaultRecord,
				opened.userKey
			).then(
				({ name }) => name,
				() => null
			);
		const [mine, theirs] = [await nameOf(record), await nameOf(other)];
		return { key, seen, kind: 'vault', mine, theirs };
	}
	if ([record, other].some(({ v }) => !now.records.get(VAULT + v)))
		return null;
	const vaults = vaultKeys(now, opened);
	const open = (stored?: StoredRecord | null) =>
		openEntry(key, stored, vaults);
	const [mine, theirs] = [await open(record), await open(other)];
	const both = { key, seen, kind: 'item' as const, mine, theirs };
	if (!mine || !theirs) return both;
	const base = await open(mark.base);
	const sent = await open(mark.sent);
	// One which does not open any more leaves nothing to compare with
	const canCompare = (!mark.base || !!base) && (!mark.sent || !!sent);
	const merged = canCompare
		? mergeEntry(base, sent, mine, theirs)
		: mergeEntry(null, undefined, mine, theirs);
	return { ...both, ...merged };
}

// Writes the version of one side as it is, or what `mergeEntry` and the user
// made of both. False: it has changed meanwhile, or the vault is gone.
export async function closeMerge(
	store: ReplicaStore,
	{ key, seen, ...merge }: OpenMerge,
	choice: 'mine' | 'theirs' | Entry,
	opened: Opened
): Promise<boolean> {
	const { record, mark } = seen;
	if (typeof choice === 'string') {
		const side = choice === 'mine' ? record : mark.theirs!.record!;
		const { t, ...rest } = side;
		const time = 'merged' in merge && merge.merged ? merge.merged.t : t;
		return writeMerge(store, key, seen, {
			...rest,
			...(Number.isFinite(time) && { t: time }),
		});
	}
	const { v, t, content } = choice;
	const vault = await vaultKeys(await store.read(), opened)(v);
	if (!vault) return false;
	const sealed = await sealItem(v, vault, key.slice(ITEM.length), content);
	return writeMerge(store, key, seen, {
		...sealed,
		...(Number.isFinite(t) && { t: t! }),
	});
}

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
		let choice: Parameters<typeof closeMerge>[2] | undefined;
		if (merge.kind === 'vault') {
			if (merge.mine !== null && merge.mine === merge.theirs)
				choice = 'theirs';
		} else if (merge.conflicts?.length === 0)
			choice = merge.from ?? merge.merged;
		if (choice === undefined) {
			const name = conflictKey(key);
			if (!(name in (await browser.storage.local.get(name))))
				await browser.storage.local.set({
					[name]: { key, at: Date.now() },
				});
			return;
		}
		if (await closeMerge(store, merge, choice, opened)) return;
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
	const open = new Map<string, { entry: Entry; key: CryptoKey }>();
	const cached = new Map<string, CryptoKey | null>();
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
			sealed.set(ITEM + next, {
				...(await sealItem(entry.v, vault, next, content)),
				...(Number.isFinite(entry.t) && { t: entry.t! }),
			});
		})
	);
	const next = {
		records: new Map<string, StoredRecord | undefined>(sealed),
		marks: new Map<string, Mark | undefined>(),
	};
	for (const [key, old] of from) {
		next.marks.set(key, key === old ? marked(now, key) : NEW);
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
			const entry = await openEntry(name, record, async () => key);
			if (!entry) return;
			const item = name.slice(ITEM.length);
			sealed.set(name, {
				...(await sealItem(to.id, to.key, item, entry.content)),
				...(Number.isFinite(entry.t) && { t: entry.t! }),
			});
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

// The server has none after a restored backup: the ones here are sent again.
// Only for the login they came from, so that no other one gets them.
async function sendMissingKeys(
	store: ReplicaStore,
	{ accountId }: Opened
): Promise<void> {
	const { keys, owner } = await statusItem.getValue();
	const login = await loginItem.getValue();
	if (keys !== 'missing' || !login?.token || ownerOf(login) !== owner) return;
	const { records } = await store.read();
	const account = records.get(ACCOUNT + accountId);
	const vaults = new Map<string, VaultRecord>();
	for (const [key, record] of records)
		if (key.startsWith(VAULT) && record)
			vaults.set(key.slice(VAULT.length), record as VaultRecord);
	if (!account || vaults.size === 0) return;
	await createKeys(accountId, account as unknown as AccountRecord, vaults, {
		...login,
		token: login.token,
	});
	await syncInUse();
}

// One after the other: each step can be repeated, and a sync follows whatever
// it has changed.
export async function finishSync(opened: Opened): Promise<void> {
	const store = createReplicaStore();
	await sendMissingKeys(store, opened);
	const { refused = {}, lostVaults = [] } = await statusItem.getValue();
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
	const open = [...marks].flatMap(([key, { theirs }]) =>
		theirs ? [key] : []
	);
	for (const key of open) {
		const id = key.slice(VAULT.length);
		// One whose key does not open here must not keep the others waiting
		if (key.startsWith(VAULT))
			await replace(store, (now) => resealVault(now, id, opened)).catch(
				report
			);
	}
	for (const key of open) await mergeOne(store, key, opened);
}
