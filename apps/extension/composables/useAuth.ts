import { ref, shallowRef } from 'vue';
import {
	CoreError,
	createAccount,
	createVault,
	exportUserKey,
	importUserKey,
	openAccount,
	openPending,
	withNewRecoveryKey,
	withPassword,
	type AccountRecord,
	type UserKey,
} from '@wirelock/core';
import {
	sessionTimeout,
	normalizeTimeout,
	withSessionLock,
	saveSession,
	loadSession,
	clearSession,
	endSession,
} from '../utils/session';
import {
	ACCOUNT,
	VAULT,
	StorageError,
	keysOf,
	parseRecords,
	readAccount,
	readRecords,
	writeRecords,
} from '../utils/records';
import {
	accountIdItem,
	areaOf,
	isVaultData,
	storedMethod,
	withVaultLock,
	withItemsLock,
	type StorageArea,
} from '../utils/vault';
import type { SavingMethod } from '../types/items';

export interface Opened {
	accountId: string;
	userKey: UserKey;
}

// Singletons: stay in memory for the lifetime of the page
const _userKey = shallowRef<UserKey | null>(null);
const _accountId = ref<string | null>(null);
const _pendingRecoveryKey = ref<string | null>(null);
// This page replaced an older recovery key; no secret is kept for this
const _keyReplaced = ref(false);
// This page was unlocked by a secret entered in it, not by the shared session
const _enteredHere = ref(false);

function forget() {
	_userKey.value = null;
	_accountId.value = null;
	_pendingRecoveryKey.value = null;
	_keyReplaced.value = false;
}

// The key leaves the session first: a popup which closes on seeing the lock
// screen must not leave it behind
async function endSessionAndForget(): Promise<void> {
	try {
		await endSession();
	} finally {
		forget();
	}
}

async function lockMinutes(): Promise<number> {
	return normalizeTimeout(await sessionTimeout.getValue());
}

async function hasVault(area: StorageArea): Promise<boolean> {
	return (await readRecords(area)).accounts.size > 0;
}

// Call inside the session lock. The account of the session if it is in `area`
// with the same public key; any other session is ended.
async function sessionFor(area: StorageArea): Promise<Opened | null> {
	const session = await loadSession();
	if (!session) return null;
	const { accountId } = session;
	const record = await readAccount(area, accountId);
	const userKey =
		record &&
		(await importUserKey(session.userKey, record.publicKey).catch(
			() => null
		));
	if (userKey) return { accountId, userKey };
	await clearSession();
	return null;
}

// Keeps this page unlocked only while its account is in `area`, and returns it
async function confirmVault(area: StorageArea): Promise<Opened | null> {
	return withSessionLock(async () => {
		const accountId = _accountId.value;
		if (!accountId) return null;
		const opened = await sessionFor(area);
		if (opened?.accountId === accountId) return opened;
		forget();
		return null;
	});
}

// A task for the account of this page, mostly a write: under the vault lock,
// where the vaults are now, and only while the account is there
function writeToOpenAccount<T>(
	write: (
		opened: Opened,
		record: AccountRecord,
		method: SavingMethod
	) => Promise<T>
): Promise<T> {
	return withVaultLock(async () => {
		const method = await storedMethod();
		const opened = await confirmVault(areaOf(method));
		const record =
			opened && (await readAccount(areaOf(method), opened.accountId));
		if (!record) throw new StorageError('locked');
		return write(opened, record, method);
	});
}

// Changes only the given fields: deriving a key takes long, and sync may have
// changed the others or removed the account meanwhile
async function updateAccount(
	{ accountId, userKey }: Opened,
	method: SavingMethod,
	change: Partial<AccountRecord>
): Promise<void> {
	await withItemsLock(async () => {
		const now = await readAccount(areaOf(method), accountId);
		if (now?.publicKey !== userKey.publicKey)
			throw new StorageError('locked');
		await writeRecords(method, {
			[ACCOUNT + accountId]: { ...now, ...change },
		});
	});
}

// A damaged one counts as none: the settings can create a new key
const pendingOf = ({ accountId, userKey }: Opened, record: AccountRecord) =>
	openPending(accountId, record, userKey).catch(() => null);

const isMemory = (error: unknown) =>
	error instanceof CoreError && error.code === 'memory';

