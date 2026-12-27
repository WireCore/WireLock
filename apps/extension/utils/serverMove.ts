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
	type Replica,
	type ReplicaStore,
	type StoredRecord,
	type SyncResult,
} from '@wirelock/client';
import {
	isEnvelope,
	openItem,
	openVault,
	type AccountRecord,
	type ItemRecord,
	type VaultRecord,
} from '@wirelock/core';
import { storage } from 'wxt/utils/storage';
import type { Opened } from '../composables/useAuth';
import type { SavingMethod } from '../types/items';
import { mergeAll } from './afterSync';
import {
	TAKEN,
	accountPrint,
	plan,
	printOf,
	readTaken,
	same,
	type Taken,
	type TakenMap,
} from './movePlan';
import {
	ACCOUNT,
	ITEM,
	VAULT,
	isShared,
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
	ownerOf,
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
import { withSyncLock, type SyncStatus } from './syncRunner';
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
	// To show it, if `owner` has the id of a person of WireCloud
	email?: string;
} & (
	| {
			// `undo`: the user has cancelled it, and what arrived has to go
			step: 'send' | 'undo';
			from: Source;
			// It has tried to make the account: the server had none
			created?: true;
			// It has made it, and nobody else has used it before. As long as
			// `revision` holds, what is missing here was deleted by the user.
			alone?: true;
			// The account as this move has sent it last, sealed
			account?: string;
			// Of the keys, as this move has left them: another one means that
			// another device uses the account
			revision?: number;
			// What an earlier move away has left there, see `erase`
			erase?: SeenAccount;
	  }
	// The vaults are at another place by now, and still on the server too
	| ({ step: 'erase' } & SeenAccount)
);
export type Sending = Extract<ServerMove, { from: Source }>;

// The login a move belongs to, as the user knows it
export const ownerName = ({ owner, origin, email }: ServerMove): string =>
	email === undefined ? owner : ownerOf({ origin, email });
const emailOf = ({ cloud, email }: Login) => (cloud ? { email } : {});

export const moveItem = storage.defineItem<ServerMove>('local:srv:move');

export type MoveCode =
	// Another window is at it
	| 'running'
	// The data of the last move away is still on another server
	| 'notErased'
	// A copy of the server lies here which belongs to no move
	| 'leftover'
	// More than an account may have
	| 'tooManyEntries'
	| 'tooManyVaults'
	| 'tooLarge'
	// `keys`: entries whose vault is missing or damaged
	| 'strays'
	// The login has the vault of another account
	| 'otherVault'
	// Its recovery key was shown on another device and not confirmed yet
	| 'unconfirmed'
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
// Pull, fill, send and check, and some changes made in between
const MAX_ROUNDS = 10;
const MAX_WAIT_SECONDS = 120;

// ---- The source -----------------------------------------------------------

interface Own {
	records: Records;
	account: AccountRecord;
	// Vaults and entries
	data: Map<string, StoredRecord>;
	// Entries of no vault which can be read: nobody knows whose they are
	strays: string[];
}

// The server takes no other one
const isVault = ({ key, name }: VaultRecord) =>
	isEnvelope(key, 'x25519a-hkdf-a256gcm') && isEnvelope(name, 'a256gcm');

// Call inside the items lock to rely on it
export async function readSource({
	from,
	accountId,
}: Pick<Sending, 'from' | 'accountId'>): Promise<Own> {
	if ((await storedMethod()) !== from) throw new MoveError('gone');
	const all = await areaOf(from).get(null);
	const records = parseRecords(all);
	const account = records.accounts.get(accountId);
	if (!account) throw new MoveError('gone');
	for (const [id, vault] of records.vaults)
		if (vault.account === accountId && !isVault(vault))
			records.vaults.delete(id);
	const strays = [...records.items]
		.filter(([, { v }]) => !records.vaults.has(v))
		.map(([id]) => ITEM + id);
	const data = new Map(
		keysOf(records, accountId)
			.filter((key) => !key.startsWith(ACCOUNT))
			.map((key) => [key, Reflect.get(all, key) as StoredRecord])
	);
	return { records, account, data, strays };
}

