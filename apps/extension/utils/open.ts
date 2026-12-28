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

// The vaults of the account, without those which do not open
export async function openVaults(
	{ vaults }: Pick<Records, 'vaults'>,
	opened: Opened
): Promise<OpenVaults> {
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

export async function openContent(
	id: string,
	record: ItemRecord,
	vaults: OpenVaults
): Promise<ItemContent | null> {
	const vault = vaults.get(record.v);
	return vault
		? openItem(id, record, vault.key, vault.version).catch(() => null)
		: null;
}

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

// Leaves out what belongs to other accounts
export async function openItems(
	records: Records,
	vaults: OpenVaults,
	opened: Opened
): Promise<{ items: Item[]; trash: Trashed[]; tags: Tag[] }> {
	const tags: Tag[] = [];
	const all = await Promise.all(
		[...records.items].map(async ([id, record]): Promise<Item | null> => {
			const account = records.vaults.get(record.v)?.account;
			if (account !== undefined && account !== opened.accountId)
				return null;
			// Of a private vault from before a recovery which is still closed, or one of an
			// organisation whose key does not open yet: it shows as a whole, and nobody may
			// delete what is in it one by one
			const vault = records.vaults.get(record.v);
			if (
				(vault?.sealed !== undefined || isShared(vault)) &&
				!vaults.has(record.v)
			)
				return null;
			// Its vault is out of reach, and only a change of it waits: `isHidden`
			if (account === undefined && isShared(record)) return null;
			const content = await openContent(id, record, vaults);
			const stored = { id, vaultId: record.v };
			if (content?.type === 'tag') {
				// Shown as a tag even with a `t`, which nothing here gives it.
				// `purgeExpired` works without keys and would remove it.
				const { name, color, createdAt } = content;
				tags.push({ ...stored, name, color, createdAt });
				return null;
			}
			if (!content)
				return { ...stored, type: 'unreadable', parentId: null };
			const { parentId } = content;
			const lost = parentId && isElsewhere(records, parentId, record.v);
			return { ...content, ...stored, parentId: lost ? null : parentId };
		})
	);
	const items: Item[] = [];
	const trash: Trashed[] = [];
	for (const item of all) {
		if (!item) continue;
		const t = records.items.get(item.id)?.t;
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