// The first account which the secret opens, beginning with the last opened. A
// damaged one is skipped. One which cannot be tried for lack of memory may be
// the one: if no other opens, that throws.
async function find(
	area: StorageArea,
	kind: 'password' | 'recovery',
	secret: string
): Promise<(Opened & { record: AccountRecord }) | null> {
	const { accounts } = await readRecords(area);
	const last = await accountIdItem.getValue();
	const ids = [...accounts.keys()].sort(
		(a, b) => Number(b === last) - Number(a === last)
	);
	let judged = ids.length === 0;
	let failure: unknown;
	for (const accountId of ids) {
		const record = accounts.get(accountId)!;
		try {
			const userKey = await openAccount(accountId, record, kind, secret);
			if (userKey) return { accountId, userKey, record };
			judged = true;
		} catch (error) {
			if (!isMemory(failure)) failure = error;
		}
	}
	// Nothing could tell whether the secret is wrong
	if (!judged || isMemory(failure)) throw failure;
	return null;
}

// Whether it opens any account. A damaged one opens with none, but one which
// cannot be tried for lack of memory may be the one: that throws.
async function isPasswordUsed(
	area: StorageArea,
	password: string
): Promise<boolean> {
	const { accounts } = await readRecords(area);
	for (const [id, record] of accounts)
		if (
			await openAccount(id, record, 'password', password).catch(
				(error: unknown) => {
					if (isMemory(error)) throw error;
					return null;
				}
			)
		)
			return true;
	return false;
}

// Unlocks this page and shows a not yet acknowledged recovery key again.
// Refs are set last so that the entries do not flash up briefly.
// `entered`: a secret has just opened or created the account. Otherwise it
// comes from a session, which must still exist and is not extended.
async function activate(
	opened: Opened,
	area: StorageArea,
	entered: boolean
): Promise<boolean> {
	const { accountId, userKey } = opened;
	const record = await readAccount(area, accountId);
	const recoveryKey = record ? await pendingOf(opened, record) : null;
	const exported = await exportUserKey(userKey);

	// Written first: the trash of this account is cleared before its entries
	// load. Unlocking does not wait for it.
	const remembered =
		entered && accountIdItem.setValue(accountId).catch(() => {});

	const unlocked = await withSessionLock(async () => {
		if (entered)
			await saveSession(await lockMinutes(), {
				accountId,
				userKey: exported,
			});
		// Already unlocked: a late restore must not bring back an
		// acknowledged recovery key
		else if (_userKey.value) return false;
		if ((await sessionFor(area))?.accountId !== accountId) return false;
		_pendingRecoveryKey.value = recoveryKey;
		_enteredHere.value = entered;
		_accountId.value = accountId;
		_userKey.value = userKey;
		return true;
	});
	await remembered;
	return unlocked;
}

// Another page may acknowledge or replace the key which this page shows
async function followRecoveryKey(): Promise<void> {
	await withVaultLock(async () => {
		const userKey = _userKey.value;
		const accountId = _accountId.value;
		if (!userKey || !accountId || _pendingRecoveryKey.value === null)
			return;
		const record = await readAccount(
			areaOf(await storedMethod()),
			accountId
		);
		// The account is gone: the check of the vault locks this page
		if (!record) return;
		const pending = await pendingOf({ accountId, userKey }, record);
		// It may have been locked meanwhile
		if (_accountId.value === accountId) _pendingRecoveryKey.value = pending;
	});
}

