import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createAccount,
	createSharedVault,
	createVault,
	openItem,
	openVaultKey,
	sealItem,
	wrapVaultKey,
	type ItemContent,
} from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import { forget, openContent, openItems, openVaults } from './open';
import { parseRecords, type Records } from './records';
import { openSharedKeys } from './sharedKeys';

// All of it still works, and tells how often it was called
vi.mock('@wirelock/core', { spy: true });
vi.mock('./sharedKeys', { spy: true });

let opened: Opened;
let vaultId: string;
let vaultKey: CryptoKey;
let records: Records;

const bookmark = (title: string, more: object = {}): ItemContent => ({
	...{ type: 'bookmark', title, url: 'https://example.com', tags: ['t'] },
	...{ parentId: null, createdAt: 1, ...more },
});
async function put(id: string, content: ItemContent) {
	const record = await sealItem(vaultId, vaultKey, id, content);
	records.items.set(id, record);
	return record;
}

// As a page does with each load and each write
async function open(now = records, as = opened) {
	vi.mocked(openItem).mockClear();
	const lists = await openItems(now, await openVaults(now, as), as);
	return { ...lists, calls: vi.mocked(openItem).mock.calls.length };
}
const titles = ({ items }: Awaited<ReturnType<typeof open>>) =>
	items.map((i) => (i.type === 'bookmark' ? i.title : i.type));

beforeEach(async () => {
	vi.mocked(openSharedKeys).mockReset();
	const { id: accountId, userKey } = await createAccount('password');
	opened = { accountId, userKey };
	const vault = await createVault(accountId, userKey, 'Private');
	vaultId = vault.id;
	vaultKey = vault.key;
	records = parseRecords({});
	records.vaults.set(vaultId, vault.record);
	forget(accountId);
	await put('a', bookmark('A'));
	await put('b', bookmark('B'));
});

