// Deleted entries: they keep their record, with the time `t` of docs/format.md
import { MAX_TIME, isDate } from '@wirelock/core';
import type { Trashed } from '../types/items';
import { childrenOf, descendantIds, readable, unreadableOf } from './items';
import { ITEM, bytesOf, readRecords, writeRecords } from './records';
import { accountIdItem, areaOf, storedMethod, withItemsLock } from './vault';

export const TRASH_DAYS = 30;
export const TRASH_ALARM = 'trash';
const DAY_MS = 86_400_000;

// Anything may have written `t`: what is not a time is not in the trash
export const isTrashed = (t: unknown): t is number => Number.isFinite(t);

// Nothing is deleted for a time which cannot be one
export const isExpired = (t: unknown, now = Date.now()): boolean =>
	isDate(t) && t <= now - TRASH_DAYS * DAY_MS;

// As a backup holds it, whose times are dates: what has none never expires
export const backupTime = (t: number): number => (isDate(t) ? t : MAX_TIME);

export const daysLeft = (t: number, now = Date.now()): number =>
	isDate(t)
		? Math.min(
				TRASH_DAYS,
				Math.max(1, Math.ceil(TRASH_DAYS - (now - t) / DAY_MS))
			)
		: TRASH_DAYS;

// What was deleted itself, not along with its folder
export const trashRoots = (items: Trashed[]): Trashed[] =>
	[...Map.groupBy(items, (i) => i.deletedAt).values()].flatMap((together) => [
		...childrenOf(readable(together), null),
		...unreadableOf(together),
	]);

// With what was deleted along with it
export function trashGroup(items: Trashed[], id: string): Trashed[] {
	const root = items.find((i) => i.id === id);
	if (!root) return [];
	// What does not open takes nothing along, which would go unseen
	if (root.type === 'unreadable') return [root];
	const together = readable(
		items.filter((i) => i.deletedAt === root.deletedAt)
	);
	const ids = new Set(descendantIds(together, id));
	return together.filter((i) => ids.has(i.id));
}

// Without a key: the records of the account opened last. What belongs to a
// vault which is not there (yet) is left out.
async function ownRecords() {
	const accountId = await accountIdItem.getValue();
	const method = await storedMethod();
	const { vaults, items } = await readRecords(areaOf(method));
	const own = [...items].filter(
		([, { v }]) => !!accountId && vaults.get(v)?.account === accountId
	);
	return { method, own };
}

// What emptying the trash would free, not counting the entry `except`, which is
// about to be saved
export async function trashBytes(except?: string): Promise<number> {
	const { own } = await ownRecords();
	return bytesOf(
		Object.fromEntries(
			own
				.filter(([id, { t }]) => id !== except && isTrashed(t))
				.map(([id, record]) => [ITEM + id, record])
		)
	);
}

// Also while locked. The server counts the days of its entries itself.
export async function purgeExpired(): Promise<void> {
	await withItemsLock(async () => {
		if ((await storedMethod()) === 'server') return;
		const { method, own } = await ownRecords();
		const expired = own.filter(([, { t }]) => isExpired(t));
		await writeRecords(
			method,
			{},
			expired.map(([id]) => ITEM + id)
		);
	});
}
