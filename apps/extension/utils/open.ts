// Opens the records of the storage with the key of the user
import {
	openItem,
	openVault,
	sealItem,
	type ItemContent,
	type ItemRecord,
} from '@wirelock/core';
import type { StoredRecord } from '@wirelock/client';
import type { Opened } from '../composables/useAuth';
import type { Item, Tag, Trashed } from '../types/items';
import { readOldKeys } from './oldKeys';
import { StorageError, isShared, type AnyVault, type Records } from './records';
import { openSharedKeys } from './sharedKeys';
import { isTrashed } from './trash';

// Only of a vault of an organisation: `version` of the key, and `wrap`, the `key` of the
// record it was opened from
export type OpenVaults = Map<
	string,
	{ name: string; key: CryptoKey; version?: number; wrap?: string }
>;

type Stored = Records['items'] extends Map<string, infer Item> ? Item : never;

// What this page has opened since `account` was unlocked, by entry id
const nothing = (account: string | null) => ({
	account,
	// What each vault key was opened from. One which is not in here, as in a recovery,
	// comes from elsewhere: nothing counts for it, and nothing is kept of it.
	sources: new WeakMap<CryptoKey, string>(),
	// What `openVaults` has given out, also without any vault which opens
	own: new WeakSet<OpenVaults>(),
	items: new Map<
		string,
		{
			source: string;
			record: Pick<Stored, 'v' | 'k' | 'd' | 'kv'>;
			content: ItemContent;
		}
	>(),
});
let memory = nothing(null);

// Drops all of it. What is still being opened goes into the dropped one. `account`: the
// one which is unlocked from now on; without it nothing is kept.
export function forget(account: string | null = null): void {
	memory = nothing(account);
}

// The vaults of the account, without those which do not open
export async function openVaults(
	{ vaults }: Pick<Records, 'vaults'>,
	opened: Opened
): Promise<OpenVaults> {
	const { account, sources, own } = memory;
	const open: OpenVaults = new Map();
	const shared = new Map<string, AnyVault>();
	const isOld = ({ sealed }: AnyVault) => sealed !== undefined;
	const old = [...vaults.values()].some(isOld)
		? await readOldKeys(opened)
		: [];
	for (const [id, record] of vaults) {
		if (record.account !== opened.accountId) continue;
		if (isShared(record)) {
			shared.set(id, record);
			continue;
		}
		const keys = isOld(record)
			? old.filter(({ keyId }) => keyId === record.sealed)
			: [{ key: opened.userKey }];
		for (const { key } of keys)
			await openVault(id, record, key).then(
				(vault) => open.set(id, vault),
				() => {}
			);
	}
	for (const [id, vault] of await openSharedKeys(shared, opened))
		open.set(id, { ...vault, wrap: shared.get(id)!.key });
	// It may have been locked before this began
	if (account === opened.accountId) {
		own.add(open);
		for (const [id, { key, version }] of open)
			sources.set(key, `${version}:${vaults.get(id)!.key}`);
	}
	return open;
}

// For the vault it goes into, with the key which that has now
export async function sealContent(
	id: string,
	vaultId: string,
	content: ItemContent,
	vaults: OpenVaults
): Promise<ItemRecord & Pick<StoredRecord, 'kv'>> {
	const vault = vaults.get(vaultId);
	if (!vault) throw new StorageError('noVault');
	const { key, version } = vault;
	const record = await sealItem(vaultId, key, id, content, version);
	return version === undefined ? record : { ...record, kv: version };
}

// Whoever gets it may change it. Fields of a later version are left alone by everybody.
const copyOf = (content: ItemContent): ItemContent =>
	'tags' in content && content.tags
		? { ...content, tags: [...content.tags] }
		: { ...content };

// Without opening anything: only if everything it was opened from is still the same
function recall(
	id: string,
	record: Stored,
	vaults: OpenVaults
): ItemContent | undefined {
	const known = memory.items.get(id);
	const vault = vaults.get(record.v);
	return known &&
		vault &&
		known.source === memory.sources.get(vault.key) &&
		known.record.v === record.v &&
		known.record.k === record.k &&
		known.record.d === record.d &&
		known.record.kv === record.kv &&
		// `openItem` refuses any other
		(record.t === undefined || Number.isFinite(record.t))
		? copyOf(known.content)
		: undefined;
}

