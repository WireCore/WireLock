import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import background from '../entrypoints/background';
import type { Trashed } from '../types/items';
import { bookmark, folder, type NewItem } from '../test/pages';
import {
	TRASH_ALARM,
	daysLeft,
	isExpired,
	purgeExpired,
	trashBytes,
	trashGroup,
	trashRoots,
} from './trash';
import { accountIdItem, savingMethodItem } from './vault';

const DAY = 86_400_000;
const now = Date.now();
const local = () => browser.storage.local;

const trashed = (item: NewItem, deletedAt: number) => ({
	...item,
	vaultId: 'v',
	deletedAt,
});
const ids = (items: Trashed[]) => items.map((i) => i.id);

beforeEach(() => fakeBrowser.reset());
afterEach(() => vi.restoreAllMocks());

describe('the 30 days', () => {
	it.each([
		[now - 30 * DAY, true],
		[now - 30 * DAY + 1, false],
		[now + DAY, false],
		['x', false],
		[String(now - 31 * DAY), false],
		[undefined, false],
		[null, false],
		[NaN, false],
		[-Infinity, false],
		// Finite, but no date
		[-9e15, false],
		[1e300, false],
		[-8.64e15, true],
	])('%s is expired: %s', (t, expected) => {
		expect(isExpired(t, now)).toBe(expected);
	});

	it('counts what is left in days, the last one until the end', () => {
		expect(daysLeft(now, now)).toBe(30);
		expect(daysLeft(now - 29.5 * DAY, now)).toBe(1);
		// Not cleared yet
		expect(daysLeft(now - 40 * DAY, now)).toBe(1);
		// By a clock which is ahead
		expect(daysLeft(now + 5 * DAY, now)).toBe(30);
		// No date
		expect(daysLeft(1e300, now)).toBe(30);
		expect(daysLeft(-9e15, now)).toBe(30);
	});
});

describe('what was deleted together', () => {
	// Entry a was deleted first, then its folder with entry b
	const F = trashed(folder('F'), 2);
	const a = trashed(bookmark('a', 'F'), 1);
	const b = trashed(bookmark('b', 'F'), 2);

	it('shows as one entry, what was deleted before it on its own', () => {
		expect(ids(trashRoots([F, a, b]))).toEqual(['F', 'a']);
		expect(ids(trashGroup([F, a, b], 'F'))).toEqual(['F', 'b']);
		expect(ids(trashGroup([F, a, b], 'a'))).toEqual(['a']);
		expect(trashGroup([F, a, b], 'gone')).toEqual([]);
	});

	it('has each entry which does not open on its own, alone', () => {
		const broken = {
			id: 'F',
			vaultId: 'v',
			type: 'unreadable' as const,
			parentId: null,
			deletedAt: 2,
		};
		expect(ids(trashRoots([broken, b])).sort()).toEqual(['F', 'b']);
		expect(ids(trashGroup([broken, b], 'F'))).toEqual(['F']);
	});

	it('is reachable without its folder and in a cycle of folders', () => {
		expect(ids(trashRoots([a, b]))).toEqual(['a', 'b']);
		const x = trashed(folder('x', 'y'), 1);
		const y = trashed(folder('y', 'x'), 1);
		const roots = trashRoots([x, y]);
		expect(roots).toHaveLength(1);
		expect(ids(trashGroup([x, y], roots[0].id))).toEqual(['x', 'y']);
	});
});

const vault = (account: string) => ({ account, key: 'k', name: 'n' });
const item = (v: string, t?: unknown) => ({
	v,
	k: 'k',
	d: 'd',
	...(t !== undefined && { t }),
});
const old = now - 31 * DAY;
const EXPIRED = {
	'wl1:item:old': item('own', old),
	'wl1:item:older': item('own', 5),
};
const KEPT = {
	'wl1:vault:own': vault('me'),
	'wl1:vault:foreign': vault('other'),
	'wl1:item:live': item('own'),
	'wl1:item:recent': item('own', now - 29 * DAY),
	'wl1:item:future': item('own', now + DAY),
	'wl1:item:text': item('own', String(old)),
	'wl1:item:noDate': item('own', -9e15),
	'wl1:item:foreign': item('foreign', old),
	// Its vault may still arrive through sync
	'wl1:item:early': item('missing', old),
	'wl1:item:damaged': { t: old },
	unrelated: { v: 'own', t: old },
};

