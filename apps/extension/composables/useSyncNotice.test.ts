import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { closePages, openVault } from '../test/pages';
import { LOGIN, ORIGIN, TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';
import { loginItem } from '../utils/server';
import { statusItem, type SyncStatus } from '../utils/syncRunner';

let server: TestServer;
let asked: unknown[];
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	server = new TestServer();
	await signIn(server);
	asked = [];
	vi.spyOn(fakeBrowser.runtime, 'sendMessage').mockImplementation(
		// eslint-disable-next-line @typescript-eslint/no-misused-promises -- the last overload is the one with a callback
		async (message: unknown) => void asked.push(message)
	);
});
afterEach(() => {
	closePages();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function open(method: 'server' | 'local' = 'server') {
	await (await openVault(method)).store.load();
	const { useSyncNotice } = await import('./useSyncNotice');
	vi.useFakeTimers();
	asked = [];
	return useSyncNotice();
}
const setStatus = async (status: SyncStatus) => {
	await statusItem.setValue(status);
	await vi.advanceTimersByTimeAsync(0);
};

describe('offline', () => {
	it('is told after 10 seconds, and the server asked before', async () => {
		const { notice } = await open();
		await setStatus({ offlineSince: Date.now() });
		await vi.advanceTimersByTimeAsync(7_900);
		expect(asked).toEqual([]);
		await vi.advanceTimersByTimeAsync(200);
		expect(asked).toEqual([{ type: 'startSync', force: true }]);
		await vi.advanceTimersByTimeAsync(1_800);
		expect(notice.value).toBeUndefined();
		await vi.advanceTimersByTimeAsync(200);
		expect(notice.value).toBe('offline');
		// The next failed try keeps the time of the first
		await setStatus({ ...(await statusItem.getValue()), failures: 2 });
		expect(notice.value).toBe('offline');
		await setStatus({});
		expect(notice.value).toBeUndefined();
	});

	it('is not told if the server is back before', async () => {
		const { notice } = await open();
		await setStatus({ offlineSince: Date.now() });
		await vi.advanceTimersByTimeAsync(9_000);
		await setStatus({});
		await vi.advanceTimersByTimeAsync(60_000);
		expect(notice.value).toBeUndefined();
	});

	it('asks no server while the browser itself is offline', async () => {
		const { notice } = await open();
		vi.stubGlobal('navigator', { ...navigator, onLine: false });
		await setStatus({ offlineSince: Date.now() });
		await vi.advanceTimersByTimeAsync(11_000);
		expect(notice.value).toBe('offline');
		expect(asked).toEqual([]);
	});

	it('is told at once in a window opened later', async () => {
		const { notice } = await open();
		await setStatus({ offlineSince: Date.now() - 60_000 });
		expect(notice.value).toBe('offline');
		expect(asked).toEqual([]);
	});
});

describe('without the access to the server', () => {
	let isAllowed: boolean;
	const request = vi.fn(async () => (isAllowed = true));
	beforeEach(() => {
		isAllowed = false;
		request.mockClear();
		Object.assign(fakeBrowser.permissions, {
			contains: async () => isAllowed,
			request,
		});
	});
	afterEach(() =>
		Object.assign(fakeBrowser.permissions, { contains: async () => true })
	);
	const long = () => ({ offlineSince: Date.now() - 60_000 });

	it('names the cause instead of "offline", and asks first thing in the click', async () => {
		const { notice } = await open();
		await setStatus(long());
		expect(notice.value).toBe('noAccess');
		const { useServer } = await import('./useServer');
		asked = [];
		void useServer().allowServer();
		expect(request).toHaveBeenCalledExactlyOnceWith({
			origins: [`${ORIGIN}/*`],
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(notice.value).toBe('offline');
		expect(asked).toEqual([{ type: 'startSync', force: true }]);
	});

	it('hides no real warning about a key', async () => {
		const { notice, seen } = await open();
		const { orgReportItem } = await import('../utils/orgKeys');
		const warnings = [{ org: 'o', reason: 'forged' as const }];
		await orgReportItem.setValue({ stale: [], waiting: [], warnings });
		await setStatus(long());
		expect(notice.value).toBe('keys');
		await seen();
		expect(notice.value).toBe('noAccess');
	});
});

it.each([
	['otherAccount', { keys: 'other' }],
	['stopped', { stopped: true, error: 'other', failures: 2 }],
	['deviceFull', { keys: 'older', error: 'deviceFull', failures: 1 }],
	['accountFull', { keys: 'older', refused: { a: 'V-IP', b: 'S-FL' } }],
	['failing', { keys: 'older', error: 'other', failures: 2 }],
	['failing', { refused: { a: 'V-IP' }, error: 'other', failures: 2 }],
	['older', { keys: 'older', refused: { a: 'V-IP' } }],
	['refused', { refused: { a: 'V-IP' } }],
	[undefined, { error: 'other', failures: 1 }],
	[undefined, { error: 'RL', failures: 5 }],
	[undefined, { refused: { a: 'S-CF' } }],
] as [string | undefined, SyncStatus][])(
	'tells %s',
	async (expected, status) => {
		const { notice } = await open();
		await setStatus(status);
		expect(notice.value).toBe(expected);
	}
);

describe('an account which is empty on the server', () => {
	it('is told if it stays so, before what does not count then', async () => {
		const { notice, isInSync } = await open();
		await setStatus({ keys: 'missing', refused: { a: 'V-IP' } });
		expect(isInSync.value).toBe(false);
		await vi.advanceTimersByTimeAsync(6_000);
		// Another sync with the same answer does not begin again
		await setStatus({ keys: 'missing', syncedAt: 1 });
		await vi.advanceTimersByTimeAsync(4_100);
		expect(notice.value).toBe('noVaults');
		await setStatus({});
		expect(notice.value).toBeUndefined();
	});

	it('is not told while the page creates the keys again', async () => {
		const { notice } = await open();
		await setStatus({ keys: 'missing' });
		await vi.advanceTimersByTimeAsync(9_000);
		await setStatus({});
		await vi.advanceTimersByTimeAsync(20_000);
		expect(notice.value).toBeUndefined();
	});
});

it('is not in sync while something waits, whatever is told', async () => {
	const { notice, isInSync, pendingCount } = await open();
	const mark = 'srv:mark:wl1:item:x';
	await setStatus({ error: 'RL', failures: 1 });
	const before = pendingCount.value;
	await browser.storage.local.set({ [mark]: { revision: 0, base: null } });
	await vi.advanceTimersByTimeAsync(0);
	expect(notice.value).toBeUndefined();
	expect(pendingCount.value).toBe(before + 1);
	expect(isInSync.value).toBe(false);
	const marks = Object.keys(await browser.storage.local.get(null)).filter(
		(key) => key.startsWith('srv:mark:')
	);
	await browser.storage.local.set(
		Object.fromEntries(marks.map((key) => [key, null]))
	);
	await vi.advanceTimersByTimeAsync(0);
	expect(isInSync.value).toBe(true);
	await setStatus({ keys: 'missing' });
	expect(isInSync.value).toBe(false);
});

describe('two versions of an entry', () => {
	const key = 'wl1:item:x';
	const record = { v: 'gone', k: 'k', d: 'd' };
	const theirs = { record: { ...record, d: 'other' }, revision: 1 };
	const conflict = () =>
		browser.storage.local.set({
			[`srv:${key}`]: record,
			[`srv:mark:${key}`]: { revision: 1, base: null, theirs },
			'srv:conflict:x': { key, at: 1 },
		});

	it('come after what stops everything, and before a refused entry', async () => {
		const { notice, conflicts } = await open();
		await conflict();
		await setStatus({ refused: { a: 'V-IP' } });
		expect(notice.value).toBe('conflict');
		expect([...conflicts.value]).toEqual([key]);
		await setStatus({ keys: 'older' });
		expect(notice.value).toBe('older');
		await setStatus({});
		expect(notice.value).toBe('conflict');
	});

	it('are none once the entry was deleted here', async () => {
		const { notice } = await open();
		await conflict();
		await setStatus({});
		await browser.storage.local.set({ [`srv:${key}`]: null });
		await vi.advanceTimersByTimeAsync(0);
		expect(notice.value).toBeUndefined();
	});

	it('are none while the server is not in use', async () => {
		const { notice, conflicts } = await open('local');
		await conflict();
		await vi.advanceTimersByTimeAsync(0);
		expect(notice.value).toBeUndefined();
		expect(conflicts.value.size).toBe(0);
	});
});

describe('a vault', () => {
	const vaultId = async () =>
		Object.keys(await browser.storage.local.get(null))
			.find((key) => key.startsWith('srv:wl1:vault:'))!
			.slice('srv:wl1:vault:'.length);
	const merging = (v: string) =>
		browser.storage.local.set({
			'srv:wl1:item:x': { v, k: 'k', d: 'd' },
			'srv:mark:wl1:item:x': {
				revision: 1,
				base: null,
				theirs: { record: { v, k: 'k', d: 'other' }, revision: 1 },
			},
			'srv:conflict:x': { key: 'wl1:item:x', at: 1 },
		});

	it.each([
		['returned', 'toConfirm'],
		['lostVault', 'lostVaults'],
	])(
		'%s comes after what stops everything, and before single entries',
		async (name, field) => {
			const { notice, vault } = await open();
			const id = await vaultId();
			const refused = { a: 'V-IP' } as const;
			await setStatus({ [field]: [id], refused });
			await vi.waitFor(() => expect(notice.value).toBe(name));
			expect(vault.value).toBe(id);
			await setStatus({ [field]: [id], keys: 'older' });
			expect(notice.value).toBe('older');
			await setStatus({ [field]: [id] });
			// The merge which needs it comes first
			await merging(id);
			await vi.waitFor(() => expect(notice.value).toBe('conflict'));
			await merging('another');
			await vi.waitFor(() => expect(notice.value).toBe(name));
			// Deleted here since
			await browser.storage.local.set({ [`srv:wl1:vault:${id}`]: null });
			await vi.waitFor(() => expect(notice.value).toBe('conflict'));
		}
	);

	it('which does not open is not called gone while a key could still open it', async () => {
		const { notice, vault, lostClosed, seen } = await open();
		const { _vaults, _closed } = await import('./itemStore');
		const { orgReportItem } = await import('../utils/orgKeys');
		const id = await vaultId();
		_vaults.value = [];
		await setStatus({ lostVaults: [id] });
		await vi.waitFor(() => expect(notice.value).toBe('lostVault'));
		// A key of an organisation is not settled
		const warnings = [{ org: 'o', reason: 'sealed' as const }];
		await orgReportItem.setValue({ stale: [], waiting: [], warnings });
		await vi.waitFor(() => expect(notice.value).toBe('keys'));
		await seen();
		expect(notice.value).toBeUndefined();
		// Sealed to the user key from before a recovery
		_closed.value = [id];
		expect(notice.value).toBe('oldKey');
		expect(vault.value).toBeUndefined();
		expect(lostClosed.value).toEqual([id]);
		await seen();
		expect(notice.value).toBeUndefined();
	});

	it('which is closed and gone comes before a key given back, but after a real warning', async () => {
		const { notice, lostClosed, toCheck, seen } = await open();
		const { _vaults, _closed } = await import('./itemStore');
		const { orgReportItem } = await import('../utils/orgKeys');
		type Report = NonNullable<
			Awaited<ReturnType<typeof orgReportItem.getValue>>
		>;
		const warn = async (
			...reasons: Report['warnings'][number]['reason'][]
		) => {
			const warnings = reasons.map((reason) => ({ org: 'o', reason }));
			await orgReportItem.setValue({ stale: [], waiting: [], warnings });
			await vi.waitFor(() =>
				expect(toCheck.value.keys).toHaveLength(reasons.length)
			);
		};
		const id = await vaultId();
		await setStatus({ refused: { a: 'V-IP' } });
		await warn('released');
		expect(notice.value).toBe('released');
		for (const reason of ['forged', 'changed'] as const) {
			await warn('released', reason);
			expect(notice.value).toBe('keys');
		}

		_vaults.value = [];
		_closed.value = [id];
		await setStatus({ lostVaults: [id], refused: { a: 'V-IP' } });
		await vi.waitFor(() => expect(lostClosed.value).toEqual([id]));
		expect(notice.value).toBe('keys');
		await warn('released');
		expect(notice.value).toBe('oldKey');
		await seen();
		expect(notice.value).toBe('released');
		await seen();
		expect(notice.value).toBe('refused');
	});

	it('is not called gone before the vaults have been read', async () => {
		const { notice } = await open();
		const { _isLoaded, _vaults } = await import('./itemStore');
		const id = await vaultId();
		[_isLoaded.value, _vaults.value] = [false, []];
		await setStatus({ lostVaults: [id] });
		expect(notice.value).toBeUndefined();
		const { useItems } = await import('./useItems');
		await useItems().load();
		await vi.waitFor(() => expect(notice.value).toBe('lostVault'));
	});

	it('which is back is told until the user has seen it', async () => {
		const { notice, dismissReturned } = await open();
		const id = await vaultId();
		await setStatus({ toConfirm: [id] });
		await vi.waitFor(() => expect(notice.value).toBe('returned'));
		await dismissReturned(id);
		await vi.waitFor(() => expect(notice.value).toBeUndefined());
	});
});

it('tells that the login is over, until the user goes on without', async () => {
	const { notice, goOn, isWithoutLogin } = await open();
	const signedOut = { origin: ORIGIN, email: LOGIN.email, token: null };
	await loginItem.setValue(signedOut);
	await vi.advanceTimersByTimeAsync(0);
	expect(notice.value).toBe('signedOut');
	expect(isWithoutLogin.value).toBe(false);
	await goOn();
	await vi.advanceTimersByTimeAsync(0);
	expect(isWithoutLogin.value).toBe(true);
	// Until the next login
	const { useServer } = await import('./useServer');
	await useServer().confirmFresh(ORIGIN, LOGIN.password);
	await vi.advanceTimersByTimeAsync(0);
	expect(isWithoutLogin.value).toBe(false);
	expect(notice.value).toBeUndefined();
});

it('does not ask to sign in before it knows whether the user goes on without', async () => {
	const { isWithoutLogin } = await open();
	expect(isWithoutLogin.value).toBe(true);
	await vi.advanceTimersByTimeAsync(0);
	expect(isWithoutLogin.value).toBe(false);
});

it('tells nothing about a server if the vault is elsewhere', async () => {
	const { notice } = await open('local');
	await setStatus({ offlineSince: 1, keys: 'older' });
	expect(notice.value).toBeUndefined();
});

describe('a new access to the account', () => {
	const asks = (publicKey = 'theirs'): SyncStatus => ({
		recovery: {
			next: { keyId: 2, publicKey, since: 1 },
			requests: [],
		},
	});

	it('which another device asks for shows beside everything else, and hides none of it', async () => {
		const { notice, asksAccess, alarm } = await open();
		await setStatus({ ...asks(), error: 'deviceFull', failures: 2 });
		expect(asksAccess.value).toBe(true);
		expect(notice.value).toBe('deviceFull');
		expect(alarm.value).toMatchObject({ isOwn: false, since: 1 });
		await setStatus({});
		expect(asksAccess.value).toBe(false);
	});

	it('can be put off, but another request is told again', async () => {
		const { asksAccess, putOffAccess } = await open();
		await setStatus(asks());
		putOffAccess();
		expect(asksAccess.value).toBe(false);
		// The time is what the server says
		await setStatus(asks('of somebody else'));
		expect(asksAccess.value).toBe(true);
	});

	it('which is released is told as that, and no longer as a question', async () => {
		const { notice, seen } = await open();
		await setStatus({ ...asks(), keys: 'recovered' });
		expect(notice.value).toBe('recovered');
		await seen();
		expect(notice.value).toBe('recovered');
	});
});

it('tells what waits for the old access, until the user puts it off', async () => {
	const { notice, seen } = await open();
	await setStatus({ refused: { a: 'S-SL' } });
	expect(notice.value).toBe('oldKey');
	await setStatus({ refused: { a: 'S-SL', b: 'V-IP' } });
	expect(notice.value).toBe('refused');
	await setStatus({ refused: { a: 'S-SL' } });
	await seen();
	expect(notice.value).toBeUndefined();
});
