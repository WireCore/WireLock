import type { SavingMethod } from '../types/items';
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

export function useStorageMove() {
	const auth = useAuth();
	const { follow } = useApp();

	// False if there is nothing to move and nothing to switch to
	async function move(method: SavingMethod): Promise<boolean> {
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
			await savingMethodItem.setValue(method);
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
		const copied = current === 'browsercloud' ? new Set(own) : keys;
		await asWritten(
			current,
			Object.fromEntries(moving.filter(([key]) => copied.has(key)))
		)
			.then((unchanged) => areaOf(current).remove(unchanged))
			.catch(report);
		return true;
	}

	// No save may happen between reading the source and removing it
	async function changeMethod(method: SavingMethod): Promise<void> {
		const moved = await withVaultLock(() =>
			withItemsLock(() => move(method))
		);
		if (moved) await follow(method);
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

	async function hasCopyAt(method: SavingMethod): Promise<boolean> {
		return (await copyIn(await vaultData(method))).length > 0;
	}

	// An old copy left by an interrupted move, or another vault: only on the
	// user's request, and never the one in use. `copy`: the user was asked
	// about the copy of the open account, else about everything there.
	async function deleteVaultAt(
		method: SavingMethod,
		copy: boolean
	): Promise<void> {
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

	// The area not in use, if it holds a vault. `copy`: there are records of the
	// open account, maybe only entries which arrived after a move. Waits for a
	// running move.
	function vaultElsewhere(): Promise<{
		method: SavingMethod;
		copy: boolean;
	} | null> {
		return withVaultLock(async () => {
			const method =
				(await storedMethod()) === 'local' ? 'browsercloud' : 'local';
			const data = await vaultData(method);
			const copy =
				!!auth.accountId.value && (await copyIn(data)).length > 0;
			return copy || parseRecords(data).accounts.size > 0
				? { method, copy }
				: null;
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
		changeMethod,
		deleteVaultAt,
		hasCopyAt,
		vaultElsewhere,
		accountsBeside,
	};
}
