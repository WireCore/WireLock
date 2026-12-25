// The move of the open account to the server of the user. The vaults stay in use
// where they are, and unchanged, until the server has everything: then the place
// changes in one write, and only after that the source goes.
//
// `srv:` holds the copy meanwhile, as if the server were in use already, with
// everything the server lacks in the queue. A move which was interrupted goes on
// from there: `plan` finds what has changed in between.
import {
	ApiError,
	createApi,
	syncOnce,
	type Change,
	type Mark,
	type Replica,
	type ReplicaPatch,
	type ReplicaStore,
	type StoredRecord,
	type SyncResult,
} from '@wirelock/client';
import {
	openItem,
	openVault,
	type AccountRecord,
	type ItemRecord,
	type VaultRecord,
} from '@wirelock/core';
import { storage } from 'wxt/utils/storage';
import type { Opened } from '../composables/useAuth';
import type { SavingMethod } from '../types/items';
import { mergeAll, openMerge, type OpenMerge } from './afterSync';
import {
	ACCOUNT,
	ITEM,
	VAULT,
	keysOf,
	parseRecords,
	type Records,
} from './records';
import { report } from './report';
import {
	changeKeys,
	clearPending,
	createKeys,
	currentLogin,
	deleteKeys,
	expireToken,
	readKeys,
	type Login,
	type SeenAccount,
} from './server';
import {
	MOVE,
	accountRevision,
	beforeKey,
	createReplicaStore,
	isTooLarge,
	removeCopy,
	storeAccount,
} from './serverArea';
import { ownerOf, withSyncLock, type SyncStatus } from './syncRunner';
import {
	areaOf,
	storedMethod,
	withItemsLock,
	withVaultLock,
	type StorageArea,
} from './vault';

export type Source = Exclude<SavingMethod, 'server'>;

// A move which is not finished. Neither a secret nor anything readable.
export type ServerMove = {
	accountId: string;
	// The login it belongs to, as `ownerOf`, and its server
	owner: string;
	origin: string;
} & (
	| {
			// `undo`: the user has cancelled it, and what arrived has to go
			step: 'send' | 'undo';
			from: Source;
			// The server had no account before
			created?: true;
			// The account as this move has sent it last, sealed
			account?: string;
			// Of the keys, as this move has left them: another one means that
			// another device uses the account
			revision?: number;
	  }
	// The vaults are at another place by now, and still on the server too
	| ({ step: 'erase' } & SeenAccount)
);
type Sending = Extract<ServerMove, { from: Source }>;

export const moveItem = storage.defineItem<ServerMove>('local:srv:move');

export type MoveCode =
	// Another window is at it
	| 'running'
	// A copy of the server lies here which belongs to no move
	| 'leftover'
	// More than an account may have
	| 'tooManyEntries'
	| 'tooManyVaults'
	| 'tooLarge'
	// The login has the vault of another account
	| 'otherVault'
	// A vault with this id belongs to somebody else on the server
	| 'taken'
	// The move belongs to another login or server than the current one
	| 'otherLogin'
	// Deleted on the server meanwhile. Nothing is left there.
	| 'reset'
	// The vaults are no longer where the move began
	| 'gone'
	// `keys`: only the user can merge them
	| 'conflicts'
	// `keys`: vaults which another device has deleted on the server
	| 'deletedVaults'
	// `keys`: the server does not take them
	| 'accountFull'
	| 'refused'
	// What came back from the server does not open
	| 'differs'
	// Something changes all the time
	| 'restless'
	// Another device has written to the server since
	| 'changed';

export class MoveError extends Error {
	readonly code: MoveCode;
	readonly keys: string[];

	constructor(code: MoveCode, keys: string[] = []) {
		super(code);
		this.name = 'MoveError';
		this.code = code;
		this.keys = keys;
	}
}

// What the server takes, see docs/protocol.md
export const MAX_ENTRIES = 50_000;
export const MAX_VAULTS = 200;
const MAX_CHANGES = 200;
// Pull, fill, send and check, and some changes made in between
const MAX_ROUNDS = 10;
const MAX_WAIT_SECONDS = 120;

