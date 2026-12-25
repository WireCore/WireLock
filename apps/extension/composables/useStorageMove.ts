import { ref, shallowRef } from 'vue';
import { ApiError, chooseSide } from '@wirelock/client';
import type { SavingMethod } from '../types/items';
import { closeMerge, type OpenMerge } from '../utils/afterSync';
import { cancelMove } from '../utils/cancelMove';
import { openContent, openVaults } from '../utils/open';
import {
	ACCOUNT,
	ITEM,
	VAULT,
	StorageError,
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
	readBefore,
	removeCopy,
} from '../utils/serverArea';
import {
	eraseLater,
	eraseServer,
	forgetMove,
	moveItem,
	moveToServer,
	openConflicts,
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
import { useAuth } from './useAuth';
import { LossError, knownLosses, useServer } from './useServer';

type Data = Record<string, unknown>;

async function vaultData(method: SavingMethod): Promise<Data> {
	const all = await areaOf(method).get(null);
	return Object.fromEntries(
		Object.entries(all).filter(([key]) => isVaultData(key))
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

// The keys which the area still holds exactly as `data` has them
async function asWritten(method: SavingMethod, data: Data): Promise<string[]> {
	const keys = Object.keys(data);
	const now = new Map(Object.entries(await areaOf(method).get(keys)));
	return Object.entries(data)
		.filter(([key, value]) => canonical(now.get(key)) === canonical(value))
		.map(([key]) => key);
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
	async function move(method: Source, also: Data = {}): Promise<boolean> {
		const current = await storedMethod();
		if (method === current) return false;
		const source = await vaultData(current);
		const target = await vaultData(method);
		const from = parseRecords(source);
		const { accounts: there, vaults: thereVaults } = parseRecords(target);

		if (from.accounts.size === 0) {
			if (there.size === 0) return false;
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
		// versions is the newer one.
		if (own.some(differs)) throw new StorageError('occupied');
		// So may these. The cloud keeps them for it, this device takes a copy.
		// One which the target has in another version stays where it is.
		const orphans = [...from.items]
			.filter(
				([, item]) =>
					!from.vaults.has(item.v) &&
					// Not into a vault which the target knows as another's
					(thereVaults.get(item.v)?.account ?? accountId) ===
						accountId
			)
			.map(([id]) => ITEM + id)
			.filter((key) => !differs(key));
		const keys = new Set([...own, ...orphans]);
		const moving = Object.entries(source).filter(([key]) => keys.has(key));
		const missing = Object.fromEntries(
			moving.filter(([key]) => !(key in target))
		);
		try {
			await writeRecords(method, missing);
			const written = await asWritten(method, Object.fromEntries(moving));
			if (written.length !== keys.size) throw new StorageError('differs');
			// Other pages switch over before the source disappears
			await browser.storage.local.set({ savingMethod: method, ...also });
		} catch (error) {
			// Only what is still as written: anything else may come from another
			// device
			await asWritten(method, missing)
				.then((written) => writeRecords(method, {}, written))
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
	// source and removing it.
	async function changeMethod(method: Source): Promise<void> {
		const moved = await withVaultLock(() =>
			withItemsLock(async () => {
				const open = await moveItem.getValue();
				const isMoving = open && open.step !== 'erase';
				if (isMoving || (await storedMethod()) === 'server')
					throw new StorageError('moving');
				return move(method);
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
	async function fromServer(method: Source): Promise<'done' | 'kept'> {
		const { accountId } = opened();
		await withSyncLock(async () => {
			const result = await syncLocked(true);
			if (!result) throw new ApiError('A-UA', 401);
			if (result.reset) throw new StorageError('locked');
			await withVaultLock(() =>
				withItemsLock(async () => {
					if ((await storedMethod()) !== 'server')
						throw new StorageError('changed');
					const losses = await knownLosses();
					if (losses.size > 0) throw new LossError(losses);
					// Nobody could open it there
					if (await readBefore(accountId))
						throw new StorageError('notOpened');
					await move(method, await eraseLater(accountId));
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
			if (method === (await storedMethod()))
				throw new StorageError('inUse');
			const data = await vaultData(method);
			const own = await copyIn(data);
			// A copy has arrived since: everything is not what goes then
			if (!copy && own.length > 0) throw new StorageError('differs');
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

	// By id, what the versions name: a folder, a tag or a vault may be on the
	// server only
	async function namesIn(merges: OpenMerge[]): Promise<Map<string, string>> {
		const records = await readRecords(areaOf('server'));
		const vaults = await openVaults(records, opened());
		const ids = merges.flatMap((merge) =>
			merge.kind === 'vault'
				? []
				: [merge.mine, merge.theirs].flatMap((entry) => {
						const { parentId, tags = [] } = (entry?.content ??
							{}) as {
							parentId?: string | null;
							tags?: string[];
						};
						return parentId ? [parentId, ...tags] : tags;
					})
		);
		const names = new Map([...vaults].map(([id, { name }]) => [id, name]));
		for (const id of new Set(ids)) {
			const record = records.items.get(id);
			const content = record && (await openContent(id, record, vaults));
			if (content && 'name' in content) names.set(id, content.name);
		}
		return names;
	}

	// The side for what is in conflict, the rest as it was merged. False: it has
	// changed meanwhile.
	function settle(
		merge: OpenMerge,
		side: 'mine' | 'theirs'
	): Promise<boolean> {
		let choice: Parameters<typeof closeMerge>[2] = side;
		if (merge.kind === 'item') {
			const { mine, theirs, merged, conflicts = [], others } = merge;
			if (mine && theirs && merged) {
				const chosen = chooseSide(
					{ merged, conflicts, others },
					{ mine, theirs, side }
				);
				choice = chosen.from ?? chosen.entry;
			}
		}
		return closeMerge(createReplicaStore(), merge, choice, opened());
	}

	return {
		openMove: _open as Readonly<typeof _open>,
		isMoving: _isMoving as Readonly<typeof _isMoving>,
		changeMethod,
		toServer,
		cancel,
		leaveThere,
		fromServer: (method: Source) => whileMoving(() => fromServer(method)),
		erase,
		// Without a copy nothing is lost
		forgetServer: () => signOut(),
		conflicts: () => openConflicts(opened()),
		namesIn,
		settle,
		deleteVaultAt,
		hasCopyAt,
		vaultElsewhere,
		accountsBeside,
	};
}