export async function openContent(
	id: string,
	record: Stored,
	vaults: OpenVaults
): Promise<ItemContent | null> {
	const known = recall(id, record, vaults);
	if (known) return known;
	const vault = vaults.get(record.v);
	if (!vault) return null;
	const { items, sources } = memory;
	const content = await openItem(
		...([id, record, vault.key, vault.version] as const)
	).catch(() => null);
	const source = sources.get(vault.key);
	if (!content || source === undefined) return content;
	const { v, k, d, kv } = record;
	items.set(id, { source, record: { v, k, d, kv }, content });
	return copyOf(content);
}

// What this page opens at once, before it does anything else
const PORTION = 200;
// Not a timer: those of a hidden page wait for a second
export const pause = () =>
	new Promise<void>((done) => {
		const { port1, port2 } = new MessageChannel();
		port1.onmessage = () => {
			port1.close();
			done();
		};
		port2.postMessage(null);
	});

// A folder which is in another vault now is none, one which is damaged or not
// there may still come back
export const isElsewhere = (
	{ items }: Records,
	id: string,
	vaultId: string
) => {
	const vault = items.get(id)?.v;
	return !!vault && vault !== vaultId;
};

// Leaves out what belongs to other accounts. `StorageError('locked')`: the page was locked
// while there was still something to open.
export async function openItems(
	records: Records,
	vaults: OpenVaults,
	opened: Opened
): Promise<{ items: Item[]; trash: Trashed[]; tags: Tag[] }> {
	const before = memory;
	// What is gone, or in a vault which is closed by now. A recovery passes only some vaults.
	if (before.own.has(vaults))
		for (const id of before.items.keys())
			if (!vaults.has(records.items.get(id)?.v ?? ''))
				before.items.delete(id);
	const isLeftOut = (record: Stored): boolean => {
		const vault = records.vaults.get(record.v);
		const account = vault?.account;
		if (account !== undefined && account !== opened.accountId) return true;
		// Of a private vault from before a recovery which is still closed, or one of an
		// organisation whose key does not open yet: it shows as a whole, and nobody may
		// delete what is in it one by one
		if (
			(vault?.sealed !== undefined || isShared(vault)) &&
			!vaults.has(record.v)
		)
			return true;
		// Its vault is out of reach, and only a change of it waits: `isHidden`
		return account === undefined && isShared(record);
	};
	const contents = new Map<string, ItemContent | null>();
	const closed: [id: string, record: Stored][] = [];
	for (const [id, record] of records.items) {
		if (isLeftOut(record)) continue;
		const known = recall(id, record, vaults);
		if (known) contents.set(id, known);
		else closed.push([id, record]);
	}
	for (let at = 0; at < closed.length; at += PORTION) {
		if (at > 0) await pause();
		if (memory !== before) throw new StorageError('locked');
		await Promise.all(
			closed
				.slice(at, at + PORTION)
				.map(async ([id, record]) =>
					contents.set(id, await openContent(id, record, vaults))
				)
		);
	}

	const tags: Tag[] = [];
	const items: Item[] = [];
	const trash: Trashed[] = [];
	for (const [id, { v: vaultId, t }] of records.items) {
		const content = contents.get(id);
		if (content === undefined) continue;
		const stored = { id, vaultId };
		if (content?.type === 'tag') {
			// Shown as a tag even with a `t`, which nothing here gives it.
			// `purgeExpired` works without keys and would remove it.
			const { name, color, createdAt } = content;
			tags.push({ ...stored, name, color, createdAt });
			continue;
		}
		let item: Item = { ...stored, type: 'unreadable', parentId: null };
		if (content) {
			const { parentId } = content;
			const lost = parentId && isElsewhere(records, parentId, vaultId);
			item = { ...content, ...stored, parentId: lost ? null : parentId };
		}
		if (!isTrashed(t)) items.push(item);
		else if (
			item.type === 'unreadable' &&
			!records.vaults.has(item.vaultId)
		)
			trash.push({ ...item, noVault: true, deletedAt: t });
		else trash.push({ ...item, deletedAt: t });
	}
	return { items, trash, tags };
}