const entriesOf = (data: Iterable<string>) =>
	[...data].filter((key) => key.startsWith(ITEM));

// Whether all of it can go, and nothing would stay behind
function checkSource({ data, strays }: Own): void {
	if (strays.length > 0) throw new MoveError('strays', strays);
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
export async function patiently<T>(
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

// If another one comes, the move ends
export async function loginOf(
	owner: string
): Promise<Login & { token: string }> {
	const login = await currentLogin();
	if (ownerOf(login) !== owner) throw new MoveError('otherLogin');
	return login;
}

export function connect(login: Login, signal?: AbortSignal) {
	const owner = ownerOf(login);
	let used = '';
	const late = new AbortController();
	signal?.addEventListener('abort', () =>
		setTimeout(() => late.abort(), GRACE_MS)
	);
	const api = createApi(
		login.origin,
		async () => (used = (await loginOf(owner)).token),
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
export async function fetchAll(
	server: Server,
	onPage: (entries: number) => void = () => {}
): Promise<Replica> {
	const now: Replica = {
		records: new Map(),
		revisions: new Map(),
		marks: new Map(),
		vaults: new Map(),
		orgs: [],
		kept: new Map(),
		sealed: [],
		unmoved: [],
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
			write(now.kept, patch.kept);
			now.orgs = patch.orgs ?? now.orgs;
			now.sealed = patch.sealed ?? now.sealed;
			now.unmoved = patch.unmoved ?? now.unmoved;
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

// Without the vaults of organisations, which stay when the account goes
export const seenAccount = (
	accountId: string,
	{ records, revisions, vaults }: Replica
): SeenAccount => ({
	revision: revisions.get(ACCOUNT + accountId) ?? 0,
	vaults: Object.fromEntries(
		[...vaults].filter(([id]) => !isShared(records.get(VAULT + id)))
	),
});

// ---- To the server --------------------------------------------------------

// Drops what this device keeps of the move. The server is not asked. `note`:
// what is left to do then.
export const forgetMove = (note?: ServerMove): Promise<void> =>
	withVaultLock(() =>
		withItemsLock(async () => {
			const move = await moveItem.getValue();
			if (!move) return;
			// Without the copy, the next try begins from the start
			if ((await storedMethod()) !== 'server') await removeCopy();
			if (note) await moveItem.setValue(note);
			else await moveItem.removeValue();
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

// The account on the server, made by this move if there is none
async function ensureKeys(
	move: Sending,
	{ publicKey }: Opened['userKey'],
	signal?: AbortSignal
): Promise<Sending> {
	const { accountId, owner } = move;
	const save = async (next: Sending) => {
		await moveItem.setValue(next);
		return next;
	};
	for (let attempt = 1; ; attempt++) {
		const there = await patiently(
			async () => readKeys(await loginOf(owner)),
			signal
		);
		if (there) {
			if (
				there.accountId !== accountId ||
				there.record.publicKey !== publicKey
			) {
				await forgetMove();
				throw new MoveError('otherVault');
			}
			// Known before: an older state of the server keeps differing
			const { revision = there.revision, alone, ...rest } = move;
			return save({
				...rest,
				revision,
				...(alone && revision === there.revision && { alone }),
			});
		}
		if (attempt > 2) throw new MoveError('restless');
		const { account, records } = await readSource(move);
		const vaults = new Map(
			[...records.vaults].filter(([, v]) => v.account === accountId)
		);
		// Before the request: its answer can be lost
		move = { ...move, created: true, account: accountPrint(account) };
		// Whatever was left there is gone
		delete move.erase;
		const taken = [...vaults].map(([id, vault]) => [
			VAULT + id,
			{ by: [printOf(vault)], isNew: true },
		]);
		await browser.storage.local.set({
			[MOVE]: move,
			[TAKEN]: Object.fromEntries(taken) as Record<string, Taken>,
		});
		try {
			const revision = await patiently(
				async () =>
					createKeys(
						accountId,
						account,
						vaults,
						await loginOf(owner),
						true
					),
				signal
			);
			// Another device may have used one which the server has lost since
			if (move.revision !== undefined) return save(move);
			return save({ ...move, revision, alone: true });
		} catch (error) {
			const code = error instanceof ApiError ? error.code : '';
			// Another device was faster, which the next look tells
			if (code === 'K-EX') continue;
			if (code !== 'V-IP') throw error;
			await forgetMove();
			throw new MoveError('taken');
		}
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
	const login = await loginOf(move.owner);
	const revision = await changeKeys(userKey, known, change, login);
	await withItemsLock(() => storeAccount(accountId, there, change, revision));
	const next = {
		...move,
		account: print,
		revision: nextRevision(move, known, revision),
	};
	await moveItem.setValue(next);
	return next;
}

// Whether what is missing at the source goes on the server too
const mayRemove = (
	{ alone, revision, accountId }: Sending,
	{ revisions }: Replica
) => !!alone && revisions.get(ACCOUNT + accountId) === revision;

// `claim` cannot raise the revision while a recovery key waits to be confirmed,
// so another device could delete what this move brings
function checkConfirmed(move: Sending, there: Replica): void {
	const account = there.records.get(ACCOUNT + move.accountId) as
		AccountRecord | null | undefined;
	if (account?.pending !== undefined && !mayRemove(move, there))
		throw new MoveError('unconfirmed');
}

// Raises the revision of the keys. Another device which cancels its own move to
// the same account then sees that somebody relies on what is there. False:
// the keys have changed meanwhile.
async function claim(move: Sending): Promise<boolean> {
	const { accountId } = move;
	const { records } = await createReplicaStore().read();
	const there = records.get(ACCOUNT + accountId) as unknown as AccountRecord;
	// Clearing it would hide that key from its owner. Nobody else is there:
	// `checkConfirmed`.
	if (there.pending !== undefined) return true;
	try {
		const known = await accountRevision(accountId);
		const login = await loginOf(move.owner);
		const revision = await clearPending(known, login);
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
	opened: Opened,
	signal: AbortSignal
): Promise<{ otherSecret: boolean } | null> {
	const { accountId, from, owner } = move;
	return withVaultLock(() =>
		withItemsLock(async () => {
			const own = await readSource(move);
			checkSource(own);
			checkConfirmed(move, there);
			const now = await createReplicaStore().read();
			if (now.marks.size > 0) return null;
			const taken = await readTaken();
			if (!plan(now, own.data, taken, mayRemove(move, now)).isDone)
				return null;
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
			signal.throwIfAborted();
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

// Only what is still as it was moved: anything else came from another device. The
// account first: in the browser cloud a part of a removal can arrive before the
// rest, and without an account nobody takes what is missing for deleted.
async function removeSource(
	from: Source,
	accountId: string,
	{ data, account }: Own
): Promise<void> {
	const area: StorageArea = areaOf(from);
	const key = ACCOUNT + accountId;
	const now = new Map(Object.entries(await area.get([key, ...data.keys()])));
	const stored = now.get(key) as AccountRecord | undefined;
	if (stored) {
		if (accountPrint(stored) !== accountPrint(account)) return;
		await area.remove([key]);
	}
	const isSame = ([key, record]: [string, StoredRecord]) => {
		const stored = now.get(key) as StoredRecord | undefined;
		return !!stored && same(stored, record);
	};
	await area.remove([...data].filter(isSame).map(([key]) => key));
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

async function begin({ accountId }: Opened, login: Login): Promise<Sending> {
	const owner = ownerOf(login);
	const known = await moveItem.getValue();
	if (known?.step === 'undo') throw new MoveError('running');
	if (known?.step === 'send') {
		if (known.accountId !== accountId) throw new MoveError('gone');
		if (known.owner !== owner) throw new MoveError('otherLogin');
		checkSource(await readSource(known));
		return known;
	}
	if (known && (known.owner !== owner || known.accountId !== accountId))
		throw new MoveError('notErased');
	const from = await storedMethod();
	if (from === 'server') throw new MoveError('gone');
	const { origin } = login;
	const move: Sending = {
		step: 'send',
		accountId,
		owner,
		origin,
		...emailOf(login),
		from,
		...(known?.step === 'erase' && {
			erase: { revision: known.revision, vaults: known.vaults },
		}),
	};
	checkSource(await readSource(move));
	const { records } = await createReplicaStore().read();
	if (records.size > 0) throw new MoveError('leftover');
	await moveItem.setValue(move);
	return move;
}

// Makes the prints of these differ from what is there. They still tell what this
// move has brought.
const withPrint = (taken: TakenMap, print: string, keys?: string[]) =>
	Object.fromEntries(
		[...taken].map(([key, value]) => [
			key,
			(keys?.includes(key) ?? true)
				? { ...value, by: [...value.by, print] }
				: value,
		])
	);

// Brings the copy to what is at the source now. `kept`: ids of vaults deleted
// here in which another device has changed something, so they stay.
async function fill(
	store: ReturnType<typeof createReplicaStore>,
	move: Sending,
	kept: string[],
	isAlone = true
): Promise<{ own: Own; isDone: boolean }> {
	let own!: Own;
	let isDone = false;
	await store.update(async (now) => {
		own = await readSource(move);
		checkSource(own);
		const taken = withPrint(
			await readTaken(),
			'kept',
			kept.map((id) => VAULT + id)
		);
		const next = plan(
			now,
			own.data,
			new Map(Object.entries(taken)),
			isAlone && mayRemove(move, now)
		);
		({ isDone } = next);
		return {
			patch: next.patch,
			extra: { [TAKEN]: Object.fromEntries(next.taken) },
		};
	});
	return { own, isDone };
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
	let move = await begin(opened, login);
	const server = connect(login, signal);
	let store = createReplicaStore();
	const sending = {
		...server,
		changes: async (request: Parameters<Server['changes']>[0]) => {
			checkConfirmed(move, await store.read());
			const isRemoval = request.changes.some(({ kind }) =>
				['deleteItem', 'deleteVault'].includes(kind)
			);
			const results = await server.changes({
				...request,
				// Not once another device uses the account
				...(isRemoval && { keys: move.revision }),
			});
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
		store = createReplicaStore();
		if (!(await store.read()).records.has(ACCOUNT + accountId))
			move = await ensureKeys(move, opened.userKey, signal);
		show({ step: 'send', ...(await readProgress(move)) });
		const result = await syncOnce(sending, store).catch(
			(error: unknown) => {
				if (error instanceof ApiError && error.code === 'S-CF')
					return null;
				throw error;
			}
		);
		if (!result) {
			// Another device has come between, and nothing was removed
			await fill(store, move, [], false);
			continue;
		}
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
			await withVaultLock(() =>
				withItemsLock(async () => {
					await browser.storage.local.set({
						[TAKEN]: withPrint(await readTaken(), 'older'),
					});
					await removeCopy([TAKEN]);
				})
			);
			continue;
		}
		await mergeAll(store, opened);

		const { own, isDone } = await fill(store, move, result.toConfirm);
		if (!isDone) continue;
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
		checkConfirmed(move, await store.read());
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
		const done = await finish(move, there, opened, signal);
		if (done) return done;
	}
	throw new MoveError('restless');
}

// ---- Away from the server -------------------------------------------------

// What to store with the change of the place, so that `eraseServer` can follow.
// Call inside the sync lock, right after a sync.
export async function eraseLater(
	accountId: string
): Promise<{ [MOVE]: ServerMove }> {
	const login = await currentLogin();
	const now = await createReplicaStore().read();
	return {
		[MOVE]: {
			step: 'erase',
			accountId,
			origin: login.origin,
			owner: ownerOf(login),
			...emailOf(login),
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
		const login = await loginOf(move.owner);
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
