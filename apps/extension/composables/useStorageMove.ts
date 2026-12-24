import type { SavingMethod } from '../types/items';
import {
	ITEM,
	StorageError,
	keysOf,
	parseRecords,
	readRecords,
	writeRecords,
} from '../utils/records';
import {
	areaOf,
	isVaultData,
	savingMethodItem,
	storedMethod,
	withItemsLock,
	withVaultLock,
} from '../utils/vault';
import { report, useApp } from './useApp';
import { useAuth } from './useAuth';

type Data = Record<string, unknown>;

async function vaultData(method: SavingMethod): Promise<Data> {
	const all = await areaOf(method).get<Data>(null);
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
	const now = new Map(Object.entries(await areaOf(method).get<Data>(keys)));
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
		const { accounts: there } = parseRecords(target);

		if (from.accounts.size === 0) {
			if (there.size === 0) return false;
			await savingMethodItem.setValue(method);
			return true;
		}
		const accountId = auth.accountId.value;
		if (!accountId || !from.accounts.has(accountId))
			throw new StorageError('locked');
		// The same account there is a copy left by an interrupted move
		if (there.size > 0 && !there.has(accountId))
			throw new StorageError('occupied');

		// Whatever names another account stays, readable or not: it may belong to
		// another device
		const own = keysOf(from, accountId);
		const differs = (key: string) =>
			key in target &&
			canonical(Reflect.get(target, key)) !==
				canonical(Reflect.get(source, key));
		// Nobody can tell which of two versions is the newer one
		if (own.some(differs)) throw new StorageError('occupied');
		// So may these. The cloud keeps them for it, this device takes a copy.
		// One which the target has in another version stays where it is.
		const orphans = [...from.items]
			.filter(([, item]) => !from.vaults.has(item.v))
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
		// The move is done; what stays behind shows in the settings
		await areaOf(current)
			.remove(current === 'browsercloud' ? own : [...keys])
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

	// True if the area holds a copy of the open account
	async function hasCopyAt(method: SavingMethod): Promise<boolean> {
		const id = auth.accountId.value;
		if (!id) throw new StorageError('locked');
		return (await readRecords(areaOf(method))).accounts.has(id);
	}

	// An old copy left by an interrupted move, or another vault: only on the
	// user's request, and never the one in use. Of a copy of the open account
	// only that goes, else everything. `copy`: what the user was told.
	async function deleteVaultAt(
		method: SavingMethod,
		copy: boolean
	): Promise<void> {
		await withVaultLock(async () => {
			if (method === (await storedMethod()))
				throw new StorageError('inUse');
			if ((await hasCopyAt(method)) !== copy)
				throw new StorageError('differs');
			const data = await vaultData(method);
			await areaOf(method).remove(
				copy
					? keysOf(parseRecords(data), auth.accountId.value!)
					: Object.keys(data)
			);
		});
	}

	// The area not in use, if it holds a vault. Waits for a running move.
	function vaultElsewhere(): Promise<SavingMethod | null> {
		return withVaultLock(async () => {
			const other =
				(await storedMethod()) === 'local' ? 'browsercloud' : 'local';
			const { accounts } = await readRecords(areaOf(other));
			return accounts.size > 0 ? other : null;
		});
	}

	return { changeMethod, deleteVaultAt, hasCopyAt, vaultElsewhere };
}
