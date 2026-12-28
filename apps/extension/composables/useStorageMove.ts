import { ref, shallowRef } from 'vue';
import {
	ApiError,
	type Mark,
	type Replica,
	type StoredRecord,
} from '@wirelock/client';
import {
	openVaultKey,
	toBase64Url,
	wrapVaultKey,
	type UserKey,
} from '@wirelock/core';
import type { SavingMethod } from '../types/items';
import {
	decided,
	mergeAll,
	openMerge,
	resolve,
	sortMerges,
} from '../utils/afterSync';
import { cancelMove } from '../utils/cancelMove';
import { readOldKeys } from '../utils/oldKeys';
import { dropPasskeys } from '../utils/passkey';
import {
	ACCOUNT,
	ITEM,
	VAULT,
	StorageError,
	accountIdsIn,
	isShared,
	keysOf,
	parseRecords,
	readRecords,
	writeRecords,
	type Records,
} from '../utils/records';
import { report } from '../utils/report';
import { loginItem } from '../utils/server';
import {
	copyAccountId,
	createReplicaStore,
	markKey,
	readBefore,
	readPending,
	removeCopy,
} from '../utils/serverArea';
import {
	eraseLater,
	eraseServer,
	forgetMove,
	moveItem,
	moveToServer,
	type MoveProgress,
	type ServerMove,
	type Source,
} from '../utils/serverMove';
import {
	askForSync,
	statusItem,
	syncLocked,
	withSyncLock,
} from '../utils/syncRunner';
import {
	areaOf,
	isVaultData,
	savingMethodItem,
	storedMethod,
	withItemsLock,
	withVaultLock,
} from '../utils/vault';
import { useApp } from './useApp';
import { useAuth, type Opened } from './useAuth';
import type { ConflictSource } from './useConflicts';
import {
	LossError,
	covers,
	knownLosses,
	useServer,
	type Losses,
} from './useServer';

type Data = Record<string, unknown>;

// Of a vault in an area which is not synced with the server
const NO_STATE = { seq: 0, epoch: '' };

// Without the vaults of organisations: they exist only on their server
async function vaultData(method: SavingMethod): Promise<Data> {
	const all = await areaOf(method).get(null);
	return Object.fromEntries(
		Object.entries(all).filter(
			([key, record]) => isVaultData(key) && !isShared(record)
		)
	);
}

// A browser may return the fields of a record in another order
const canonical = (value: unknown) =>
	JSON.stringify(value, (_, part: unknown) =>
		typeof part === 'object' && part !== null && !Array.isArray(part)
			? Object.fromEntries(
					Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1))
				)
			: part
	);

// Elsewhere nothing knows the key from before a recovery: what is still sealed to it goes with
// the one of today, once the old secret was entered. `target`: an earlier try may have left
// it there.
async function withNewKey(
	data: Data,
	target: Data,
	opened: Opened
): Promise<Data> {
	const { accountId, userKey } = opened;
	const { vaults } = parseRecords(data);
	const there = parseRecords(target).vaults;
	const waiting = [...vaults].filter(
		([, vault]) => vault.account === accountId && vault.sealed !== undefined
	);
	if (waiting.length === 0) return data;
	const old = await readOldKeys(opened);
	const isOpen = new Set<number>();
	const next = await Promise.all(
		waiting.map(async ([id, { sealed, ...vault }]) => {
			const rawOf = (key: string, pair: UserKey) =>
				openVaultKey(
					id,
					{ from: pair.publicKey, key, version: 1 },
					pair
				).then(
					({ raw }) => raw,
					() => null
				);
			let raw: Awaited<ReturnType<typeof rawOf>> = null;
			for (const { keyId, key } of old)
				if (keyId === sealed) raw ??= await rawOf(vault.key, key);
			// Damaged, if the old key opens others
			if (!raw) return [VAULT + id, vault] as const;
			isOpen.add(sealed!);
			const left = there.get(id)?.key;
			const same = left && (await rawOf(left, userKey));
			const key =
				same && toBase64Url(same) === toBase64Url(raw)
					? left
					: await wrapVaultKey(
							id,
							1,
							raw,
							userKey,
							userKey.publicKey
						);
			return [VAULT + id, { ...vault, key }] as const;
		})
	);
	if (waiting.some(([, { sealed }]) => !isOpen.has(sealed!)))
		throw new StorageError('sealed');
	return { ...data, ...Object.fromEntries(next) };
}