// ---- What was taken from the source -------------------------------------

// `by`: the marks of all versions this move has taken, the last one at the end.
// `isNew`: the server did not have it.
interface Taken {
	by: string[];
	isNew?: true;
}
type TakenMap = Map<string, Taken>;
const TAKEN = 'srv:moved';

async function readTaken(): Promise<TakenMap> {
	const stored =
		await browser.storage.local.get<Record<string, Record<string, Taken>>>(
			TAKEN
		);
	// eslint-disable-next-line security/detect-object-injection -- a constant key
	return new Map(Object.entries(stored[TAKEN] ?? {}));
}

// Ciphertexts end with their tag, which no other one has
const tail = (sealed?: string) => String(sealed ?? '').slice(-22);
const printOf = ({ v, t, d, key, name }: StoredRecord) =>
	[v, t, tail(d), tail(key), tail(name)].join(' ');

const same = (a: StoredRecord, b: StoredRecord) =>
	a.v === b.v &&
	a.k === b.k &&
	a.d === b.d &&
	a.key === b.key &&
	a.name === b.name &&
	(a.t ?? null) === (b.t ?? null);

const accountPrint = ({ password, recovery, pending }: AccountRecord) =>
	JSON.stringify(
		[password, recovery].map(({ kdf, salt, data }) => [
			Object.entries(kdf).sort(([a], [b]) => (a < b ? -1 : 1)),
			salt,
			data,
		])
	) + (pending ?? '');

const NEW: Mark = { revision: 0, base: null };

// What has to be written to the copy so that it holds what is at the source, by
// the rules of a sync: nothing that both sides have changed is overwritten. An
// entry which is gone on one side only by the server stays, as it does here.
// `isDone`: nothing.
export function plan(
	{ records, marks, revisions }: Replica,
	source: Map<string, StoredRecord>,
	taken: TakenMap
): { patch: ReplicaPatch; taken: TakenMap; isDone: boolean } {
	const patch = {
		records: new Map<string, StoredRecord | null | undefined>(),
		marks: new Map<string, Mark | undefined>(),
	};
	const next = new Map(taken);
	let isDone = true;
	for (const [key, record] of source) {
		const print = printOf(record);
		const before = taken.get(key);
		const last = before?.by.at(-1);
		const there = records.get(key) ?? null;
		const mark = marks.get(key);
		const take = (isNew = before?.isNew) =>
			next.set(key, {
				by:
					last === print
						? before!.by
						: [...(before?.by ?? []), print],
				...(isNew && { isNew }),
			});
		const put = (mark: Mark) => {
			patch.records.set(key, record);
			patch.marks.set(key, mark);
			isDone = false;
		};
		const revision = revisions.get(key) ?? 0;
		if (!there) {
			put(mark ?? NEW);
			take(before ? before.isNew : true);
		} else if (same(there, record)) {
			if (last !== print) take();
		} else if (last === print) {
			// The server has a newer one
		} else if (last === printOf(there) || mark?.theirs) {
			put(mark ?? { revision, base: there });
			take();
		} else if (mark) {
			// A merge which is on its way: with the next round
			isDone = false;
		} else {
			put({
				revision,
				base: null,
				theirs: { record: there, revision },
			});
			take();
		}
	}
	// Deleted at the source since
	for (const [key, { by }] of taken) {
		const there = records.get(key);
		const mark = marks.get(key);
		if (source.has(key) || !there || mark?.theirs) continue;
		if (printOf(there) !== by.at(-1)) continue;
		const wasSent = !mark || mark.base !== null || mark.sent !== undefined;
		patch.records.set(key, wasSent ? null : undefined);
		patch.marks.set(
			key,
			wasSent
				? (mark ?? { revision: revisions.get(key) ?? 0, base: there })
				: undefined
		);
		isDone = false;
	}
	return { patch, taken: next, isDone };
}

// ---- The source -----------------------------------------------------------

interface Own {
	records: Records;
	account: AccountRecord;
	// Vaults and entries
	data: Map<string, StoredRecord>;
}

