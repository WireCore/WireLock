import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { copyId, randomId } from '@wirelock/core';
import type { ReadableItem } from '../types/items';
import {
	NEW_PASSWORD,
	OLD,
	OTHER,
	PASSWORD,
	bookmark,
	keyOf,
	onOtherDevice,
	openPage,
	openVault,
	settable,
	vaultData,
	type NewItem,
} from '../test/pages';
import { SYNC_QUOTA, SYNC_RESERVE } from '../utils/records';

const { local, sync } = browser.storage;
const savedMethod = async () => (await local.get('savingMethod')).savingMethod;

function failSwitch() {
	const area = settable('local');
	const set = area.set.bind(area);
	vi.spyOn(area, 'set').mockImplementation(async (values) => {
		if ('savingMethod' in values) throw new Error('BROKEN');
		return set(values);
	});
}
// Another order of the fields, as a browser may return them
const reverse = (value: unknown): unknown =>
	typeof value === 'object' && value !== null
		? Object.fromEntries(
				Object.entries(value)
					.reverse()
					.map(([key, part]) => [key, reverse(part)])
			)
		: value;
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

describe('useStorageMove', () => {
	beforeEach(() => fakeBrowser.reset());
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('moves the vault and lets other pages follow', async () => {
		const first = await openVault();
		await first.add();
		const data = await vaultData('local');
		const second = await openPage();

		await first.move.changeMethod('browsercloud');

		expect(first.app.savingMethod.value).toBe('browsercloud');
		expect(await savedMethod()).toBe('browsercloud');
		expect(await vaultData('local')).toEqual({});
		expect(await sync.get(null)).toEqual(data);
		await vi.waitFor(() =>
			expect(second.app.savingMethod.value).toBe('browsercloud')
		);
		expect(second.app.state.value).toBe('open');
		expect(await second.list()).toEqual([bookmark()]);
	});

	// None of these has an account which this version reads
	const LATE_VAULT = {
		'wl1:vault:late': { account: 'late', key: 'k', name: 'n' },
		'wl1:item:late': { v: 'late', k: 'k', d: 'd' },
	};
	const LATER_VERSION = {
		...LATE_VAULT,
		'wl1:account:late': { keyId: 2, publicKey: 'p' },
	};
	it.each([
		['a vault without its account', LATE_VAULT, 'browsercloud', 'local'],
		['a vault without its account', LATE_VAULT, 'local', 'browsercloud'],
		['an unknown account', LATER_VERSION, 'browsercloud', 'local'],
		['an unknown account', LATER_VERSION, 'local', 'browsercloud'],
	] as const)('leaves %s where it is: %#', async (_, foreign, from, to) => {
		const page = await openVault(from);
		await page.add();
		const [source, target] =
			from === 'local'
				? (['local', 'sync'] as const)
				: (['sync', 'local'] as const);
		const own = await vaultData(source);
		await browser.storage[source].set(foreign);

		await page.move.changeMethod(to);

		expect(await vaultData(source)).toEqual(foreign);
		expect(await vaultData(target)).toEqual(own);
		expect(await page.list()).toEqual([bookmark()]);
	});

	// They can belong to this device or to another one
	const ORPHANS = {
		'wl1:item:x': 'damaged',
		'wl1:item:y': { v: 'late', k: 'k', d: 'd' },
		'wl1:item:z': { v: 'broken', k: 'k', d: 'd' },
	};
	const BROKEN_VAULT = { 'wl1:vault:broken': 'damaged' };

	it('takes entries without a readable vault along from this device', async () => {
		const page = await openVault();
		const own = await vaultData('local');
		await local.set({ ...ORPHANS, ...BROKEN_VAULT });

		await page.move.changeMethod('browsercloud');

		expect(await vaultData('sync')).toEqual({ ...own, ...ORPHANS });
		expect(await vaultData('local')).toEqual(BROKEN_VAULT);
	});

	it('copies entries without a readable vault from the cloud and leaves them there', async () => {
		const page = await openVault('browsercloud');
		const own = await vaultData('sync');
		await sync.set({ ...ORPHANS, ...BROKEN_VAULT });

		await page.move.changeMethod('local');

		expect(await vaultData('local')).toEqual({ ...own, ...ORPHANS });
		expect(await vaultData('sync')).toEqual({
			...ORPHANS,
			...BROKEN_VAULT,
		});
	});

	it.each([
		['full', 14, 8_000],
		['itemTooLarge', 1, 9_000],
		['a rejected set', 1, 10],
	] as const)(
		'a failed move leaves source and target as they were: %s',
		async (reason, count, size) => {
			const page = await openVault();
			for (let i = 0; i < count; i++)
				// Encrypting makes them a third larger
				await page.add({
					...bookmark(`b${i}`),
					title: 'x'.repeat(size * 0.7),
				} as NewItem);
			await sync.set(OLD);
			const source = await local.get(null);
			const target = await sync.get(null);
			const set = vi.spyOn(sync, 'set');
			if (reason === 'a rejected set')
				set.mockRejectedValue(new Error('BROKEN'));

			await expect(
				page.move.changeMethod('browsercloud')
			).rejects.toMatchObject(
				reason === 'a rejected set'
					? { message: 'BROKEN' }
					: { code: reason }
			);

			if (reason !== 'a rejected set') expect(set).not.toHaveBeenCalled();
			expect(await local.get(null)).toEqual(source);
			expect(await sync.get(null)).toEqual(target);
			expect(page.app.savingMethod.value).toBe('local');
			expect(page.app.state.value).toBe('open');
		}
	);

	it('refuses a move which would fit only into the reserve', async () => {
		const page = await openVault();
		await page.add();
		const own = await vaultData('local');
		const size = Object.entries(own)
			.map(([key, value]) => key.length + JSON.stringify(value).length)
			.reduce((sum, bytes) => sum + bytes, 0);
		// Leaves `free` bytes beside the vault
		const fill = (free: number) => {
			const rest = SYNC_QUOTA - size - free;
			const records = Array.from(
				{ length: 13 },
				(_, i) => `filler${i + 10}`
			);
			const each = Math.floor(rest / records.length);
			return sync.set(
				Object.fromEntries(
					records.map((key) => [
						key,
						'x'.repeat(each - key.length - 2),
					])
				)
			);
		};
		await fill(SYNC_RESERVE - 100);

		await expect(
			page.move.changeMethod('browsercloud')
		).rejects.toMatchObject({ code: 'full' });
		expect(await vaultData('local')).toEqual(own);
		expect(await vaultData('sync')).toEqual({});

		await fill(SYNC_RESERVE);
		await page.move.changeMethod('browsercloud');
		expect(await vaultData('sync')).toEqual(own);
	});

	it('leaves an entry in the source which changes during the move', async () => {
		const page = await openVault('browsercloud');
		await page.add(bookmark('a'));
		await page.add(bookmark('b'));
		const before = await vaultData('sync');
		const newer = { ...(before['wl1:item:a'] as object), d: 'newer' };
		const set = local.set.bind(local);
		vi.spyOn(settable('local'), 'set').mockImplementationOnce(
			async (values) => {
				await set(values);
				// Another device saves it
				await sync.set({ 'wl1:item:a': newer });
			}
		);

		await page.move.changeMethod('local');

		expect(await vaultData('local')).toEqual(before);
		expect(await vaultData('sync')).toEqual({ 'wl1:item:a': newer });
		expect(await page.move.vaultElsewhere()).toEqual({
			method: 'browsercloud',
			copy: true,
		});
		// Nobody can tell which one is newer: nothing is overwritten
		await expect(
			page.move.changeMethod('browsercloud')
		).rejects.toMatchObject({ code: 'conflicts' });
		expect(await vaultData('local')).toEqual(before);
		expect(await vaultData('sync')).toEqual({ 'wl1:item:a': newer });
	});

	it('shows an entry which arrives after the move, and moving back keeps it', async () => {
		const page = await openVault('browsercloud');
		await page.add(bookmark('a'));
		await page.add(bookmark('late'));
		const late = await sync.get('wl1:item:late');
		await sync.remove('wl1:item:late');
		await page.move.changeMethod('local');
		expect(await page.move.vaultElsewhere()).toBeNull();

		await sync.set(late);

		expect(await page.move.vaultElsewhere()).toEqual({
			method: 'browsercloud',
			copy: true,
		});
		await page.move.changeMethod('browsercloud');
		expect(await page.list()).toEqual([bookmark('a'), bookmark('late')]);
		expect(await page.move.vaultElsewhere()).toBeNull();
	});

	it('takes entries of unknown vaults elsewhere for no vault', async () => {
		const page = await openVault('browsercloud');
		await sync.set({ ...ORPHANS, ...BROKEN_VAULT });

		await page.move.changeMethod('local');

		expect(await page.move.vaultElsewhere()).toBeNull();
	});

	it('tells of another account beside it, which the old password opens once this one has a new one', async () => {
		await onOtherDevice(async () => {
			await (await openVault('browsercloud')).add(bookmark('b'));
		});
		const page = await openVault();
		await page.add(bookmark('a'));
		expect(await page.move.accountsBeside()).toBe(false);
		await page.move.changeMethod('browsercloud');
		expect(await page.move.accountsBeside()).toBe(true);

		// The same password: always the one opened last
		await page.app.lock();
		expect(await page.auth.unlock(PASSWORD)).toBe(true);
		expect(await page.list()).toEqual([bookmark('a')]);

		expect(await page.auth.changePassword(PASSWORD, NEW_PASSWORD)).toBe(
			true
		);
		await page.app.lock();
		expect(await page.auth.unlock(PASSWORD)).toBe(true);
		expect(await page.list()).toEqual([bookmark('b')]);
		await page.app.lock();
		expect(await page.auth.unlock(NEW_PASSWORD)).toBe(true);
		expect(await page.list()).toEqual([bookmark('a')]);
	});

	it('deletes a vault only in the area which is not in use', async () => {
		const page = await openVault();
		await sync.set({ ...OTHER, ...OLD });
		const source = await local.get(null);

		await expect(
			page.move.deleteVaultAt('local', false)
		).rejects.toMatchObject({
			code: 'inUse',
		});
		expect(await local.get(null)).toEqual(source);

		await page.move.deleteVaultAt('browsercloud', false);
		expect(await sync.get(null)).toEqual(OLD);
		await page.move.changeMethod('browsercloud');
		expect(page.app.savingMethod.value).toBe('browsercloud');
	});

	it('deletes of a copy of the open account only that', async () => {
		const page = await openVault();
		await page.add();
		const data = await vaultData('local');
		await sync.set({ ...data, ...OTHER, ...OLD });
		expect(await page.move.hasCopyAt('browsercloud')).toBe(true);

		await page.move.deleteVaultAt('browsercloud', true);

		expect(await sync.get(null)).toEqual({ ...OTHER, ...OLD });
	});

	it.each(['vault', 'account'])(
		'deletes a damaged %s record of the open account with its copy',
		async (kind) => {
			const page = await openVault();
			await page.add();
			const data = await vaultData('local');
			const damaged = await keyOf('local', `wl1:${kind}:`);
			await sync.set({ ...data, ...OTHER, [damaged]: 'damaged' });

			await page.move.deleteVaultAt('browsercloud', true);

			expect(await sync.get(null)).toEqual(OTHER);
		}
	);

	it('does not delete everything where a copy has appeared', async () => {
		const page = await openVault();
		await page.add();
		const data = { ...(await vaultData('local')), ...OTHER };
		await sync.set(data);

		await expect(
			page.move.deleteVaultAt('browsercloud', false)
		).rejects.toMatchObject({ code: 'differs' });
		expect(await sync.get(null)).toEqual(data);
	});

	it('deletes nothing else when the copy is gone', async () => {
		const page = await openVault();
		await sync.set(OTHER);

		await page.move.deleteVaultAt('browsercloud', true);

		expect(await sync.get(null)).toEqual(OTHER);
	});

	it('decides what to delete from one read of the target', async () => {
		const page = await openVault();
		await sync.set(await vaultData('local'));
		const get = vi.spyOn(sync, 'get');

		await page.move.deleteVaultAt('browsercloud', true);

		expect(get).toHaveBeenCalledOnce();
	});

	it('moves back beside an entry without a vault which has changed there', async () => {
		const page = await openVault('browsercloud');
		await page.add(bookmark('a'));
		const orphan = { v: 'late', k: 'k', d: 'd' };
		await sync.set({ 'wl1:item:x': orphan });
		await page.move.changeMethod('local');
		await sync.set({ 'wl1:item:x': { ...orphan, d: 'newer' } });

		await page.move.changeMethod('browsercloud');

		expect(page.app.savingMethod.value).toBe('browsercloud');
		expect(await vaultData('local')).toEqual({ 'wl1:item:x': orphan });
		expect((await vaultData('sync'))['wl1:item:x']).toEqual({
			...orphan,
			d: 'newer',
		});
	});

	const ORPHAN = { v: 'late', k: 'k', d: 'd' };
	const NEWER = { ...ORPHAN, d: 'newer' };

	it('keeps both versions of an entry without a vault when it moves to this device', async () => {
		const page = await openVault('browsercloud');
		await sync.set({ 'wl1:item:x': NEWER });
		await local.set({ 'wl1:item:x': ORPHAN });

		await page.move.changeMethod('local');

		expect((await vaultData('sync'))['wl1:item:x']).toEqual(NEWER);
		expect((await vaultData('local'))['wl1:item:x']).toEqual(ORPHAN);
	});

	it.each(['local', 'browsercloud'] as const)(
		'keeps an entry without a vault when a move from %s fails',
		async (from) => {
			const page = await openVault(from);
			const [source, target] =
				from === 'local'
					? (['local', 'sync'] as const)
					: (['sync', 'local'] as const);
			// x differs at the target, y is there already, z is only here
			const here = {
				'wl1:item:x': ORPHAN,
				'wl1:item:y': ORPHAN,
				'wl1:item:z': ORPHAN,
			};
			const there = { 'wl1:item:x': NEWER, 'wl1:item:y': ORPHAN };
			await browser.storage[source].set(here);
			await browser.storage[target].set(there);
			failSwitch();

			await expect(
				page.move.changeMethod(
					from === 'local' ? 'browsercloud' : 'local'
				)
			).rejects.toThrow('BROKEN');

			expect(await vaultData(source)).toMatchObject(here);
			expect(await vaultData(target)).toEqual(there);
		}
	);

	it('does not delete the area which a waiting move switches to', async () => {
		const first = await openVault();
		const second = await openPage();
		const data = await vaultData('local');

		const [, deleted] = await Promise.allSettled([
			first.move.changeMethod('browsercloud'),
			second.move.deleteVaultAt('browsercloud', false),
		]);

		expect(deleted.status).toBe('rejected');
		expect(await vaultData('sync')).toEqual(data);
	});

	it('removes the copy again when the method cannot be stored', async () => {
		const page = await openVault();
		const source = await local.get(null);
		failSwitch();

		await expect(page.move.changeMethod('browsercloud')).rejects.toThrow(
			'BROKEN'
		);

		expect(await local.get(null)).toEqual(source);
		expect(await sync.get(null)).toEqual({});
	});

	it('gives the target back what it held when the switch fails', async () => {
		const page = await openVault();
		await page.add();
		// Synced ahead of their account
		const target = {
			'wl1:item:b1': (await vaultData('local'))['wl1:item:b1'],
			'wl1:item:other': { v: 'late', k: 'k', d: 'd' },
		};
		await sync.set(target);
		failSwitch();

		await expect(page.move.changeMethod('browsercloud')).rejects.toThrow(
			'BROKEN'
		);

		expect(await sync.get(null)).toEqual(target);
	});

	it('does not switch when the copy does not read back as written', async () => {
		const page = await openVault();
		const source = await local.get(null);
		const key = await keyOf('local', 'wl1:vault:');
		const set = sync.set.bind(sync);
		vi.spyOn(settable('sync'), 'set').mockImplementationOnce((values) =>
			set({ ...values, [key]: 'garbled' })
		);

		await expect(
			page.move.changeMethod('browsercloud')
		).rejects.toMatchObject({ code: 'differs' });

		expect(await savedMethod()).toBe('local');
		expect(await local.get(null)).toEqual(source);
		// What is no longer as written may be someone else's: it stays
		expect(await sync.get(null)).toEqual({ [key]: 'garbled' });
	});

	it('accepts a copy whose fields come back in another order', async () => {
		const page = await openVault();
		const set = sync.set.bind(sync);
		vi.spyOn(settable('sync'), 'set').mockImplementationOnce((values) =>
			set(reverse(values) as Record<string, unknown>)
		);

		await page.move.changeMethod('browsercloud');

		expect(await savedMethod()).toBe('browsercloud');
	});

	it('counts a move as done when the old copy cannot be removed', async () => {
		const page = await openVault();
		expect(await page.move.vaultElsewhere()).toBeNull();
		vi.spyOn(local, 'remove').mockRejectedValue(new Error('gone'));
		quiet();

		await page.move.changeMethod('browsercloud');

		expect(page.app.savingMethod.value).toBe('browsercloud');
		expect(await page.move.vaultElsewhere()).toEqual({
			method: 'local',
			copy: true,
		});
	});

	// An account B of another device, as it is stored
	async function otherAccount() {
		await onOtherDevice(async () => {
			await (
				await openVault('browsercloud', 'another')
			).add(bookmark('b'));
		});
		const data = await vaultData('sync');
		await sync.clear();
		return data;
	}

	it.each([
		['local', 'browsercloud', 'local', 'sync'],
		['browsercloud', 'local', 'sync', 'local'],
	] as const)(
		'moves from %s beside another account in %s',
		async (from, to, source, target) => {
			const foreign = await otherAccount();
			const page = await openVault(from);
			await page.add(bookmark('a'));
			const own = await vaultData(source);
			await browser.storage[target].set(foreign);

			await page.move.changeMethod(to);

			expect(await vaultData(source)).toEqual({});
			expect(await vaultData(target)).toEqual({ ...foreign, ...own });
			expect(await page.list()).toEqual([bookmark('a')]);
			await page.app.lock();
			expect(await page.auth.unlock('another')).toBe(true);
			expect(await page.list()).toEqual([bookmark('b')]);
			await page.app.lock();
			expect(await page.auth.unlock(PASSWORD)).toBe(true);
			expect(await page.list()).toEqual([bookmark('a')]);
		}
	);

	it('leaves another account as it was when a move beside it fails', async () => {
		const foreign = await otherAccount();
		const page = await openVault();
		await page.add();
		const source = await local.get(null);
		await sync.set(foreign);
		failSwitch();

		await expect(page.move.changeMethod('browsercloud')).rejects.toThrow(
			'BROKEN'
		);

		expect(await local.get(null)).toEqual(source);
		expect(await sync.get(null)).toEqual(foreign);
	});

	it('moves once the differing copy is deleted, beside another account', async () => {
		const foreign = await otherAccount();
		const page = await openVault();
		await page.add();
		const data = await vaultData('local');
		const key = await keyOf('local', 'wl1:item:');
		await sync.set({
			...data,
			...foreign,
			[key]: { ...(data[key] as object), d: 'newer' },
		});
		await expect(
			page.move.changeMethod('browsercloud')
		).rejects.toMatchObject({ code: 'conflicts' });

		await page.move.deleteVaultAt('browsercloud', true);
		expect(await sync.get(null)).toEqual(foreign);
		await page.move.changeMethod('browsercloud');

		expect(await sync.get(null)).toEqual({ ...data, ...foreign });
	});

	it.each(['wl1:account:', 'wl1:vault:'])(
		'deletes a copy which lacks its %s record',
		async (prefix) => {
			const page = await openVault();
			await page.add();
			const data = await vaultData('local');
			const gone = await keyOf('local', prefix);
			await sync.set({ ...data, ...OTHER });
			await sync.remove(gone);

			expect(await page.move.hasCopyAt('browsercloud')).toBe(true);
			await page.move.deleteVaultAt('browsercloud', true);

			expect(await sync.get(null)).toEqual(OTHER);
		}
	);

	it.each([
		['is damaged', () => 'damaged'],
		['names an unknown vault', (r: object) => ({ ...r, v: 'nowhere' })],
	])(
		'moves after deleting the copy whose own entry %s',
		async (_, broken) => {
			const page = await openVault();
			await page.add();
			const data = await vaultData('local');
			const key = await keyOf('local', 'wl1:item:');
			await sync.set({
				...data,
				...OTHER,
				[key]: broken(data[key] as object),
			});
			await expect(
				page.move.changeMethod('browsercloud')
			).rejects.toMatchObject({ code: 'occupied' });

			await page.move.deleteVaultAt('browsercloud', true);
			expect(await sync.get(null)).toEqual(OTHER);
			await page.move.changeMethod('browsercloud');

			expect(await page.list()).toEqual([bookmark()]);
		}
	);

	it.each([
		['wl1:item:', { v: 'other' }],
		['wl1:vault:', { account: 'other' }],
	])(
		'leaves a record under an own %s key which names another account',
		async (prefix, foreign) => {
			const page = await openVault();
			await page.add();
			const data = await vaultData('local');
			const key = await keyOf('local', prefix);
			const theirs = { ...(data[key] as object), ...foreign };
			await sync.set({ ...data, ...OTHER, [key]: theirs });

			await page.move.deleteVaultAt('browsercloud', true);

			expect((await vaultData('sync'))[key]).toEqual(theirs);
			await expect(
				page.move.changeMethod('browsercloud')
			).rejects.toMatchObject({ code: 'occupied' });
		}
	);

	it('writes no entry of a vault which the target knows as another account’s', async () => {
		const page = await openVault();
		const orphan = { v: 'other', k: 'k', d: 'd' };
		await local.set({ 'wl1:item:gone': orphan });
		const { 'wl1:account:other': account, 'wl1:vault:other': theirs } =
			OTHER;
		await sync.set({
			'wl1:account:other': account,
			'wl1:vault:other': theirs,
		});

		await page.move.changeMethod('browsercloud');

		expect(await sync.get('wl1:item:gone')).toEqual({});
		expect(await local.get('wl1:item:gone')).toEqual({
			'wl1:item:gone': orphan,
		});
	});

	it.each([
		['password', 'wl1:account:', { password: 'newer' }, 'occupied'],
		// Its entries open with another key there
		['key', 'wl1:vault:', { key: 'newer' }, 'occupied'],
		['vault', 'wl1:vault:', { name: 'newer' }, 'conflicts'],
		['entry', 'wl1:item:', { d: 'newer' }, 'conflicts'],
	])(
		'does not overwrite a newer %s of the same account',
		async (_, prefix, newer, code) => {
			const page = await openVault();
			await page.add();
			const data = await vaultData('local');
			const key = await keyOf('local', prefix);
			await sync.set({
				...data,
				[key]: { ...(data[key] as object), ...newer },
			});
			const target = await sync.get(null);
			const set = vi.spyOn(sync, 'set');

			await expect(
				page.move.changeMethod('browsercloud')
			).rejects.toMatchObject({ code });

			expect(set).not.toHaveBeenCalled();
			expect(await vaultData('local')).toEqual(data);
			expect(await sync.get(null)).toEqual(target);
			expect(page.app.savingMethod.value).toBe('local');
		}
	);

	it('takes an identical copy for its own, whatever the order of fields', async () => {
		const page = await openVault();
		await page.add();
		const data = await vaultData('local');
		await sync.set(reverse(data) as Record<string, unknown>);

		await page.move.changeMethod('browsercloud');

		expect(await vaultData('sync')).toEqual(data);
		expect(await vaultData('local')).toEqual({});
	});

	it('finishes an interrupted move without dropping entries of the copy', async () => {
		const page = await openVault();
		await page.add(bookmark('a'));
		await page.add(bookmark('c'));
		const remove = vi
			.spyOn(local, 'remove')
			.mockRejectedValueOnce(new Error('GONE'));
		quiet();
		await page.move.changeMethod('browsercloud');
		remove.mockRestore();
		expect(await page.move.vaultElsewhere()).toEqual({
			method: 'local',
			copy: true,
		});
		// Saved in the new place, then moved back onto the stale copy
		await page.add(bookmark('b'));
		// Only the copy still has it
		await sync.remove('wl1:item:c');
		await page.move.changeMethod('local');

		expect(await page.list()).toEqual([
			bookmark('a'),
			bookmark('b'),
			bookmark('c'),
		]);
		expect(await sync.get(null)).toEqual({});
	});

	it('leaves another account in the cloud when it moves away', async () => {
		await onOtherDevice(async () => {
			await (
				await openVault('browsercloud', 'another')
			).add(bookmark('b'));
		});
		const foreign = await vaultData('sync');
		await sync.clear();
		const page = await openVault('browsercloud');
		await page.add(bookmark('a'));
		await sync.set(foreign);

		await page.move.changeMethod('local');

		expect(await vaultData('sync')).toEqual(foreign);
		expect(await page.list()).toEqual([bookmark('a')]);
	});

	it('does not write a password change into the emptied source', async () => {
		const first = await openVault();
		const second = await openPage();

		const [, changed] = await Promise.all([
			first.move.changeMethod('browsercloud'),
			second.auth.changePassword(PASSWORD, 'another password'),
		]);

		expect(changed).toBe(true);
		expect(await vaultData('local')).toEqual({});
		await first.app.lock();
		expect(await first.auth.unlock('another password')).toBe(true);
	});

	it('does not write a new recovery key into the emptied source', async () => {
		const first = await openVault();
		const second = await openPage();

		await Promise.all([
			first.move.changeMethod('browsercloud'),
			second.auth.createRecoveryKey(),
		]);

		expect(await vaultData('local')).toEqual({});
		const key = await keyOf('sync', 'wl1:account:');
		expect((await vaultData('sync'))[key]).toHaveProperty('pending');
	});

	it('does not store the method when neither side has a vault', async () => {
		const page = await openVault();
		await local.clear();
		await local.set({ savingMethod: 'local' });

		await page.move.changeMethod('browsercloud');

		expect(await savedMethod()).toBe('local');
		expect(page.app.savingMethod.value).toBe('local');
	});
});

