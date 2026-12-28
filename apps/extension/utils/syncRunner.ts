// When the copy of the server is synced, and what is kept of how it ended. It
// needs no key: what does is in `afterSync.ts`.
import {
	ApiError,
	INVALID,
	Unreachable,
	createApi,
	syncOnce,
	type RefusalCode,
	type Replica,
	type SyncResult,
} from '@wirelock/client';
import { storage } from 'wxt/utils/storage';
import { dropPasskeys } from './passkey';
import { ITEM, VAULT, StorageError } from './records';
import { report } from './report';
import { currentLogin, expireToken, loginItem, ownerOf } from './server';
import {
	changedRecords,
	copyAccountId,
	createReplicaStore,
	offeredItem,
	readPending,
	removeCopy,
	serverArea,
	syncedVaults,
} from './serverArea';
import { endSession } from './session';
import {
	savingMethodItem,
	storedMethod,
	withItemsLock,
	withVaultLock,
} from './vault';

export interface SyncStatus {
	// The login whose account the copy is, as `ownerOf`
	owner?: string;
	// The last one which went through
	syncedAt?: number;
	// No useful answer since then
	offlineSince?: number;
	// Why the last one failed: a code of the protocol, `deviceFull` or `other`
	error?: string;
	failures?: number;
	// No other one before that
	retryAt?: number;
	// The rest is as in `SyncResult`
	keys?: SyncResult['keys'];
	recovery?: SyncResult['recovery'];
	refused?: Record<string, RefusalCode>;
	lostVaults?: string[];
	// Until the user has answered
	toConfirm?: string[];
	// As long as the user has not seen them. Vaults of organisations without access any
	// more; moves which have left the entry; removals for good which were undone, by
	// `wl1:` key.
	lost?: string[];
	unmoved?: SyncResult['unmoved'];
	undone?: string[];
	// The account was deleted on another device, and so the copy here
	reset?: true;
	// The same, but the copy has something which was never sent. It stays, and
	// nothing is synced, until the user has said what becomes of it: `keepHere`
	// or signing out.
	stopped?: true;
}

export const statusItem = storage.defineItem<SyncStatus>('local:srv:status', {
	fallback: {},
});

const SYNC = 'sync';
const RETRY = 'sync-retry';
const EVERY_MINUTES = 5;
const AFTER_CHANGE_MS = 2_000;
const MIN_PAUSE_MS = 30_000;
const MAX_PAUSE_MS = 15 * 60_000;

// Taken before all others. Only one sync at a time, in whatever window.
// `signal` ends the wait for it, not the task.
export function withSyncLock<T>(
	task: () => Promise<T>,
	signal?: AbortSignal
): Promise<T> {
	return navigator.locks.request('wirelock-sync', { signal }, task);
}

export const updateStatus = (
	change: (now: SyncStatus) => SyncStatus
): Promise<void> =>
	withItemsLock(async () =>
		statusItem.setValue(change(await statusItem.getValue()))
	);

// The clock may have been set back since
const pauseOf = ({ retryAt = 0 }: SyncStatus): number => {
	const left = retryAt - Date.now();
	return left > 0 && left <= MAX_PAUSE_MS ? left : 0;
};

export const isOffline = (error: unknown) =>
	error instanceof Unreachable ||
	(error instanceof ApiError &&
		(error.code === INVALID || error.status >= 500));

export function codeOf(error: unknown): string {
	if (error instanceof ApiError) return error.code;
	return /quota/i.test(String(error)) ? 'deviceFull' : 'other';
}

async function saveFailure(
	error: unknown,
	refused: SyncResult['refused']
): Promise<void> {
	const undone = await undoneIn(refused);
	// Nothing to wait for: the user has to sign in
	const isOver = error instanceof ApiError && error.code === 'A-UA';
	await updateStatus((now) => {
		const { offlineSince, ...rest } = now;
		const failures = isOver ? 0 : (now.failures ?? 0) + 1;
		const wait =
			error instanceof ApiError && error.retryAfter !== undefined
				? error.retryAfter * 1000
				: MIN_PAUSE_MS * 2 ** Math.min(failures - 1, 10);
		return {
			...rest,
			...(isOffline(error) && {
				offlineSince: offlineSince ?? Date.now(),
			}),
			error: isOffline(error) ? undefined : codeOf(error),
			...(undone.length > 0 && { undone: union(now.undone, undone) }),
			failures,
			retryAt: isOver
				? undefined
				: Date.now() + Math.min(wait, MAX_PAUSE_MS),
		};
	});
	const left = pauseOf(await statusItem.getValue());
	if (left > 0)
		await browser.alarms.create(RETRY, { when: Date.now() + left });
}