describe('purgeExpired', () => {
	it.each(['local', 'browsercloud'] as const)(
		'deletes only what has expired of the last account, without a key: %s',
		async (method) => {
			const [used, unused] =
				method === 'local' ? ['local', 'sync'] : ['sync', 'local'];
			const areaOf = (name: string) =>
				browser.storage[name as 'local' | 'sync'];
			await savingMethodItem.setValue(method);
			await accountIdItem.setValue('me');
			await areaOf(used).set({ ...KEPT, ...EXPIRED });
			await areaOf(unused).set(EXPIRED);
			const remove = vi.spyOn(areaOf(used), 'remove');

			await purgeExpired();

			expect(remove).toHaveBeenCalledOnce();
			const keys = Object.keys({ ...KEPT, ...EXPIRED });
			expect(await areaOf(used).get(keys)).toEqual(KEPT);
			expect(await areaOf(unused).get(Object.keys(EXPIRED))).toEqual(
				EXPIRED
			);
		}
	);

	it('deletes nothing while no account is known', async () => {
		await local().set({ ...KEPT, ...EXPIRED });
		await purgeExpired();
		expect(await local().get(null)).toEqual({ ...KEPT, ...EXPIRED });
	});

	it('spares what another page restores first', async () => {
		await accountIdItem.setValue('me');
		await local().set({ ...KEPT, ...EXPIRED });
		const restoring = navigator.locks.request('wirelock-items', () =>
			local().set({ 'wl1:item:old': item('own') })
		);
		await Promise.all([restoring, purgeExpired()]);
		expect(await local().get(Object.keys(EXPIRED))).toEqual({
			'wl1:item:old': item('own'),
		});
	});
});

describe('trashBytes', () => {
	it('counts what emptying would free for the last account', async () => {
		await accountIdItem.setValue('me');
		await local().set(KEPT);
		const gone = {
			'wl1:item:recent': KEPT['wl1:item:recent'],
			'wl1:item:future': KEPT['wl1:item:future'],
			'wl1:item:noDate': KEPT['wl1:item:noDate'],
		};
		const size = Object.entries(gone).reduce(
			(sum, [key, value]) =>
				sum + key.length + JSON.stringify(value).length,
			0
		);
		expect(await trashBytes()).toBe(size);
		// Not the entry which is being saved
		const one =
			'wl1:item:future'.length +
			JSON.stringify(gone['wl1:item:future']).length;
		expect(await trashBytes('future')).toBe(size - one);
	});
});

describe('the background', () => {
	it('sets the alarm again when the browser starts', async () => {
		void background.main();
		await vi.waitFor(async () =>
			expect(await browser.alarms.get(TRASH_ALARM)).toBeDefined()
		);
		// Firefox does not keep it
		await browser.alarms.clear(TRASH_ALARM);

		await fakeBrowser.runtime.onStartup.trigger();

		await vi.waitFor(async () =>
			expect(await browser.alarms.get(TRASH_ALARM)).toBeDefined()
		);
	});

	it('sets the alarm once and clears the trash on it', async () => {
		const create = vi.spyOn(browser.alarms, 'create');
		void background.main();
		await vi.waitFor(() =>
			expect(create).toHaveBeenCalledExactlyOnceWith(TRASH_ALARM, {
				delayInMinutes: 1,
				periodInMinutes: 720,
			})
		);
		const get = vi.spyOn(browser.alarms, 'get');
		// Woken up again: a new alarm would start its time anew
		void background.main();
		await vi.waitFor(() => expect(get).toHaveBeenCalled());
		await get.mock.results[0].value;
		expect(create).toHaveBeenCalledOnce();

		await accountIdItem.setValue('me');
		await local().set({ ...KEPT, ...EXPIRED });
		await fakeBrowser.alarms.onAlarm.trigger({
			name: TRASH_ALARM,
			scheduledTime: now,
			persistAcrossSessions: true,
		});
		await vi.waitFor(async () =>
			expect(await local().get(Object.keys(EXPIRED))).toEqual({})
		);
	});
});
