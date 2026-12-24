// Deleted entries: they keep their record, with the time `t` of docs/format.md
import type { Trashed } from '../types/items';
import { childrenOf, descendantIds } from './items';
import { ITEM, readRecords, writeRecords } from './records';
import { accountIdItem, areaOf, storedMethod, withItemsLock } from './vault';

export const TRASH_DAYS = 30;
export const TRASH_ALARM = 'trash';
const DAY_MS = 86_400_000;

// Anything may have written `t`: what is not a time is not in the trash
export const isTrashed = (t: unknown): t is number => Number.isFinite(t);

export const isExpired = (t: unknown, now = Date.now()): boolean =>
	isTrashed(t) && t <= now - TRASH_DAYS * DAY_MS;

export const daysLeft = (t: number, now = Date.now()): number =>
	Math.min(
		TRASH_DAYS,
		Math.max(1, Math.ceil(TRASH_DAYS - (now - t) / DAY_MS))
	);

const deletedAt = (items: Trashed[], time: number) =>
	items.filter((i) => i.deletedAt === time);

// What was deleted itself, not along with its folder
export const trashRoots = (items: Trashed[]): Trashed[] =>
	[...new Set(items.map((i) => i.deletedAt))].flatMap((time) =>
		childrenOf(deletedAt(items, time), null)
	);

// With what was deleted along with it
export function trashGroup(items: Trashed[], id: string): Trashed[] {
	const root = items.find((i) => i.id === id);
	if (!root) return [];
	const together = deletedAt(items, root.deletedAt);
	const ids = new Set(descendantIds(together, id));
	return together.filter((i) => ids.has(i.id));
}

// Without a key, so also while locked: only for the account opened last. What
// belongs to a vault which is not there (yet) stays.
export async function purgeExpired(): Promise<void> {
	await withItemsLock(async () => {
		const accountId = await accountIdItem.getValue();
		if (!accountId) return;
		const method = await storedMethod();
		const { vaults, items } = await readRecords(areaOf(method));
		const expired = [...items].filter(
			([, { v, t }]) =>
				vaults.get(v)?.account === accountId && isExpired(t)
		);
		await writeRecords(
			method,
			{},
			expired.map(([id]) => ITEM + id)
		);
	});
}