// The keys which the area still holds exactly as `data` has them
async function asWritten(method: SavingMethod, data: Data): Promise<string[]> {
	const keys = Object.keys(data);
	const now = new Map(Object.entries(await areaOf(method).get(keys)));
	return Object.entries(data)
		.filter(([key, value]) => canonical(now.get(key)) === canonical(value))
		.map(([key]) => key);
}

// What the user has chosen for a record with two versions, and what to write for
// it. It counts as long as both are still these.
interface Settled {
	mine: unknown;
	theirs: unknown;
	writes: Map<string, StoredRecord>;
}
// `settled`: by key, only on this page
export type CopySource = ConflictSource & { settled: Map<string, Settled> };

const isSame = (a: unknown, b: unknown) => canonical(a) === canonical(b);

const isSettled = (
	{ mine, theirs, writes }: Settled,
	key: string,
	here: Map<string, unknown>,
	there: Map<string, unknown>
) =>
	isSame(here.get(key), mine) &&
	isSame(there.get(key), theirs) &&
	[...writes.keys()].every(
		(other) => other === key || !(here.has(other) || there.has(other))
	);

// Whether the two versions of a record of `accountId` can be laid side by side.
// Not with other secrets, another key, or a record which names somebody else.
function canChoose(
	key: string,
	here: Records,
	there: Records,
	accountId: string
): boolean {
	if (key.startsWith(VAULT)) {
		const id = key.slice(VAULT.length);
		const [mine, theirs] = [here.vaults.get(id), there.vaults.get(id)];
		return (
			!!theirs &&
			mine?.account === theirs.account &&
			mine.key === theirs.key
		);
	}
	const vault = there.items.get(key.slice(ITEM.length))?.v ?? '';
	const owners = [here, there].map(
		({ vaults }) => vaults.get(vault)?.account
	);
	return (
		key.startsWith(ITEM) &&
		owners.some((owner) => owner !== undefined) &&
		owners.every((owner) => (owner ?? accountId) === accountId)
	);
}

// Once per page: a move to or from the server which is not finished
const _open = shallowRef<ServerMove | null>(null);
// This page is at it
const _isMoving = ref(false);
let isWatching = false;
function watchMove() {
	if (isWatching) return;
	isWatching = true;
	moveItem.watch((move) => (_open.value = move));
	moveItem
		.getValue()
		.then((move) => (_open.value = move))
		.catch(report);
}

