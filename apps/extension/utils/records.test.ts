import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	SYNC_ITEM_QUOTA,
	SYNC_QUOTA,
	SYNC_RESERVE,
	StorageError,
	readRecords,
	writeRecords,
} from './records';

const sync = () => browser.storage.sync;
const all = () => sync().get(null);
// `count` records of 8,000 bytes each
const filler = (count: number, prefix = 'item:') =>
	Object.fromEntries(
		Array.from({ length: count }, (_, i) => {
			const key = `${prefix}${String(i).padStart(3, '0')}`;
			return [key, 'x'.repeat(8000 - key.length - 2)];
		})
	);

beforeEach(() => fakeBrowser.reset());
afterEach(() => {
	Object.assign(sync(), { getBytesInUse: undefined });
	vi.restoreAllMocks();
});

describe('writeRecords', () => {
	it('counts bytes, not characters', async () => {
		// 4,000 characters, 8,000 bytes
		await writeRecords('browsercloud', { a: 'ü'.repeat(4000) });
		await expect(
			writeRecords('browsercloud', { a: 'ü'.repeat(4096) })
		).rejects.toMatchObject({ code: 'itemTooLarge' });
	});

	it('refuses an entry over 8,192 bytes before writing', async () => {
		const set = vi.spyOn(sync(), 'set');
		// The key and the quotes count too
		const largest = 'x'.repeat(SYNC_ITEM_QUOTA - 'key'.length - 2);
		await expect(
			writeRecords('browsercloud', { key: `${largest}x` })
		).rejects.toBeInstanceOf(StorageError);
		expect(set).not.toHaveBeenCalled();
		await writeRecords('browsercloud', { key: largest });
		// Only the browser cloud is that small
		await writeRecords('local', { key: 'x'.repeat(200_000) });
	});

	it.each(['counted', 'told by the browser'])(
		'refuses when old data and new data reach into the reserve, %s',
		async (how) => {
			await sync().set(filler(12));
			if (how !== 'counted')
				Object.assign(sync(), { getBytesInUse: async () => 96_000 });
			const before = await all();
			const free =
				SYNC_QUOTA - SYNC_RESERVE - 96_000 - 'wl1:item:a'.length - 2;

			await expect(
				writeRecords('browsercloud', {
					'wl1:item:a': 'x'.repeat(free + 1),
				})
			).rejects.toMatchObject({ code: 'full' });
			expect(await all()).toEqual(before);
			await writeRecords('browsercloud', {
				'wl1:item:a': 'x'.repeat(free),
			});
		}
	);

	it('an update may use the space of the record it replaces', async () => {
		const data = filler(12, 'wl1:item:');
		await sync().set(data);

		await writeRecords('browsercloud', data);
		await expect(
			writeRecords('browsercloud', filler(1, 'wl1:item:other'))
		).rejects.toMatchObject({ code: 'full' });
	});

	it('allows a write in a full cloud which does not grow the data', async () => {
		// Into the reserve
		const rest = 'x'.repeat(5_494);
		await sync().set({ ...filler(12), rest });
		const used = Object.entries(await all()).reduce(
			(sum, [key, value]) =>
				sum + key.length + JSON.stringify(value).length,
			0
		);
		expect(used).toBeGreaterThan(SYNC_QUOTA - SYNC_RESERVE);

		await expect(
			writeRecords('browsercloud', { rest: `${rest}x` })
		).rejects.toMatchObject({ code: 'full' });
		await writeRecords('browsercloud', { rest: rest.replace('x', 'y') });
		await writeRecords('browsercloud', { rest: rest.slice(1) });
		expect((await all()).rest).toBe(rest.slice(1));

		// Too large for one entry, even if it was larger before
		await sync().set({ rest: 'x'.repeat(SYNC_ITEM_QUOTA + 1) });
		await expect(
			writeRecords('browsercloud', { rest: 'x'.repeat(SYNC_ITEM_QUOTA) })
		).rejects.toMatchObject({ code: 'itemTooLarge' });
	});

	it('leaves the reserve only to an account which is there', async () => {
		const account = 'wl1:account:a';
		// 101,008 bytes with the account
		await sync().set({
			...filler(12),
			rest: 'x'.repeat(4_987),
			[account]: 1,
		});
		const record = 'x'.repeat(1_000);
		for (const set of [
			{ 'wl1:item:a': record },
			{ 'wl1:account:new': record },
			{ [account]: record, 'wl1:vault:a': 1 },
		])
			await expect(
				writeRecords('browsercloud', set)
			).rejects.toMatchObject({ code: 'full' });

		await writeRecords('browsercloud', { [account]: record });
		expect((await all())[account]).toBe(record);
		// Not beyond the limit of the browser
		await expect(
			writeRecords('browsercloud', { [account]: 'x'.repeat(2_000) })
		).rejects.toMatchObject({ code: 'full' });
	});

	it('writes nothing when one record is too large', async () => {
		await expect(
			writeRecords(
				'browsercloud',
				{ a: 'small', b: 'x'.repeat(SYNC_ITEM_QUOTA) },
				['c']
			)
		).rejects.toMatchObject({ code: 'itemTooLarge' });
		expect(await all()).toEqual({});
	});

	it.each([
		['QUOTA_BYTES_PER_ITEM quota exceeded', 'itemTooLarge'],
		['Resource::kQuotaBytesPerItem quota exceeded', 'itemTooLarge'],
		['QUOTA_BYTES quota exceeded', 'full'],
		['MAX_ITEMS quota exceeded', 'full'],
		['storage.sync API call exceeded its quota limitations.', 'full'],
	])('translates the refusal of the browser: %s', async (message, code) => {
		vi.spyOn(sync(), 'set').mockRejectedValue(new Error(message));
		await expect(
			writeRecords('browsercloud', { a: 1 })
		).rejects.toMatchObject({ code });
	});

	it.each([
		'Resource::kQuotaBytes quota exceeded',
		'QuotaExceededError: storage.local API call exceeded its quota limitations.',
	])('tells when this device has no room: %s', async (message) => {
		vi.spyOn(browser.storage.local, 'set').mockRejectedValue(
			new Error(message)
		);
		await expect(writeRecords('local', { a: 1 })).rejects.toMatchObject({
			code: 'deviceFull',
		});
	});

	it.each([
		'This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.',
		'disk error',
	])('passes on any other failure: %s', async (message) => {
		const error = new Error(message);
		vi.spyOn(sync(), 'set').mockRejectedValue(error);
		await expect(writeRecords('browsercloud', { a: 1 })).rejects.toBe(
			error
		);
	});

	it('removes only after writing', async () => {
		await sync().set({ old: 1 });
		vi.spyOn(sync(), 'set').mockRejectedValueOnce(new Error('broken'));
		await expect(
			writeRecords('browsercloud', { a: 1 }, ['old'])
		).rejects.toThrow('broken');
		expect(await all()).toEqual({ old: 1 });
		await writeRecords('browsercloud', { a: 1 }, ['old']);
		expect(await all()).toEqual({ a: 1 });
	});
});

