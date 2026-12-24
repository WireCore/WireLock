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

	it('takes damaged entries and entries without their vault along', async () => {
		const page = await openVault();
		const damaged = {
			'wl1:item:x': 'damaged',
			'wl1:item:y': { v: 'late', k: 'k', d: 'd' },
		};
		await local.set(damaged);

		await page.move.changeMethod('browsercloud');

		expect(await vaultData('sync')).toMatchObject(damaged);
		expect(await vaultData('local')).toEqual({});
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

		await expect(page.move.deleteVaultAt('local')).rejects.toMatchObject({
			code: 'inUse',
		});
		expect(await local.get(null)).toEqual(source);

		await page.move.deleteVaultAt('browsercloud');
		expect(await sync.get(null)).toEqual(OLD);
		await page.move.changeMethod('browsercloud');
		expect(page.app.savingMethod.value).toBe('browsercloud');
	});

	it('does not delete the area which a waiting move switches to', async () => {
		const first = await openVault();
		const second = await openPage();
		const data = await vaultData('local');

		const [, deleted] = await Promise.allSettled([
			first.move.changeMethod('browsercloud'),
			second.move.deleteVaultAt('browsercloud'),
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
			'wl1:item:b1': { v: 'late', k: 'k', d: 'd' },
			'wl1:item:other': { v: 'late', k: 'k', d: 'd' },
		};
		await sync.set(target);
		await failSwitch();

		await expect(page.move.changeMethod('browsercloud')).rejects.toThrow(
			'BROKEN'
		);

		expect(await sync.get(null)).toEqual(target);
	});

	it('leaves no record missing when writing the previous data back fails', async () => {
		const page = await openVault();
		await page.add();
		const target = { 'wl1:item:b1': { v: 'late', k: 'k', d: 'd' } };
		await sync.set(target);
		await failSwitch();
		quiet();
		const set = sync.set.bind(sync);
		// The copy is written, writing back after it fails
		vi.spyOn(settable('sync'), 'set')
			.mockImplementationOnce(set)
			.mockRejectedValue(new Error('GONE'));

		await expect(page.move.changeMethod('browsercloud')).rejects.toThrow(
			'BROKEN'
		);

		expect(await vaultData('sync')).toHaveProperty(['wl1:item:b1']);
		expect(await page.list()).toEqual([bookmark()]);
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
		const reverse = (value: unknown): unknown =>
			typeof value === 'object' && value !== null
				? Object.fromEntries(
						Object.entries(value)
							.reverse()
							.map(([key, part]) => [key, reverse(part)])
					)
				: value;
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
		const changed = { ...bookmark('a'), title: 'Changed' } as NewItem;
		await page.add(changed);
		await page.add(bookmark('b'));
		// Only the copy still has it
		await sync.remove('wl1:item:c');
		await page.move.changeMethod('local');

		expect(await page.list()).toEqual([
			changed,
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
		const foreign = {
			...(await vaultData('sync')),
			// Perhaps of the other device, still arriving
			'wl1:item:late': { v: 'late', k: 'k', d: 'd' },
		};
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
