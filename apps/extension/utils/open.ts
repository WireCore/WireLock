// Opens the records of the storage with the key of the user
import {
	openItem,
	openVault,
	type ItemContent,
	type ItemRecord,
} from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import type { Item, Tag, Trashed } from '../types/items';
import { isShared, type AnyVault, type Records } from './records';
import { openSharedKeys } from './sharedKeys';
import { isTrashed } from './trash';

// `version`: of the key, only of a vault of an organisation
export type OpenVaults = Map<
	string,
	{ name: string; key: CryptoKey; version?: number }
>;

// The vaults of the account, without those which do not open
export async function openVaults(
	{ vaults }: Records,
	opened: Opened
): Promise<OpenVaults> {
	const open: OpenVaults = new Map();
	const shared = new Map<string, AnyVault>();
	for (const [id, record] of vaults) {
		if (record.account !== opened.accountId) continue;
		if (isShared(record)) {
			shared.set(id, record);
			continue;
		}
		await openVault(id, record, opened.userKey).then(
			(vault) => open.set(id, vault),
			() => {}
		);
	}
	for (const [id, vault] of await openSharedKeys(shared, opened))
		open.set(id, vault);
	return open;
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