// Call inside the items lock to rely on it
async function readSource({
	from,
	accountId,
}: Pick<Sending, 'from' | 'accountId'>): Promise<Own> {
	if ((await storedMethod()) !== from) throw new MoveError('gone');
	const all = await areaOf(from).get(null);
	const records = parseRecords(all);
	const account = records.accounts.get(accountId);
	if (!account) throw new MoveError('gone');
	const data = new Map(
		keysOf(records, accountId)
			.filter((key) => !key.startsWith(ACCOUNT))
			.map((key) => [key, Reflect.get(all, key) as StoredRecord])
	);
	return { records, account, data };
}

const entriesOf = (data: Iterable<string>) =>
	[...data].filter((key) => key.startsWith(ITEM));

function checkLimits({ data }: Own): void {
	const entries = entriesOf(data.keys());
	if (entries.length > MAX_ENTRIES) throw new MoveError('tooManyEntries');
	if (data.size - entries.length > MAX_VAULTS)
		throw new MoveError('tooManyVaults');
	const large = entries.filter((key) => isTooLarge(data.get(key)));
	if (large.length > 0) throw new MoveError('tooLarge', large);
}

// ---- The server -----------------------------------------------------------

export interface MoveProgress {
	step: 'connect' | 'send' | 'check' | 'finish';
	// Entries
	done: number;
	total: number;
}

// Ends the wait, not what was begun
function sleep(seconds: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, seconds * 1000);
		signal?.addEventListener('abort', () => {
			clearTimeout(timer);
			reject(signal.reason as Error);
		});
	});
}

// The server asks for a pause: nothing was written, so the same once more
async function patiently<T>(
	task: () => Promise<T>,
	signal?: AbortSignal
): Promise<T> {
	for (;;) {
		signal?.throwIfAborted();
		try {
			return await task();
		} catch (error) {
			const wait =
				error instanceof ApiError && error.code === 'RL'
					? (error.retryAfter ?? 30)
					: Infinity;
			if (wait > MAX_WAIT_SECONDS) throw error;
			await sleep(Math.max(1, wait), signal);
		}
	}
}

// An answer which is still under way when the user cancels may take this long
const GRACE_MS = 5_000;

// For one login: if another one comes, it ends
function connect(login: Login, signal?: AbortSignal) {
	const owner = ownerOf(login);
	let used = '';
	const late = new AbortController();
	signal?.addEventListener('abort', () =>
		setTimeout(() => late.abort(), GRACE_MS)
	);
	const api = createApi(
		login.origin,
		async () => {
			const now = await currentLogin();
			if (ownerOf(now) !== owner) throw new MoveError('otherLogin');
			return (used = now.token);
		},
		(url, init) =>
			fetch(url, {
				...init,
				signal: AbortSignal.any([
					late.signal,
					...(init.signal ? [init.signal] : []),
				]),
			})
	);
	const ask = <T>(task: () => Promise<T>) =>
		patiently(task, signal).catch(async (error: unknown) => {
			if (error instanceof ApiError && error.code === 'A-UA')
				await expireToken(used);
			throw error;
		});
	return {
		sync: (known: Parameters<typeof api.sync>[0]) =>
			ask(() => api.sync(known)),
		changes: (request: Parameters<typeof api.changes>[0]) =>
			ask(() => api.changes(request)),
	};
}
type Server = ReturnType<typeof connect>;

// Everything the server has, read anew and kept apart from the copy
async function fetchAll(
	server: Server,
	onPage: (entries: number) => void = () => {}
): Promise<Replica> {
	const now: Replica = {
		records: new Map(),
		revisions: new Map(),
		marks: new Map(),
		vaults: new Map(),
	};
	const write = <T>(
		map: Map<string, T>,
		changes: Map<string, T | undefined> = new Map()
	) => {
		for (const [key, value] of changes)
			if (value === undefined) map.delete(key);
			else map.set(key, value);
	};
	const store: ReplicaStore = {
		read: async () => now,
		apply: async (change) => {
			const patch = change(now);
			write(now.records, patch.records);
			write(now.revisions, patch.revisions);
			write(now.marks, patch.marks);
			write(now.vaults, patch.vaults);
		},
	};
	await syncOnce(
		{
			...server,
			sync: async (known) => {
				const answer = await server.sync(known);
				onPage(
					answer.vaults.reduce((sum, v) => sum + v.items.length, 0)
				);
				return answer;
			},
		},
		store
	);
	return now;
}

