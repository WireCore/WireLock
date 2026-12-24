import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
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

const { local, sync } = browser.storage;
const savedMethod = async () => (await local.get('savingMethod')).savingMethod;

async function failSwitch() {
	const { savingMethodItem } = await import('../utils/vault');
	vi.spyOn(savingMethodItem, 'setValue').mockRejectedValue(
		new Error('BROKEN')
	);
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

	it('deletes nothing when the target is no longer what was asked about', async () => {
		const page = await openVault();
		await sync.set(OTHER);

		await expect(
			page.move.deleteVaultAt('browsercloud', true)
		).rejects.toMatchObject({ code: 'differs' });
		expect(await sync.get(null)).toEqual(OTHER);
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
		await failSwitch();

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
		await failSwitch();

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
		expect(await page.move.vaultElsewhere()).toBe('local');
	});

	it('does not overwrite a different vault in the target', async () => {
		const page = await openVault();
		await sync.set(OTHER);
		const source = await local.get(null);

		await expect(
			page.move.changeMethod('browsercloud')
		).rejects.toMatchObject({ code: 'occupied' });

		expect(await local.get(null)).toEqual(source);
		expect(await sync.get(null)).toEqual(OTHER);
		expect(page.app.savingMethod.value).toBe('local');
	});

	it.each([
		['password', 'wl1:account:', { password: 'newer' }],
		['vault', 'wl1:vault:', { name: 'newer' }],
		['entry', 'wl1:item:', { d: 'newer' }],
	])(
		'does not overwrite a newer %s of the same account',
		async (_, prefix, newer) => {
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
			).rejects.toMatchObject({ code: 'occupied' });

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
		expect(await page.move.vaultElsewhere()).toBe('local');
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