// What the user has removed for good, and is back
async function undoneIn(refused: SyncResult['refused']): Promise<string[]> {
	const pending = await readPending([...refused.keys()]);
	return [...refused].flatMap(([key, code]) =>
		(code === 'A-NATR' && !Object.hasOwn(pending, key)) ||
		(code === 'S-CF' && key.startsWith(VAULT))
			? [key]
			: []
	);
}

const union = (before: string[] = [], more: string[]) => [
	...new Set([...before, ...more]),
];

async function saveResult(owner: string, result: SyncResult): Promise<void> {
	const { keys, refused, lostVaults, recovery } = result;
	const { toConfirm: before = [] } = await statusItem.getValue();
	const asked = [...new Set([...before, ...result.toConfirm])];
	const there = await serverArea.get(asked.map((id) => VAULT + id));
	// A move which has left its entry is told as that
	const left = new Set(result.unmoved.map(({ key }) => key));
	const undone = await undoneIn(refused);
	const synced = await syncedVaults();
	// First: the status says that it is there
	if (result.offered) await offeredItem.setValue(result.offered);
	else if (keys !== 'missing' && keys !== 'other')
		await offeredItem.removeValue();
	await updateStatus((now) => ({
		owner: keys === 'missing' || keys === 'other' ? now.owner : owner,
		syncedAt: Date.now(),
		keys,
		recovery,
		refused: Object.fromEntries(refused),
		lostVaults,
		toConfirm: asked.filter((id) => VAULT + id in there),
		// One can come back
		lost: union(
			now.lost,
			result.lost.map(({ vault }) => vault)
		).filter((id) => !synced.has(id)),
		unmoved: [...(now.unmoved ?? []), ...result.unmoved],
		undone: union(now.undone, undone).filter((key) => !left.has(key)),
		...(now.reset && keys === 'missing' && { reset: now.reset }),
	}));
	await browser.alarms.clear(RETRY);
}

// Syncs now, or after the one which is running. `null`: nobody is signed in, or
// it has to wait. `force`: also in the pause after a failure, but not in one the
// server has asked for. What a failed one has done stays; the next continues.
export const runSync = (force = true): Promise<SyncResult | null> =>
	withSyncLock(() => syncLocked(force));

// The same for the place in use: `null` also if that is another one by now. A
// move may have ended while this waited, and it would fetch the copy again.
export const syncInUse = (): Promise<SyncResult | null> =>
	withSyncLock(async () =>
		(await storedMethod()) === 'server' ? syncLocked(true) : null
	);

const STOPPED: SyncResult = {
	pulled: 0,
	pushed: 0,
	toMerge: [],
	reset: true,
	refused: new Map(),
	toReseal: [],
	lostVaults: [],
	toConfirm: [],
	lost: [],
	toSeal: [],
	unmoved: [],
};

// Call inside the sync lock
export async function syncLocked(force: boolean): Promise<SyncResult | null> {
	const status = await statusItem.getValue();
	if (status.stopped) {
		if (await copyAccountId()) return STOPPED;
		// The browser has ended right after the copy went
		await statusItem.removeValue();
	}
	const start = await loginItem.getValue();
	if (!start?.token) return null;
	const pause = pauseOf(status);
	if (pause > 0 && status.error === 'RL') {
		if (!force) return null;
		throw new ApiError('RL', 429, Math.ceil(pause / 1000));
	}
	if (pause > 0 && !force) return null;

	const owner = ownerOf(start);
	let used = '';
	const token = async () => {
		const login = await currentLogin();
		// Neither the token nor the copy belongs to another login
		if (ownerOf(login) !== owner) throw new Error('another login');
		return (used = login.token);
	};
	const refused: SyncResult['refused'] = new Map();
	try {
		const result = await syncOnce(
			createApi(start.origin, token),
			createReplicaStore(),
			refused
		);
		if (result.reset)
			await withVaultLock(() =>
				withItemsLock(async () => {
					if (Object.keys(await readPending()).length > 0)
						return statusItem.setValue({ owner, stopped: true });
					await endSession();
					// First: it says why the copy is gone
					await statusItem.setValue({ reset: true });
					if ((await storedMethod()) === 'server')
						await dropPasskeys([await copyAccountId()]);
					await removeCopy();
				})
			);
		else await saveResult(owner, result);
		return result;
	} catch (error) {
		if (error instanceof ApiError && error.code === 'A-UA')
			await expireToken(used);
		await saveFailure(error, refused);
		throw error;
	}
}