describe('what a page has opened', () => {
	it('is not opened again', async () => {
		const first = await open();
		const second = await open();

		expect(first.calls).toBe(2);
		expect(second.calls).toBe(0);
		expect(titles(second)).toEqual(['A', 'B']);
		expect(second.items).toEqual(first.items);
	});

	it('is opened again only where it has changed', async () => {
		await open();
		await put('a', bookmark('A2'));

		const next = await open();

		expect(next.calls).toBe(1);
		expect(titles(next)).toEqual(['A2', 'B']);
	});

	it.each(['k', 'v', 'd'] as const)(
		'does not hide another `%s` alone',
		async (field) => {
			await open();
			const { a, b } = Object.fromEntries(records.items);
			const other = await createVault(
				opened.accountId,
				opened.userKey,
				'Other'
			);
			records.vaults.set(other.id, other.record);
			const value = field === 'v' ? other.id : Reflect.get(b, field);
			records.items.set('a', { ...a, [field]: value });

			const next = await open();

			expect(next.calls).toBe(1);
			expect(titles(next)).toEqual(['unreadable', 'B']);
			// Nor is it remembered that it did not open
			records.items.set('a', a);
			expect(titles(await open())).toEqual(['A', 'B']);
		}
	);

	it('is opened again with another version of the key in its record', async () => {
		await open();
		records.items.set('a', { ...records.items.get('a')!, kv: 2 });
		expect((await open()).calls).toBe(1);
	});

	it('is opened again once its vault key is sealed anew', async () => {
		await open();
		const { userKey } = opened;
		const vault = records.vaults.get(vaultId)!;
		const from = userKey.publicKey;
		const grant = { from, key: vault.key, version: 1 };
		const { raw } = await openVaultKey(vaultId, grant, userKey);
		const key = await wrapVaultKey(vaultId, 1, raw, userKey, from);
		records.vaults.set(vaultId, { ...vault, key });

		const next = await open();

		expect(next.calls).toBe(2);
		expect(titles(next)).toEqual(['A', 'B']);
	});

	it('knows the key of a shared vault by its version and its wrap', async () => {
		const { id, key } = await createSharedVault('Team');
		const account = opened.accountId;
		const share = (wrap: string, version: number) => {
			records.vaults.set(id, {
				...{ account, key: wrap, name: '', org: 'org', version },
			});
			vi.mocked(openSharedKeys).mockResolvedValue(
				new Map([[id, { name: 'Team', key, version }]])
			);
		};
		records.items.clear();
		const record = await sealItem(id, key, 'a', bookmark('A'), 1);
		records.items.set('a', { ...record, kv: 1 });
		share('one', 1);
		await open();
		expect((await open()).calls).toBe(0);

		share('two', 1);
		expect((await open()).calls).toBe(1);
		share('two', 2);
		expect(titles(await open())).toEqual(['unreadable']);
	});

	it('counts for no key which `openVaults` has not opened', async () => {
		await open();
		const { key } = await createSharedVault('Of the server');
		const vaults = new Map([[vaultId, { name: '', key }]]);

		const { items } = await openItems(records, vaults, opened);

		expect(items.map(({ type }) => type)).toEqual([
			'unreadable',
			'unreadable',
		]);
	});

	it('is left alone by keys from elsewhere, also if none opens', async () => {
		await open();
		const other = await createSharedVault('Before a recovery');
		const sealed = await sealItem(other.id, other.key, 'c', bookmark('C'));
		records.items.set('c', sealed);
		records.vaults.set(other.id, {
			...{ account: opened.accountId, key: 'old', name: '' },
		});
		const vaults = new Map([[other.id, { name: '', key: other.key }]]);
		for (const calls of [1, 1]) {
			vi.mocked(openItem).mockClear();
			const { items } = await openItems(records, vaults, opened);
			expect(items).toContainEqual(
				expect.objectContaining({ id: 'c', title: 'C' })
			);
			expect(openItem).toHaveBeenCalledTimes(calls);
		}
		await openItems(records, new Map(), opened);

		const next = await open();

		expect(next.calls).toBe(0);
		expect(titles(next)).toEqual(['A', 'B', 'unreadable']);
	});

	it('stays as it was stored, whatever happens to a list', async () => {
		const vaults = await openVaults(records, opened);
		for (let n = 0; n < 2; n++) {
			const [item] = (await openItems(records, vaults, opened)).items;
			if (item.type !== 'bookmark') throw new Error(item.type);
			item.title = 'Changed';
			item.tags!.push('more');
			const content = await openContent(
				...(['a', records.items.get('a')!, vaults] as const)
			);
			expect(content).toEqual(bookmark('A'));
			Object.assign(content!, { title: 'Changed' });
		}
		expect((await open()).items[0]).toMatchObject(bookmark('A'));
	});

	it('takes the time of the trash and the folder from the records', async () => {
		await put('f', {
			...{ type: 'folder', name: 'F', parentId: null, createdAt: 1 },
		});
		await put('a', bookmark('A', { parentId: 'f' }));
		expect((await open()).items[0]).toMatchObject({ parentId: 'f' });

		const [a, f] = ['a', 'f'].map((id) => records.items.get(id)!);
		records.items.set('f', { ...f, v: 'elsewhere' });
		records.items.set('b', { ...records.items.get('b')!, t: 5 });
		const next = await open();
		expect(next.items[0]).toMatchObject({ id: 'a', parentId: null });
		expect(next.trash).toMatchObject([{ id: 'b', deletedAt: 5 }]);

		records.items.set('a', { ...a, t: 'x' as unknown as number });
		expect((await open()).items[0].type).toBe('unreadable');
	});

	it('goes with the entry, and with the vault', async () => {
		await open();
		const record = records.items.get('a')!;
		records.items.delete('a');
		await open();
		records.items.set('a', record);
		expect((await open()).calls).toBe(1);

		const vault = records.vaults.get(vaultId)!;
		records.vaults.set(vaultId, { ...vault, key: 'closed' });
		expect(titles(await open())).toEqual(['unreadable', 'unreadable']);
		records.vaults.set(vaultId, vault);
		expect((await open()).calls).toBe(2);
	});

	it('is gone after `forget`', async () => {
		await open();
		forget();
		expect((await open()).calls).toBe(2);
		// Nobody has unlocked since
		expect((await open()).calls).toBe(2);
		forget(opened.accountId);
		expect((await open()).calls).toBe(2);
		expect((await open()).calls).toBe(0);
	});

	it('is not kept by a load which began before `forget`', async () => {
		const { accountId } = opened;
		const vaults = openVaults(records, opened);
		forget();
		forget(accountId);
		await openItems(records, await vaults, opened);
		expect((await open()).calls).toBe(2);

		forget(accountId);
		const loading = open();
		await vi.waitFor(() => expect(openItem).toHaveBeenCalled());
		forget();
		forget(accountId);
		await loading;
		expect((await open()).calls).toBe(2);
	});

	it('is not kept for an account which is not the open one', async () => {
		forget('another');
		await open();
		expect((await open()).calls).toBe(2);
	});

	it('ends a long load once the page is locked', async () => {
		const record = records.items.get('a')!;
		// Each is asked for, and none but the first opens
		for (let i = 0; i < 2000; i++) records.items.set(`x${i}`, record);
		// Locks from inside the load: a timer would come late on a fast machine
		const { openItem: real } =
			await vi.importActual<typeof import('@wirelock/core')>(
				'@wirelock/core'
			);
		vi.mocked(openItem).mockImplementation((...args) => {
			if (vi.mocked(openItem).mock.calls.length === 51) forget();
			return real(...args);
		});

		await expect(open()).rejects.toMatchObject({ code: 'locked' });
		expect(vi.mocked(openItem).mock.calls.length).toBeLessThan(1000);
	});
});