const seenAccount = (
	accountId: string,
	{ revisions, vaults }: Replica
): SeenAccount => ({
	revision: revisions.get(ACCOUNT + accountId) ?? 0,
	vaults: Object.fromEntries(vaults),
});

// ---- To the server --------------------------------------------------------

// Drops what this device keeps of the move. The server is not asked.
export const forgetMove = (): Promise<void> =>
	withVaultLock(() =>
		withItemsLock(async () => {
			const move = await moveItem.getValue();
			if (!move) return;
			// Without the copy, the next try begins from the start
			if ((await storedMethod()) !== 'server') await removeCopy();
			await moveItem.removeValue();
		})
	);

// How far a move is which was interrupted
export async function readProgress(
	move: Sending
): Promise<Pick<MoveProgress, 'done' | 'total'>> {
	const { data } = await readSource(move);
	const { records, marks } = await createReplicaStore().read();
	const entries = entriesOf(data.keys());
	const done = entries.filter((key) => records.get(key) && !marks.has(key));
	return { done: done.length, total: entries.length };
}

// The account on the server, made by this move if there is none. True: there may
// have been one before.
async function ensureKeys(
	move: Sending,
	login: Login & { token: string },
	{ publicKey }: Opened['userKey'],
	signal?: AbortSignal
): Promise<Sending> {
	const { accountId } = move;
	const save = async (next: Sending) => {
		await moveItem.setValue(next);
		return next;
	};
	for (let attempt = 1; ; attempt++) {
		const there = await patiently(() => readKeys(login), signal);
		if (there) {
			if (
				there.accountId !== accountId ||
				there.record.publicKey !== publicKey
			) {
				await forgetMove();
				throw new MoveError('otherVault');
			}
			return save({ ...move, revision: there.revision });
		}
		if (attempt > 2) throw new MoveError('restless');
		const { account, records } = await readSource(move);
		const vaults = new Map(
			[...records.vaults].filter(([, v]) => v.account === accountId)
		);
		// Before the request: its answer can be lost
		move = { ...move, created: true, account: accountPrint(account) };
		const taken = [...vaults].map(([id, vault]) => [
			VAULT + id,
			{ by: [printOf(vault)], isNew: true },
		]);
		await browser.storage.local.set({
			[MOVE]: move,
			[TAKEN]: Object.fromEntries(taken) as Record<string, Taken>,
		});
		await patiently(
			() => createKeys(accountId, account, vaults, login, true),
			signal
		).catch(async (error: unknown) => {
			const code = error instanceof ApiError ? error.code : '';
			// Another device was faster, which the next look tells
			if (code === 'K-EX') return;
			if (code !== 'V-IP') throw error;
			await forgetMove();
			throw new MoveError('taken');
		});
	}
}

// Once another device has changed the keys, that stays visible in the state
const nextRevision = (move: Sending, known: number, revision: number) =>
	known === move.revision ? revision : move.revision;

// The password or the recovery key was changed here since this move has made the
// account. A change on the server counts instead: `finish` keeps the way in.
async function sendAccount(
	move: Sending,
	{ userKey, accountId }: Opened
): Promise<Sending> {
	const { records } = await createReplicaStore().read();
	const there = records.get(ACCOUNT + accountId) as unknown as AccountRecord;
	const { account } = await readSource(move);
	const print = accountPrint(account);
	if (accountPrint(there) === print || accountPrint(there) !== move.account)
		return move;
	const { password, recovery, pending } = account;
	const change = { password, recovery, pending };
	const known = await accountRevision(accountId);
	const revision = await changeKeys(userKey, known, change);
	await withItemsLock(() => storeAccount(accountId, there, change, revision));
	const next = {
		...move,
		account: print,
		revision: nextRevision(move, known, revision),
	};
	await moveItem.setValue(next);
	return next;
}