describe('readRecords', () => {
	it('takes the ids from the keys', async () => {
		const account = { keyId: 1, publicKey: 'p' };
		const vault = { account: 'A', key: 'k', name: 'n' };
		const item = { v: 'V', k: 'k', d: 'd' };
		await sync().set({
			'wl1:account:A': account,
			'wl1:vault:V': vault,
			'wl1:item:I': item,
		});
		const records = await readRecords(sync());
		expect([...records.accounts]).toEqual([['A', account]]);
		expect([...records.vaults]).toEqual([['V', vault]]);
		expect([...records.items]).toEqual([['I', item]]);
	});

	it('keeps malformed records out', async () => {
		await sync().set({
			'wl1:account:a': 'x',
			'wl1:account:b': { keyId: 0, publicKey: 'p' },
			'wl1:vault:a': 5,
			'wl1:vault:b': { account: 5 },
			'wl1:item:a': 'sealed',
		});
		const { accounts, vaults, items } = await readRecords(sync());
		expect(accounts.size + vaults.size).toBe(0);
		// It belongs to no vault, but it is there
		expect([...items]).toEqual([['a', { v: '', k: '', d: '' }]]);
	});

	it('takes an account whose key was replaced by a recovery', async () => {
		const account = { keyId: 2, publicKey: 'p' };
		await sync().set({ 'wl1:account:A': account });
		const { accounts } = await readRecords(sync());
		expect([...accounts]).toEqual([['A', account]]);
	});

	it('ignores data of earlier versions', async () => {
		await sync().set({
			'auth:vaultKey:password': 'x',
			'items:index': ['a'],
			'item:a': 'x',
			savingMethod: 'browsercloud',
		});
		const { accounts, vaults, items } = await readRecords(sync());
		expect(accounts.size + vaults.size + items.size).toBe(0);
	});
});