// Not while a merge or an answer of the user is open: `StorageError`. Call
// inside the items lock. Returns the keys of the entries which the server has in
// another vault, if it has this one no more: they go back there, as sending their
// removal would delete them for every device. `accepted`: what the server lacks and may
// be lost.
export async function checkRemovable(
	vaultId: string,
	accepted: string[] = []
): Promise<Set<string>> {
	const { lostVaults = [] } = await statusItem.getValue();
	const isLost = lostVaults.includes(vaultId);
	const { records, marks, vaults } = await createReplicaStore().read();
	const back = new Set<string>();
	for (const [key, { base, sent, theirs }] of marks) {
		const record = records.get(key);
		const places = [theirs?.record, theirs?.server?.record];
		// Its key would be gone, and that version could not be opened any more
		if (
			(theirs && key === VAULT + vaultId && !isLost) ||
			places.some((other) => other?.v === vaultId)
		)
			throw new StorageError('unmerged');
		if (!isLost) {
			if (accepted.includes(key) && sent === undefined && !theirs)
				continue;
			// If the vault comes back, what was not sent from it does not
			if (
				key === VAULT + vaultId ||
				[record, base, sent].some((other) => other?.v === vaultId)
			)
				throw new StorageError('unsent');
			continue;
		}
		// With `theirs`, the next sync takes that version
		if (!key.startsWith(ITEM) || record?.v !== vaultId || theirs) continue;
		// Nobody knows yet which one the server has
		if (sent !== undefined) throw new StorageError('unsent');
		if (!base || base.v === vaultId) continue;
		if (!vaults.has(base.v!)) throw new StorageError('unsent');
		if (!records.get(VAULT + base.v)) throw new StorageError('moveFirst');
		back.add(key);
	}
	return back;
}

// Deletes a vault on the server at once, for what the next sync could not give back if the
// server refuses. After it the vault is one which the server has no more. `there`: what
// is known of it, read inside the items lock.
export async function deleteThere(id: string, there: Replica): Promise<void> {
	const { origin, token } = await currentLogin();
	const { epoch, seq } = there.vaults.get(id)!;
	const revision =
		there.marks.get(VAULT + id)?.revision ??
		there.revisions.get(VAULT + id)!;
	const [result] = await createApi(origin, () =>
		Promise.resolve(token)
	).changes({
		epochs: { [id]: epoch },
		changes: [{ kind: 'deleteVault', id, revision, seq }],
	});
	if (result.ok || result.code === 'NF') return;
	throw new StorageError(result.code === 'A-NATR' ? 'right' : 'changed');
}

const START_SYNC = 'startSync';

// For a page which has just opened, or is online again. `force` as in `runSync`.
export const askForSync = (force = false): Promise<void> =>
	browser.runtime.sendMessage({ type: START_SYNC, force }).then(
		() => {},
		// No background to hear it, and it comes by itself every 5 minutes
		() => {}
	);

// In the background
export function startSyncing(): void {
	// One that waits for the running one is enough
	let waiting: { force: boolean } | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	async function sync(force = false) {
		if ((await storedMethod()) !== 'server') return;
		if (waiting) {
			waiting.force ||= force;
			return;
		}
		const next = (waiting = { force });
		try {
			await withSyncLock(async () => {
				waiting = undefined;
				if ((await storedMethod()) === 'server')
					await syncLocked(next.force);
			});
		} catch (error) {
			const isKnown =
				error instanceof ApiError || error instanceof Unreachable;
			if (!isKnown) report(error);
		}
	}

	// Only while there is something to sync
	async function setAlarm() {
		if ((await storedMethod()) !== 'server') {
			await browser.alarms.clear(SYNC);
			await browser.alarms.clear(RETRY);
		} else if (!(await browser.alarms.get(SYNC)))
			await browser.alarms.create(SYNC, {
				periodInMinutes: EVERY_MINUTES,
			});
	}
	const start = () => void setAlarm().catch(report);
	start();
	// Firefox forgets alarms when it quits
	browser.runtime.onStartup.addListener(() => {
		start();
		void sync(true);
	});
	savingMethodItem.watch(start);
	browser.alarms.onAlarm.addListener(({ name }) => {
		if (name === SYNC || name === RETRY) void sync();
	});
	browser.runtime.onMessage.addListener(
		(message: { type?: string; force?: boolean }, sender) => {
			if (sender.id === browser.runtime.id && message.type === START_SYNC)
				void sync(message.force);
		}
	);
	globalThis.addEventListener('online', () => void sync(true));

	// Changes of the user, not what the sync itself writes: it sends those
	async function onRecords(keys: string[]) {
		if (Object.keys(await readPending(keys)).length === 0) return;
		clearTimeout(timer);
		timer = setTimeout(() => void sync(), AFTER_CHANGE_MS);
	}
	browser.storage.onChanged.addListener((changes, area) => {
		if (area !== 'local') return;
		const keys = changedRecords(changes);
		if (keys.length > 0) void onRecords(keys).catch(report);
	});
}