// Raises the revision of the keys. Another device which cancels its own move to
// the same account then sees that somebody relies on what is there. False:
// the keys have changed meanwhile.
async function claim(move: Sending): Promise<boolean> {
	const { accountId } = move;
	const { records } = await createReplicaStore().read();
	const there = records.get(ACCOUNT + accountId) as unknown as AccountRecord;
	// Somebody has not written down their recovery key yet
	if (there.pending !== undefined) return true;
	try {
		const known = await accountRevision(accountId);
		const revision = await clearPending(known);
		await withItemsLock(() => storeAccount(accountId, there, {}, revision));
		await moveItem.setValue({
			...move,
			revision: nextRevision(move, known, revision),
		});
		return true;
	} catch (error) {
		if (error instanceof ApiError && ['S-CF', 'K-NF'].includes(error.code))
			return false;
		throw error;
	}
}

function checkResult(result: SyncResult, own: Own): void {
	const lost = result.lostVaults
		.map((id) => VAULT + id)
		.filter((key) => own.data.has(key));
	if (lost.length > 0) throw new MoveError('deletedVaults', lost);
	const refused = [...result.refused];
	if (refused.length === 0) return;
	const having = (code: string) =>
		refused.filter(([, other]) => other === code).map(([key]) => key);
	const full = having('S-FL');
	if (full.length > 0) throw new MoveError('accountFull', full);
	const taken = having('EX');
	if (taken.length > 0) throw new MoveError('taken', taken);
	throw new MoveError(
		'refused',
		refused.map(([key]) => key)
	);
}

// Whether an entry which looks different on the server is as good as this one:
// changed by another device or merged, and not damaged
async function opensToo(
	key: string,
	mine: StoredRecord,
	{ records }: Replica,
	own: Own,
	{ userKey }: Opened
): Promise<boolean> {
	const open = async (record: StoredRecord, vaults: typeof records) => {
		if (key.startsWith(VAULT)) {
			const id = key.slice(VAULT.length);
			return openVault(id, record as VaultRecord, userKey);
		}
		const vault = vaults.get(VAULT + record.v) as VaultRecord;
		const { key: vaultKey } = await openVault(record.v!, vault, userKey);
		return openItem(key.slice(ITEM.length), record as ItemRecord, vaultKey);
	};
	return open(records.get(key)!, records).then(
		() => true,
		// One which was damaged before is no reason to stop
		() =>
			open(mine, own.data).then(
				() => false,
				() => true
			)
	);
}

// The last look, under the locks: only if nothing has changed at the source and
// the server has exactly what the copy has, the place changes. False: it goes
// round once more.
async function finish(
	move: Sending,
	there: Replica,
	opened: Opened
): Promise<{ otherSecret: boolean } | null> {
	const { accountId, from, owner } = move;
	return withVaultLock(() =>
		withItemsLock(async () => {
			const own = await readSource(move);
			const now = await createReplicaStore().read();
			if (now.marks.size > 0) return null;
			if (!plan(now, own.data, await readTaken()).isDone) return null;
			const isSame =
				[...now.records.values()].filter(Boolean).length ===
					there.records.size &&
				[...there.records].every(([key, record]) => {
					const mine = now.records.get(key);
					if (!mine || !record) return false;
					return key.startsWith(ACCOUNT)
						? accountPrint(mine as never) ===
								accountPrint(record as never)
						: same(mine, record);
				});
			if (!isSame) return null;
			for (const [key, mine] of own.data) {
				const arrived = there.records.get(key);
				if (!arrived) return null;
				if (same(mine, arrived)) continue;
				if (!(await opensToo(key, mine, there, own, opened)))
					throw new MoveError('differs', [key]);
			}
			const account = there.records.get(ACCOUNT + accountId);
			if (!account) return null;
			const otherSecret =
				accountPrint(account as never) !== accountPrint(own.account);
			const status: SyncStatus = { owner, syncedAt: Date.now() };
			// All in one write: there is no moment with half of it
			await browser.storage.local.set({
				savingMethod: 'server',
				'srv:status': status,
				[MOVE]: null,
				[TAKEN]: null,
				// Another password counts on the server, which may never have been
				// entered here: until it has opened, this one opens too
				[beforeKey(accountId)]: otherSecret ? own.account : null,
			});
			// What stays behind shows in the settings
			await removeSource(from, accountId, own).catch(report);
			await browser.storage.local
				.remove([
					MOVE,
					TAKEN,
					...(otherSecret ? [] : [beforeKey(accountId)]),
				])
				.catch(report);
			return { otherSecret };
		})
	);
}