export function useStorageMove() {
	const auth = useAuth();
	const { follow } = useApp();
	const { signOut } = useServer();
	watchMove();

	// False if there is nothing to move and nothing to switch to. `also` is
	// stored with the new place, in one write.
	async function move(
		method: Source,
		settled: CopySource['settled'] = new Map(),
		also: Data = {}
	): Promise<boolean> {
		const current = await storedMethod();
		if (method === current) return false;
		const target = await vaultData(method);
		const all = await vaultData(current);
		const source =
			current === 'server'
				? await withNewKey(all, target, opened())
				: all;
		const from = parseRecords(source);
		const to = parseRecords(target);

		if (from.accounts.size === 0) {
			if (to.accounts.size === 0) return false;
			await savingMethodItem.setValue(method);
			return true;
		}
		const accountId = auth.accountId.value;
		if (!accountId || !from.accounts.has(accountId))
			throw new StorageError('locked');
		// Whatever names another account stays, readable or not: it may belong to
		// another device
		const own = keysOf(from, accountId);
		const differs = (key: string) =>
			key in target &&
			canonical(Reflect.get(target, key)) !==
				canonical(Reflect.get(source, key));
		// The same account at the target is a copy left by an interrupted move;
		// other accounts there stay as they are. Nobody can tell which of two
		// versions is the newer one, so the user chooses.
		const [here, there] = [source, target].map(
			(data) => new Map(Object.entries(data))
		);
		const open: string[] = [];
		const chosen = new Map<string, StoredRecord>();
		for (const key of own.filter(differs)) {
			const choice = settled.get(key);
			if (choice && isSettled(choice, key, here, there))
				for (const write of choice.writes) chosen.set(...write);
			else open.push(key);
		}
		if (open.length > 0)
			throw new StorageError(
				open.every((key) => canChoose(key, from, to, accountId))
					? 'conflicts'
					: 'occupied'
			);
		// So may these. The cloud keeps them for it, this device takes a copy.
		// One which the target has in another version stays where it is.
		const orphans = [...from.items]
			.filter(
				([, item]) =>
					!from.vaults.has(item.v) &&
					// Not into a vault which the target knows as another's
					(to.vaults.get(item.v)?.account ?? accountId) === accountId
			)
			.map(([id]) => ITEM + id)
			.filter((key) => !differs(key));
		const keys = new Set([...own, ...orphans]);
		const moving = Object.entries(source).filter(([key]) => keys.has(key));
		const wanted = new Map([...moving, ...chosen]);
		const writes = Object.fromEntries(
			[...wanted].filter(([key, value]) => !isSame(there.get(key), value))
		);
		try {
			await writeRecords(method, writes);
			const written = await asWritten(method, Object.fromEntries(wanted));
			if (written.length !== wanted.size)
				throw new StorageError('differs');
			// Other pages switch over before the source disappears
			await browser.storage.local.set({ savingMethod: method, ...also });
		} catch (error) {
			// Only what is still as written: anything else may come from another
			// device
			await asWritten(method, writes)
				.then(async (written) => {
					const isNew = (key: string) => !there.has(key);
					// First, as the others may need the room
					await writeRecords(method, {}, written.filter(isNew));
					await writeRecords(
						method,
						Object.fromEntries(
							written
								.filter((key) => !isNew(key))
								.map((key) => [key, there.get(key)])
						)
					);
				})
				.catch(report);
			throw error;
		}
		// The move is done; what stays behind shows in the settings. So does what
		// another device has changed since it was read.
		if (current === 'server') {
			// Not `remove`: that would only mark it all as deleted
			await removeCopy()
				.then(() => statusItem.removeValue())
				.catch(report);
			return true;
		}
		const copied = current === 'browsercloud' ? new Set(own) : keys;
		await asWritten(
			current,
			Object.fromEntries(moving.filter(([key]) => copied.has(key)))
		)
			.then((unchanged) => areaOf(current).remove(unchanged))
			.catch(report);
		return true;
	}

	// Between this browser and its cloud. No save may happen between reading the
	// source and removing it. `source`: from `copyConflicts`, with the choices.
	async function changeMethod(
		method: Source,
		source?: CopySource
	): Promise<void> {
		const moved = await withVaultLock(() =>
			withItemsLock(async () => {
				const open = await moveItem.getValue();
				const isMoving = open && open.step !== 'erase';
				if (isMoving || (await storedMethod()) === 'server')
					throw new StorageError('moving');
				return move(method, source?.settled);
			})
		);
		if (moved) await follow(method);
	}

	const opened = () => {
		const { userKey, accountId } = auth;
		if (!userKey.value || !accountId.value)
			throw new StorageError('locked');
		return { userKey: userKey.value, accountId: accountId.value };
	};

	// For `useConflicts`: the entries of which the area `method` has another
	// version than the one in use. No earlier version is known. Nothing is written
	// before the move, which takes what was chosen.
	function copyConflicts(method: Source): CopySource {
		const settled: CopySource['settled'] = new Map();
		async function read() {
			const { accountId } = opened();
			const source = await vaultData(await storedMethod());
			const target = await vaultData(method);
			const [here, there] = [source, target].map(
				(data) =>
					new Map(Object.entries(data) as [string, StoredRecord][])
			);
			const records = new Map([...there, ...here]);
			const marks = new Map<string, Mark>();
			const [from, to] = [parseRecords(source), parseRecords(target)];
			for (const key of keysOf(from, accountId)) {
				const theirs = there.get(key);
				const choice = settled.get(key);
				if (
					theirs &&
					!isSame(here.get(key), theirs) &&
					!(choice && isSettled(choice, key, here, there)) &&
					canChoose(key, from, to, accountId)
				)
					marks.set(key, {
						revision: 0,
						base: null,
						theirs: { record: theirs, revision: 0 },
					});
			}
			const vaults = new Map(
				[...records.keys()]
					.filter((key) => key.startsWith(VAULT))
					.map((key) => [key.slice(VAULT.length), NO_STATE])
			);
			return {
				...{ records, marks, vaults, revisions: new Map() },
				...{ orgs: [], kept: new Map(), sealed: [], unmoved: [] },
			};
		}
		async function settle(
			now: Replica,
			...[merge, decision, keys]: Parameters<ConflictSource['close']>
		) {
			const { record, mark } = merge.seen;
			const theirs = mark.theirs!.record!;
			const { key } = merge;
			if (
				!isSame(now.records.get(key), record) ||
				!isSame(now.marks.get(key)?.theirs?.record, theirs)
			)
				return false;
			const result = await resolve(now, merge, decision, keys);
			if (!result) return false;
			const writes = new Map([[key, result.record], ...result.added]);
			settled.set(key, { mine: record, theirs, writes });
			return true;
		}
		return {
			isCopy: true,
			area: method === 'browsercloud' ? 'sync' : 'local',
			settled,
			close: async (...choice) => settle(await read(), ...choice),
			async read() {
				const now = await read();
				// Sealed anew with the same content
				for (const key of [...now.marks.keys()]) {
					const merge = await openMerge(now, key, opened(), true);
					const decision = merge && decided(merge);
					if (
						merge &&
						decision &&
						(await settle(now, merge, decision, opened()))
					)
						now.marks.delete(key);
				}
				return now;
			},
		};
	}

	// Until it has ended, nothing is called unfinished here
	async function whileMoving<T>(task: () => Promise<T>): Promise<T> {
		_isMoving.value = true;
		try {
			return await task();
		} finally {
			_isMoving.value = false;
		}
	}

	// Begins the move to the server of the login, or goes on with it: see there
	async function toServer(
		signal: AbortSignal,
		onProgress?: (progress: MoveProgress) => void
	): Promise<{ otherSecret: boolean }> {
		return whileMoving(async () => {
			const result = await moveToServer(opened(), signal, onProgress);
			await follow('server');
			void askForSync(true);
			return result;
		});
	}

	// The login was only for the server which is not used now. Without a copy
	// nothing can be lost.
	async function endLogin(): Promise<void> {
		const isUsed = (await storedMethod()) === 'server';
		if (!isUsed && !(await copyAccountId())) await signOut().catch(report);
	}

	// As `cancelMove`
	async function cancel(): ReturnType<typeof cancelMove> {
		const result = await cancelMove();
		// Else the login is needed to delete what is there
		if (!(await moveItem.getValue())) await endLogin();
		return result;
	}

	// The user does not want to wait for the server: what is there stays
	async function leaveThere(): Promise<void> {
		await withSyncLock(() => forgetMove());
		await endLogin();
	}

	// After a move away: deletes what is still on the server
	async function erase(): Promise<void> {
		await eraseServer();
		await endLogin();
	}

	// Away from the server, which has to be there and to have just confirmed the
	// login password (`confirmFresh`): right after a sync, with
	// nothing that only this device or only the server knows. Everything is at
	// the new place and in use there before the server deletes anything, and it
	// deletes only what was synced. 'kept': the vaults have moved, but the data is
	// still on the server; `erase` later.
	async function fromServer(
		method: Source,
		source?: CopySource
	): Promise<'done' | 'kept'> {
		const { accountId } = opened();
		await withSyncLock(async () => {
			let result = await syncLocked(true);
			// What it has sent raises the revision, and only a sync brings that:
			// `erase` would find the server changed
			if (result && result.pushed > 0) result = await syncLocked(true);
			if (!result) throw new ApiError('A-UA', 401);
			// The account has another key there
			if (result.keys === 'recovered')
				throw new StorageError('notOpened');
			if (result.reset) {
				const { stopped } = await statusItem.getValue();
				throw new StorageError(stopped ? 'stopped' : 'locked');
			}
			await withVaultLock(() =>
				withItemsLock(async () => {
					if ((await storedMethod()) !== 'server')
						throw new StorageError('changed');
					const losses = await knownLosses();
					if (losses.size > 0) throw new LossError(losses);
					// Nobody could open it there
					if (await readBefore(accountId))
						throw new StorageError('notOpened');
					await move(
						method,
						source?.settled,
						await eraseLater(accountId)
					);
				})
			);
		});
		await follow(method);
		try {
			await erase();
			return 'done';
		} catch (error) {
			report(error);
			return 'kept';
		}
	}

	// The vaults were deleted on the server, and this device still has something
	// which was never sent: all of it becomes the vaults of this browser, in one
	// write. Asks no server. As long as the user has to choose between two
	// versions, `LossError`: only this device may still have the other one. The same with
	// changes in shared vaults, which do not come along, until they are `accepted`.
	async function keepHere(
		source?: CopySource,
		accepted: Losses = new Map()
	): Promise<void> {
		const own = opened();
		await withSyncLock(async () => {
			const store = createReplicaStore();
			await mergeAll(store, own);
			// Removed here, but changed on another device: no sync decides it now
			await store.apply(({ records, marks }) => {
				const back = [...marks].filter(
					([key, { theirs }]) => theirs?.record && !records.get(key)
				);
				return {
					records: new Map(
						back.map(([key, { theirs }]) => [key, theirs!.record])
					),
					marks: new Map(
						back.map(([key]) => [key, { revision: 0, base: null }])
					),
				};
			});
			const { open } = await sortMerges(await store.read(), own);
			if (open.length > 0)
				throw new LossError(new Map([['unmerged', open]]));
			await withVaultLock(() =>
				withItemsLock(async () => {
					if (!(await statusItem.getValue()).stopped)
						throw new StorageError('changed');
					if (await readBefore(own.accountId))
						throw new StorageError('notOpened');
					const pending = await readPending();
					const { records } = await store.read();
					const shared = Object.entries(pending)
						.filter(([key, { base, sent, theirs }]) =>
							[
								...[records.get(key), base, sent],
								theirs?.record,
							].some(isShared)
						)
						.map(([key]) => key);
					const losses: Losses = new Map(
						shared.length > 0 ? [['unsent', shared]] : []
					);
					if (!covers(accepted, losses)) throw new LossError(losses);
					// Without a queue, a copy which stays behind loses nothing
					const sent = Object.keys(pending).map((key) => [
						markKey(key),
						null,
					]);
					await move(
						'local',
						source?.settled,
						Object.fromEntries(sent) as Data
					);
				})
			);
		});
		await follow('local');
		await endLogin();
	}

	// The keys of the open account in `data`, of an area not in use: also of
	// entries whose vault record only the area in use still has, and of records
	// which no longer say whose they are under a key it owns in the area in use
	async function copyIn(data: Data): Promise<string[]> {
		const id = auth.accountId.value;
		if (!id) throw new StorageError('locked');
		const there = parseRecords(data);
		const here = await readRecords(areaOf(await storedMethod()));
		const known = [...here.vaults]
			.filter(([v, r]) => r.account === id && !there.vaults.has(v))
			.map(([v]) => v);
		const anothers = (records: Records, vault: string) =>
			(records.vaults.get(vault)?.account ?? id) !== id;
		const damaged = keysOf(here, id).filter((key) => {
			if (!(key in data)) return false;
			// The open account's own key: no one else's
			if (key.startsWith(ACCOUNT)) return true;
			if (key.startsWith(VAULT))
				return !anothers(there, key.slice(VAULT.length));
			const item = there.items.get(key.slice(ITEM.length));
			return !item || ![there, here].some((r) => anothers(r, item.v));
		});
		return [...new Set([...keysOf(there, id, known), ...damaged])];
	}

	async function hasCopyAt(method: Source): Promise<boolean> {
		return (await copyIn(await vaultData(method))).length > 0;
	}

	// An old copy left by an interrupted move, or another vault: only on the
	// user's request, and never the one in use. `copy`: the user was asked
	// about the copy of the open account, else about everything there.
	async function deleteVaultAt(method: Source, copy: boolean): Promise<void> {
		await withVaultLock(async () => {
			const current = await storedMethod();
			if (method === current) throw new StorageError('inUse');
			const data = await vaultData(method);
			const own = await copyIn(data);
			// A copy has arrived since: everything is not what goes then
			if (!copy && own.length > 0) throw new StorageError('differs');
			if (!copy) {
				// An account may lie in both places
				const here = accountIdsIn(
					Object.keys(await vaultData(current))
				);
				await dropPasskeys(
					accountIdsIn(Object.keys(data)).filter(
						(id) => !here.includes(id)
					)
				);
			}
			await withItemsLock(() =>
				areaOf(method).remove(copy ? own : Object.keys(data))
			);
		});
	}

	// An area not in use, if it holds a vault, one at a time. `copy`: there are
	// records of the open account, maybe only entries which arrived after a move.
	// Of the server also a login without a copy; `signedOut`: only its address.
	// Waits for a running move.
	function vaultElsewhere(): Promise<{
		method: SavingMethod;
		copy: boolean;
		signedOut?: true;
	} | null> {
		return withVaultLock(async () => {
			const current = await storedMethod();
			for (const method of ['local', 'browsercloud'] as const) {
				if (method === current) continue;
				const data = await vaultData(method);
				const copy =
					!!auth.accountId.value && (await copyIn(data)).length > 0;
				if (copy || parseRecords(data).accounts.size > 0)
					return { method, copy };
			}
			// A move which is not finished needs both
			if (current === 'server' || (await moveItem.getValue()))
				return null;
			const copy = !!(await copyAccountId());
			const login = await loginItem.getValue();
			if (!copy && !login) return null;
			const signedOut = !copy && !login?.token;
			return { method: 'server', copy, ...(signedOut && { signedOut }) };
		});
	}

	// Whether other accounts lie beside the open one
	function accountsBeside(): Promise<boolean> {
		return withVaultLock(async () => {
			const id = auth.accountId.value;
			const { accounts } = await readRecords(
				areaOf(await storedMethod())
			);
			return !!id && [...accounts.keys()].some((other) => other !== id);
		});
	}

	return {
		openMove: _open as Readonly<typeof _open>,
		isMoving: _isMoving as Readonly<typeof _isMoving>,
		changeMethod,
		toServer,
		cancel,
		leaveThere,
		copyConflicts,
		fromServer: (method: Source, source?: CopySource) =>
			whileMoving(() => fromServer(method, source)),
		keepHere: (...args: Parameters<typeof keepHere>) =>
			whileMoving(() => keepHere(...args)),
		erase,
		// Without a copy nothing is lost
		forgetServer: () => signOut(),
		deleteVaultAt,
		hasCopyAt,
		vaultElsewhere,
		accountsBeside,
	};
}