export function useAuth() {
	// Creates nothing if there is an account already, with `beside` only if the
	// password opens one: unlocking could not tell them apart.
	// `beforeUnlock` runs once account and vault are written. The caller holds
	// the vault lock.
	async function setup(
		password: string,
		method: SavingMethod,
		vaultName: string,
		beforeUnlock?: () => Promise<void>,
		beside = false
	): Promise<'created' | 'exists' | 'passwordUsed'> {
		const area = areaOf(method);
		if (beside && (await isPasswordUsed(area, password)))
			return 'passwordUsed';
		const { id, record, userKey } = await createAccount(password);
		const vault = await createVault(id, userKey, vaultName);
		if (!beside && (await hasVault(area))) return 'exists';
		await withItemsLock(() =>
			writeRecords(method, {
				[ACCOUNT + id]: record,
				[VAULT + vault.id]: vault.record,
			})
		);
		await beforeUnlock?.();
		await activate({ accountId: id, userKey }, area, true);
		return 'created';
	}

	async function unlock(attempt: string): Promise<boolean> {
		return withVaultLock(async () => {
			const area = areaOf(await storedMethod());
			const found = await find(area, 'password', attempt);
			return !!found && activate(found, area, true);
		});
	}

	async function recover(
		recoveryKey: string,
		newPwd: string
	): Promise<boolean> {
		return withVaultLock(async () => {
			const method = await storedMethod();
			const area = areaOf(method);
			const found = await find(area, 'recovery', recoveryKey);
			if (!found) return false;

			const { accountId, userKey } = found;
			const { password } = await withPassword(
				accountId,
				found.record,
				userKey,
				newPwd
			);
			// Replace the used key
			const { record } = await withNewRecoveryKey(
				accountId,
				found.record,
				userKey
			);
			await updateAccount(found, method, {
				password,
				recovery: record.recovery,
				pending: record.pending,
			});
			_keyReplaced.value = true;
			return activate(found, area, true);
		});
	}

	async function changePassword(
		oldPwd: string,
		newPwd: string
	): Promise<boolean> {
		return writeToOpenAccount(async (opened, record, method) => {
			const { accountId, userKey } = opened;
			if (!(await openAccount(accountId, record, 'password', oldPwd)))
				return false;
			const { password } = await withPassword(
				accountId,
				record,
				userKey,
				newPwd
			);
			await updateAccount(opened, method, { password });
			return true;
		});
	}

	// Whether it opens the account which is open here. Changes nothing.
	async function checkPassword(password: string): Promise<boolean> {
		return writeToOpenAccount(
			async ({ accountId }, record) =>
				!!(await openAccount(accountId, record, 'password', password))
		);
	}

	async function createRecoveryKey(): Promise<void> {
		await writeToOpenAccount(async (opened, record, method) => {
			const { accountId, userKey } = opened;
			const renewed = await withNewRecoveryKey(
				accountId,
				record,
				userKey
			);
			await updateAccount(opened, method, {
				recovery: renewed.record.recovery,
				pending: renewed.record.pending,
			});
			// It may have been locked meanwhile
			if (_accountId.value !== accountId) return;
			_keyReplaced.value = true;
			_pendingRecoveryKey.value = renewed.recoveryKey;
		});
	}

	async function acknowledgeRecoveryKey(): Promise<void> {
		await writeToOpenAccount(async (opened, record, method) => {
			const pending = await pendingOf(opened, record);
			// Locked meanwhile: this page must not keep a key
			if (_accountId.value !== opened.accountId)
				throw new StorageError('locked');
			// One which replaced it meanwhile has not been shown yet
			if (pending !== null && pending !== _pendingRecoveryKey.value) {
				_pendingRecoveryKey.value = pending;
				return;
			}
			await updateAccount(opened, method, { pending: undefined });
			_pendingRecoveryKey.value = null;
		});
	}

	// Last resort: irrevocably delete the open account with its vaults, or
	// everything if no account can be opened anymore
	async function resetVault(): Promise<void> {
		// As the user saw it: locking while this waits must not widen it
		const accountId = _accountId.value;
		await withVaultLock(() =>
			withItemsLock(async () => {
				const area = areaOf(await storedMethod());
				const all = await area.get(null);
				const keys = accountId
					? keysOf(parseRecords(all), accountId)
					: Object.keys(all).filter(isVaultData);
				if (keys.length > 0) await area.remove(keys);
				await endSessionAndForget();
			})
		);
	}

	// Locks this page if the session has expired or is gone, and extends it
	// if the user was active
	async function refreshSession(active = true): Promise<void> {
		await withSessionLock(async () => {
			const accountId = _accountId.value;
			if (!accountId) return;
			if ((await loadSession())?.accountId !== accountId) return forget();
			if (active) await saveSession(await lockMinutes());
		});
	}

	// Unlocks from a still valid session, without the password
	async function restoreSession(): Promise<boolean> {
		return withVaultLock(async () => {
			const area = areaOf(await storedMethod());
			const opened = await withSessionLock(() => sessionFor(area));
			return !!opened && activate(opened, area, false);
		});
	}

	// Locks immediately, regardless of the session timeout
	async function lock(): Promise<void> {
		await endSessionAndForget();
	}

	async function setSessionTimeout(minutes: number): Promise<void> {
		await sessionTimeout.setValue(normalizeTimeout(minutes));
		await refreshSession();
	}

	return {
		userKey: _userKey as Readonly<typeof _userKey>,
		accountId: _accountId as Readonly<typeof _accountId>,
		pendingRecoveryKey: _pendingRecoveryKey as Readonly<
			typeof _pendingRecoveryKey
		>,
		keyReplaced: _keyReplaced as Readonly<typeof _keyReplaced>,
		enteredHere: _enteredHere as Readonly<typeof _enteredHere>,
		hasVault,
		setup,
		unlock,
		recover,
		changePassword,
		checkPassword,
		createRecoveryKey,
		acknowledgeRecoveryKey,
		followRecoveryKey,
		resetVault,
		refreshSession,
		restoreSession,
		// Call inside the vault or the items lock
		confirmVault,
		lock,
		setSessionTimeout,
		// The session ended in another page or in the background
		forget,
	};
}