// Only what is still as it was moved: anything else came from another device
async function removeSource(
	from: Source,
	accountId: string,
	{ data, account }: Own
): Promise<void> {
	const area: StorageArea = areaOf(from);
	const now = new Map(
		Object.entries(await area.get([ACCOUNT + accountId, ...data.keys()]))
	);
	const isSame = ([key, record]: [string, StoredRecord]) => {
		const stored = now.get(key) as StoredRecord | undefined;
		return !!stored && same(stored, record);
	};
	const stored = now.get(ACCOUNT + accountId) as AccountRecord | undefined;
	await area.remove([
		...[...data].filter(isSame).map(([key]) => key),
		...(stored && accountPrint(stored) === accountPrint(account)
			? [ACCOUNT + accountId]
			: []),
	]);
}

// Moves the open account to the server of the login, or goes on with it.
// `signal`: the user has cancelled; `cancelMove` follows. Else whatever it throws
// leaves the source in use, and the next call goes on. `otherSecret`: the server
// had the account already, with another password or recovery key, which counts now.
export async function moveToServer(
	opened: Opened,
	signal: AbortSignal,
	onProgress: (progress: MoveProgress) => void = () => {}
): Promise<{ otherSecret: boolean }> {
	return navigator.locks.request(
		'wirelock-sync',
		{ ifAvailable: true },
		(lock) => {
			if (!lock) throw new MoveError('running');
			return moveLocked(opened, signal, onProgress);
		}
	);
}

async function begin(
	{ accountId, userKey }: Opened,
	login: Login & { token: string },
	signal: AbortSignal
): Promise<Sending> {
	const owner = ownerOf(login);
	const known = await moveItem.getValue();
	if (known?.step === 'undo') throw new MoveError('running');
	if (known?.step === 'send') {
		if (known.accountId !== accountId) throw new MoveError('gone');
		if (known.owner !== owner) throw new MoveError('otherLogin');
		checkLimits(await readSource(known));
		return known;
	}
	const from = await storedMethod();
	if (from === 'server') throw new MoveError('gone');
	const { origin } = login;
	const move: Sending = { step: 'send', accountId, owner, origin, from };
	checkLimits(await readSource(move));
	const { records } = await createReplicaStore().read();
	if (records.size > 0) throw new MoveError('leftover');
	const there = await patiently(() => readKeys(login), signal);
	if (
		there &&
		(there.accountId !== accountId ||
			there.record.publicKey !== userKey.publicKey)
	)
		throw new MoveError('otherVault');
	await moveItem.setValue(move);
	return move;
}

