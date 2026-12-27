// Many entries at once: imports, backups and restoring them
import {
	createVault as newVault,
	type BackupContent,
	type BackupItem,
} from '@wirelock/core';
import type { ReadableItem, Tag } from '../types/items';
import { readable } from '../utils/items';
import {
	openContent,
	openItems,
	sealContent,
	type OpenVaults,
} from '../utils/open';
import {
	ITEM,
	StorageError,
	VAULT,
	isShared,
	writeRecords,
} from '../utils/records';
import { planRestore, type OnDuplicate } from '../utils/transfer';
import { backupTime, isTrashed } from '../utils/trash';
import { keptVaults } from '../utils/serverArea';
import { withItemsLock } from '../utils/vault';
import { changeVaults, current, isTurned, sealTag, show } from './itemStore';

// What an import adds, with the tags it needs: all in one write or nothing
async function addAll(entries: ReadableItem[], newTags: Tag[]): Promise<void> {
	const [items, account] = await withItemsLock(async () => {
		const { method, opened, records, vaults, rights } = await current();
		if (entries.some(({ vaultId }) => isTurned(rights, vaultId)))
			throw new StorageError('movedShared');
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
				await sealContent(id, vaultId, content, vaults),
			]),
			...newTags.map(async (tag) => [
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
		return [placed, opened.accountId] as const;
	});
	show(account, { items, tags: newTags });
}

// All vaults of the account as they are stored now, with the trash, but none of an
// organisation. `unreadable`: how many entries are missing in it.
async function backupContent(): Promise<{
	content: BackupContent;
	unreadable: number;
}> {
	return withItemsLock(async () => {
		const { opened, records, vaults } = await current();
		const own = [...vaults].filter(
			([id]) => !isShared(records.vaults.get(id))
		);
		const items = new Map(own.map(([id]) => [id, [] as BackupItem[]]));
		let unreadable = 0;
		await Promise.all(
			[...records.items].map(async ([id, record]) => {
				if (isShared(record)) return;
				const account = records.vaults.get(record.v)?.account;
				if (account !== undefined && account !== opened.accountId)
					return;
				const content = await openContent(id, record, vaults);
				if (!content) return void unreadable++;
				items.get(record.v)?.push({
					id,
					content,
					...(isTrashed(record.t) && { t: backupTime(record.t) }),
				});
			})
		);
		const all = own.map(([id, { name }]) => ({
			id,
			name,
			items: items.get(id) ?? [],
		}));
		return { content: { vaults: all }, unreadable };
	});
}

// Into the open account: all in one write or nothing, and as if there were no vaults
// of organisations. The list follows with the next load.
function restoreBackup(content: BackupContent, mode: OnDuplicate) {
	return changeVaults(async ({ method, opened, records, vaults }) => {
		const isOwn = (id: string) => !isShared(records.vaults.get(id));
		const inOwn = ({ vaultId }: { vaultId: string }) => isOwn(vaultId);
		const { items, trash, tags } = await openItems(records, vaults, opened);
		const plan = planRestore(
			content,
			{
				vaults: [...vaults]
					.filter(([id]) => isOwn(id))
					.map(([id, { name }]) => ({ id, name, size: 0 })),
				items: readable(items).filter(inOwn),
				trash: trash.filter(inOwn),
				tags: tags.filter(inOwn),
				takenIds: new Set([
					...records.vaults.keys(),
					...records.items.keys(),
					// Vaults which may still arrive through sync
					...[...records.items.values()].map(({ v }) => v),
					// Of organisations, which may come back with their entries
					...(await keptVaults()),
				]),
			},
			mode,
			// The server counts the 30 days from when it hears of the entry
			method === 'server' ? undefined : Date.now()
		);
		const open: OpenVaults = new Map(vaults);
		const made = await Promise.all(
			plan.vaults.map(async ({ id, name }) => {
				const { accountId, userKey } = opened;
				const vault = await newVault(accountId, userKey, name, id);
				open.set(id, { name, key: vault.key });
				return [VAULT + id, vault.record] as const;
			})
		);
		const sealed = await Promise.all([
			...[...plan.items, ...plan.trash].map(async (item) => {
				const { id, vaultId, deletedAt, ...content } = {
					deletedAt: undefined,
					...item,
				};
				const record = await sealContent(id, vaultId, content, open);
				return [ITEM + id, { ...record, t: deletedAt }] as const;
			}),
			...plan.tags.map(async (tag) => {
				const stored = records.items.get(tag.id);
				const before =
					stored && (await openContent(tag.id, stored, vaults));
				return [
					ITEM + tag.id,
					await sealTag(tag, open, before ?? undefined),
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

export const useTransfer = () => ({ addAll, backupContent, restoreBackup });