describe('two versions of the open vault', () => {
	beforeEach(() => fakeBrowser.reset());
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	// Entries here, and at the target another version of them, as a move leaves
	// them behind which was not finished
	async function copies(change: object, items = [bookmark('b1')]) {
		const page = await openVault();
		for (const item of items) await page.add(item);
		const mine = await vaultData('local');
		for (const { id } of items) {
			const item = page.store.items.value.find((i) => i.id === id)!;
			await page.store.save({ ...item, ...change } as ReadableItem);
		}
		const theirs = await vaultData('local');
		await local.set(mine);
		await sync.set({ ...theirs, ...OTHER });
		await expect(
			page.move.changeMethod('browsercloud')
		).rejects.toMatchObject({ code: 'conflicts' });
		const { useConflicts } = await import('./useConflicts');
		const source = page.move.copyConflicts('browsercloud');
		const view = useConflicts(source);
		await view.refresh();
		const move = () => page.move.changeMethod('browsercloud', source);
		return { page, mine, theirs, view, move };
	}

	it('are the choice of the user, and nothing changes before', async () => {
		const { page, mine, theirs, view, move } = await copies({
			title: 'There',
			note: 'There',
			tags: ['there'],
		});
		const [merge] = view.merges.value!;
		// No common version is known, so the tags are a question too
		expect(merge).toMatchObject({ conflicts: ['title', 'note', 'tags'] });
		await expect(
			view.settle(merge, { title: 'mine', note: 'theirs', tags: 'mine' })
		).resolves.toBe(true);
		await view.refresh();
		expect(view.merges.value).toEqual([]);
		expect(await vaultData('local')).toEqual(mine);
		expect(await vaultData('sync')).toEqual({ ...theirs, ...OTHER });

		await move();
		expect(await page.list()).toEqual([
			{ ...bookmark('b1'), note: 'There' },
		]);
		expect(await vaultData('local')).toEqual({});
		expect(await sync.get(Object.keys(OTHER))).toEqual(OTHER);
	});

	it.each(['mine', 'theirs'] as const)(
		'end with the record of one side as it is: %s',
		async (side) => {
			const { mine, theirs, view, move } = await copies({
				title: 'There',
			});
			await view.settle(view.merges.value![0], { title: side });
			await move();
			expect(await vaultData('sync')).toEqual({
				...(side === 'mine' ? mine : theirs),
				...OTHER,
			});
		}
	);

	it('stay both as two entries', async () => {
		const id = randomId();
		const { page, view, move } = await copies({ title: 'There' }, [
			bookmark(id),
		]);
		await view.keepBoth(view.merges.value![0]);
		await move();
		expect(await page.list()).toEqual(
			[
				{ ...bookmark(id), title: 'There' },
				{ ...bookmark(id), id: copyId(id, 1) },
			].sort((a, b) => (a.id < b.id ? -1 : 1))
		);
	});

	it('are no question if they say the same', async () => {
		const { page, view, move } = await copies({});
		expect(view.merges.value).toEqual([]);
		await move();
		expect(await page.list()).toEqual([bookmark('b1')]);
	});

	it('are asked for again if one of them has changed since', async () => {
		const items = [bookmark('b1'), bookmark('b2')];
		const { page, view, move } = await copies({ title: 'There' }, items);
		for (const merge of view.merges.value!)
			await view.settle(merge, { title: 'theirs' });
		const item = page.store.items.value.find((i) => i.id === 'b1')!;
		await page.store.save({ ...item, title: 'Newer' } as ReadableItem);
		const before = await vaultData('sync');
		await expect(move()).rejects.toMatchObject({ code: 'conflicts' });
		expect(await vaultData('sync')).toEqual(before);
		await view.refresh();
		// The other one stays settled
		expect(view.merges.value).toMatchObject([
			{ mine: { content: { title: 'Newer' } } },
		]);
	});

	it('are asked for again if the target has changed since', async () => {
		const { mine, view, move } = await copies({ title: 'There' });
		await view.settle(view.merges.value![0], { title: 'mine' });
		const key = 'wl1:item:b1';
		const newer = { ...(await vaultData('sync')) };
		newer[key] = { ...(newer[key] as object), t: 5 };
		await sync.set({ [key]: newer[key] });
		await expect(move()).rejects.toMatchObject({ code: 'conflicts' });
		expect(await vaultData('sync')).toEqual(newer);
		expect(await vaultData('local')).toEqual(mine);
	});

	it.each(['local', 'sync'] as const)(
		'are asked for again if the id of the copy is taken since: %s',
		async (area) => {
			const id = randomId();
			const { view, move } = await copies({ title: 'There' }, [
				bookmark(id),
			]);
			await view.keepBoth(view.merges.value![0]);
			const [key, copy] = [`wl1:item:${id}`, `wl1:item:${copyId(id, 1)}`];
			await browser.storage[area].set({
				[copy]: (await vaultData(area))[key],
			});
			const before = [await vaultData('local'), await vaultData('sync')];
			await expect(move()).rejects.toMatchObject({ code: 'conflicts' });
			expect([await vaultData('local'), await vaultData('sync')]).toEqual(
				before
			);
		}
	);

	it('are both back if the move fails', async () => {
		const { page, mine, theirs, view, move } = await copies(
			{ title: 'There' },
			[bookmark('b1'), bookmark('b2')]
		);
		// One writes a new record at the target, the other one over an old one
		await view.keepBoth(view.merges.value![0]);
		await view.settle(view.merges.value![1], { title: 'mine' });
		await page.add(bookmark('new'));
		const source = await vaultData('local');
		failSwitch();
		await expect(move()).rejects.toThrow('BROKEN');
		expect(await vaultData('local')).toEqual(source);
		expect(await vaultData('sync')).toEqual({ ...theirs, ...OTHER });
		expect(Object.keys(mine)).toHaveLength(4);
		// What was chosen still counts
		vi.restoreAllMocks();
		await move();
		expect(await page.list()).toHaveLength(4);
	});

	it('with one in the trash are a question too', async () => {
		const page = await openVault();
		await page.add(bookmark('b1'));
		const live = await vaultData('local');
		await page.store.moveToTrash('b1');
		await sync.set(live);
		const { useConflicts, fieldsOf } = await import('./useConflicts');
		const source = page.move.copyConflicts('browsercloud');
		const view = useConflicts(source);
		await view.refresh();
		const [merge] = view.merges.value!;
		expect(fieldsOf(merge)).toEqual([
			{
				name: 'trash',
				mine: expect.any(Number) as unknown,
				theirs: undefined,
			},
		]);
		await view.settle(merge, { trash: 'mine' });
		const [trashed] = Object.entries(await vaultData('local')).filter(
			([key]) => key.startsWith('wl1:item:')
		);
		await page.move.changeMethod('browsercloud', source);
		expect((await vaultData('sync'))[trashed[0]]).toEqual(trashed[1]);
	});
});