async function moveLocked(
	opened: Opened,
	signal: AbortSignal,
	onProgress: (progress: MoveProgress) => void
): Promise<{ otherSecret: boolean }> {
	const { accountId } = opened;
	const progress: MoveProgress = { step: 'connect', done: 0, total: 0 };
	const show = (next: Partial<MoveProgress>) =>
		onProgress(Object.assign(progress, next));
	show({});
	const login = await currentLogin();
	let move = await begin(opened, login, signal);
	const server = connect(login, signal);
	const sending = {
		...server,
		changes: async (request: Parameters<Server['changes']>[0]) => {
			const results = await server.changes(request);
			const taken = results.filter(
				({ ok }, i) => ok && request.changes.at(i)!.kind === 'item'
			);
			show({
				done: Math.min(progress.total, progress.done + taken.length),
			});
			return results;
		},
	};
	let isClaimed = false;
	for (let round = 1; round <= MAX_ROUNDS; round++) {
		signal.throwIfAborted();
		const store = createReplicaStore();
		if (!(await store.read()).records.has(ACCOUNT + accountId))
			move = await ensureKeys(move, login, opened.userKey, signal);
		show({ step: 'send', ...(await readProgress(move)) });
		const result = await syncOnce(sending, store);
		if (result.reset) {
			await forgetMove();
			throw new MoveError('reset');
		}
		if (result.keys === 'other') {
			await forgetMove();
			throw new MoveError('otherVault');
		}
		if (result.keys) {
			// An older state of the server. The source has everything, so it
			// begins anew with what is there now.
			await withVaultLock(() => withItemsLock(removeCopy));
			continue;
		}
		await mergeAll(store, opened);

		let own!: Own;
		let isDone = false;
		await store.update(async (now) => {
			own = await readSource(move);
			const taken = await readTaken();
			// Deleted here, but another device has changed something in it: it
			// stays
			for (const id of result.toConfirm) {
				const vault = taken.get(VAULT + id);
				if (vault)
					taken.set(VAULT + id, {
						...vault,
						by: [...vault.by, 'kept'],
					});
			}
			const next = plan(now, own.data, taken);
			({ isDone } = next);
			return {
				patch: next.patch,
				extra: { [TAKEN]: Object.fromEntries(next.taken) },
			};
		});
		if (!isDone) {
			checkLimits(own);
			continue;
		}
		checkResult(result, own);
		const { marks } = await store.read();
		const open = [...marks].filter(([, { theirs }]) => theirs);
		if (open.length > 0)
			throw new MoveError(
				'conflicts',
				open.map(([key]) => key)
			);
		if (marks.size > 0) continue;

		signal.throwIfAborted();
		move = await sendAccount(move, opened);
		if (!isClaimed) {
			isClaimed = await patiently(() => claim(move), signal);
			if (!isClaimed) continue;
			move = (await moveItem.getValue()) as Sending;
		}
		show({ step: 'check', done: 0 });
		const there = await fetchAll(server, (entries) =>
			show({ done: Math.min(progress.total, progress.done + entries) })
		);
		signal.throwIfAborted();
		show({ step: 'finish', done: progress.total });
		const done = await finish(move, there, opened);
		if (done) return done;
	}
	throw new MoveError('restless');
}

// What only the user can merge, to be shown and closed with `closeMerge`
export async function openConflicts(opened: Opened): Promise<OpenMerge[]> {
	const now = await createReplicaStore().read();
	const open = await Promise.all(
		[...now.marks]
			.filter(([, { theirs }]) => theirs)
			.map(([key]) => openMerge(now, key, opened))
	);
	return open.filter((merge) => merge !== null);
}

// ---- Cancelling -----------------------------------------------------------

// Takes back what this move has brought to the server, and nothing else. `kept`:
// something of it stays there, because another device has changed it or uses the
// account by now. It can be repeated after any error. The source is in use all
// the time.
export async function cancelMove(): Promise<'removed' | 'kept'> {
	return withSyncLock(async () => {
		const move = await moveItem.getValue();
		if (!move || move.step === 'erase') return 'removed';
		const taken = await readTaken();
		// Nothing was sent
		const result =
			!move.created && taken.size === 0
				? 'removed'
				: await undo({ ...move, step: 'undo' }, taken);
		await forgetMove();
		return result;
	});
}

