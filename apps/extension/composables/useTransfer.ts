// Many entries at once: imports, backups and restoring them
import {
	MAX_TIME,
	createVault as newVault,
	isDate,
	sealItem,
	type BackupContent,
	type BackupItem,
} from '@wirelock/core';
import type { ReadableItem, Tag } from '../types/items';
import { readable } from '../utils/items';
import { openContent, openItems } from '../utils/open';
import { ITEM, VAULT, StorageError, writeRecords } from '../utils/records';
import { planRestore, type OnDuplicate } from '../utils/transfer';
import { isTrashed } from '../utils/trash';
import { withItemsLock } from '../utils/vault';
import { changeVaults, current, sealTag, show } from './itemStore';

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

export const useTransfer = () => ({ addAll, backupContent, restoreBackup });