async function undo(
	move: Sending,
	taken: TakenMap
): Promise<'removed' | 'kept'> {
	await moveItem.setValue(move);
	const { accountId, created } = move;
	const login = await currentLogin();
	if (ownerOf(login) !== move.owner) throw new MoveError('otherLogin');
	const server = connect(login);
	const isOurs = (key: string, record: StoredRecord | null) => {
		const { by = [], isNew } = taken.get(key) ?? {};
		return !!record && (created || !!isNew) && by.includes(printOf(record));
	};
	const isBrought = (key: string, record: StoredRecord | null) =>
		key.startsWith(ACCOUNT)
			? created && accountPrint(record as never) === move.account
			: isOurs(key, record);
	for (let attempt = 1; attempt <= 3; attempt++) {
		const keys = await patiently(() => readKeys(login));
		// Deleted meanwhile, or it never arrived
		if (keys?.accountId !== accountId) return 'removed';
		// Without a revision the answer to its creation was lost
		if (move.revision !== undefined && keys.revision !== move.revision)
			return 'kept';
		// If the vaults are gone here, what is there may be all there is
		const isHere = await readSource(move).then(
			() => true,
			() => false
		);
		if (!isHere) return 'kept';
		const there = await fetchAll(server);
		const records = [...there.records];
		if (created && isAllBrought(records)) {
			try {
				await deleteKeys(seenAccount(accountId, there));
				return 'removed';
			} catch (error) {
				if (error instanceof ApiError && error.code === 'S-CF')
					continue;
				throw error;
			}
		}
		const changes = removals(there, isOurs);
		if (changes.length === 0) return created ? 'kept' : 'removed';
		const epochs = Object.fromEntries(
			[...there.vaults].map(([id, { epoch }]) => [id, epoch])
		);
		for (let i = 0; i < changes.length; i += MAX_CHANGES)
			await server.changes({
				epochs,
				changes: changes.slice(i, i + MAX_CHANGES),
			});
	}
	return 'kept';

	// The vaults came with the account, before they were taken
	function isAllBrought(records: [string, StoredRecord | null][]) {
		return records.every(([key, record]) => isBrought(key, record));
	}
}

// Every one names what the server has now, which refuses if it has changed since
function removals(
	{ records, revisions, vaults }: Replica,
	isOurs: (key: string, record: StoredRecord | null) => boolean
): Change[] {
	const revision = (key: string) => revisions.get(key) ?? 0;
	const used = new Set<string | undefined>();
	for (const [key, record] of records)
		if (key.startsWith(ITEM) && !isOurs(key, record)) used.add(record?.v);
	const gone = [...records].flatMap(([key, record]) => {
		const id = key.slice(VAULT.length);
		return key.startsWith(VAULT) && isOurs(key, record) && !used.has(id)
			? [id]
			: [];
	});
	return [
		...[...records]
			.filter(
				([key, record]) =>
					key.startsWith(ITEM) &&
					isOurs(key, record) &&
					!gone.includes(record!.v!)
			)
			.map(([key]) => ({
				kind: 'deleteItem' as const,
				id: key.slice(ITEM.length),
				revision: revision(key),
			})),
		...gone.map((id) => ({
			kind: 'deleteVault' as const,
			id,
			revision: revision(VAULT + id),
			seq: vaults.get(id)!.seq,
		})),
	];
}

// ---- Away from the server -------------------------------------------------

// What to store with the change of the place, so that `eraseServer` can follow.
// Call inside the sync lock, right after a sync.
export async function eraseLater(
	accountId: string
): Promise<{ [MOVE]: ServerMove }> {
	const { origin, email } = await currentLogin();
	const now = await createReplicaStore().read();
	return {
		[MOVE]: {
			step: 'erase',
			accountId,
			origin,
			owner: ownerOf({ origin, email }),
			...seenAccount(accountId, now),
		},
	};
}

// Deletes the account on the server after a move away from it, and only as it was
// when the vaults left: `changed` if another device has written since. Its entries
// are nowhere else.
export async function eraseServer(): Promise<void> {
	await withSyncLock(async () => {
		const move = await moveItem.getValue();
		if (move?.step !== 'erase') return;
		const login = await currentLogin();
		if (ownerOf(login) !== move.owner) throw new MoveError('otherLogin');
		const { accountId, revision, vaults } = move;
		const there = await readKeys(login);
		// Else it is gone already, and whatever is there is not ours
		if (there?.accountId === accountId)
			await deleteKeys({ revision, vaults }).catch((error: unknown) => {
				if (error instanceof ApiError && error.code === 'S-CF')
					throw new MoveError('changed');
				throw error;
			});
		await forgetMove();
	});
}
