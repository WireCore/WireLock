import { computed, ref, shallowRef, type Ref } from 'vue';
import { ApiError } from '@wirelock/client';
import {
	CoreError,
	createAccount,
	createVault,
	exportUserKey,
	importUserKey,
	openAccount,
	openPending,
	openWithPasskey,
	withNewRecoveryKey,
	withPassword,
	wrapForPasskey,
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
	MAX_PASSKEYS,
	PasskeyError,
	askPasskey,
	canUsePasskeys,
	createPasskey,
	dropPasskeys,
	passkeysItem,
	readPasskeys,
	readUsable,
	throwIfGivenUp,
	type Passkey,
} from '../utils/passkey';
import {
	ACCOUNT,
	VAULT,
	CompareError,
	StorageError,
	accountIdsIn,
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
import {
	changeKeys,
	clearPending,
	createKeys,
	deleteKeys,
	readKeys,
} from '../utils/server';
import {
	accountRevision,
	copyAccountId,
	dropBefore,
	nextItem,
	offeredItem,
	readBefore,
	removeCopy,
	storeAccount,
	takeKeys,
} from '../utils/serverArea';
import { moveItem } from '../utils/serverMove';
import { CloudError, confirmLogin } from '../utils/wirecloud';
import {
	askForSync,
	statusItem,
	updateStatus,
	withSyncLock,
} from '../utils/syncRunner';
import type { SavingMethod } from '../types/items';

export interface Opened {
	accountId: string;
	userKey: UserKey;
}

// For `origin`, the server which the user saw
export interface LoginProof {
	origin: string;
	password: string;
	code?: string;
	// Ends the wait for the window of WireCloud. Nothing is deleted after it.
	signal?: AbortSignal;
	// WireCloud asks which account
	other?: boolean;
}

// Singletons: stay in memory for the lifetime of the page
const _userKey = shallowRef<UserKey | null>(null);
const _accountId = ref<string | null>(null);
const _pendingRecoveryKey = ref<string | null>(null);
// This page replaced an older recovery key; no secret is kept for this
const _keyReplaced = ref(false);
// This page was unlocked by a secret entered in it, not by the shared session
const _enteredHere = ref(false);
// Of every account which is here
const _usablePasskeys = shallowRef<Passkey[]>([]);
// While unlocked only those of the open account
const _passkeys = computed(() =>
	_usablePasskeys.value.filter(
		({ accountId }) => !_accountId.value || accountId === _accountId.value
	)
);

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
		// After a recovery the account goes on with another key
		const isSame = opened?.userKey.publicKey === _userKey.value?.publicKey;
		if (opened?.accountId === accountId && isSame) return opened;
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

// Call inside the vault lock. On the server first: two devices must not undo
// each other's change. Without an answer nothing changes here, and the next sync
// brings what has arrived there.
async function updateOnServer(
	{ accountId, userKey }: Opened,
	change: Partial<AccountRecord>
): Promise<void> {
	const now = await readAccount(areaOf('server'), accountId);
	if (now?.publicKey !== userKey.publicKey) throw new StorageError('locked');
	const known = await accountRevision(accountId);
	const isAcknowledged = 'pending' in change && !change.recovery;
	let isOlder = false;
	let sent = change;
	const send = async (): Promise<number> => {
		const there = await readKeys();
		if (!there) throw new ApiError('K-NF', 404);
		if (
			there.accountId !== accountId ||
			there.record.publicKey !== userKey.publicKey
		)
			throw new StorageError('otherAccount');
		// After a restored backup. Newer ones are refused: `S-CF`.
		isOlder = there.revision < known;
		if (isAcknowledged)
			// The next change brings an older server up to date. Raising its
			// revision before that would make its older parts count.
			return isOlder ? known : clearPending(known);
		if (isOlder) {
			// With the other part, so that a lost answer leaves none behind.
			// `now` may have come from the server and never have opened.
			const own = (await readBefore(accountId)) ?? now;
			const { password, recovery, pending } = own;
			sent = change.recovery
				? { password, ...change }
				: { recovery, pending, ...change };
		}
		return changeKeys(userKey, Math.min(known, there.revision), sent);
	};
	const revision = await send().catch((error: unknown) => {
		const isChanged = error instanceof ApiError && error.code === 'S-CF';
		if (!isAcknowledged || isChanged) throw error;
		// Must not keep the user out while offline. The others may show the key
		// once more.
		return known;
	});
	await withItemsLock(() => storeAccount(accountId, now, sent, revision));
	if (isOlder && !isAcknowledged)
		await updateStatus(({ keys, ...rest }) =>
			keys === 'older' ? rest : { ...rest, keys }
		);
}

// Changes only the given fields: deriving a key takes long, and sync may have
// changed the others or removed the account meanwhile
async function updateAccount(
	opened: Opened,
	method: SavingMethod,
	change: Partial<AccountRecord>
): Promise<void> {
	if (method === 'server') return updateOnServer(opened, change);
	const { accountId, userKey } = opened;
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
	openPending(accountId, record, userKey, record.keyId).catch(() => null);

const isMemory = (error: unknown) =>
	error instanceof CoreError && error.code === 'memory';

// As `openAccount`. A record which came from the server may have a wrap that
// nothing opens: until it has opened once, the one before it counts as well.
async function openWithSecret(
	accountId: string,
	record: AccountRecord,
	kind: 'password' | 'recovery',
	secret: string
): Promise<UserKey | null> {
	const before = await readBefore(accountId);
	const open = (stored: AccountRecord) =>
		openAccount(accountId, stored, kind, secret, stored.keyId);
	const attempt = open(record);
	if (!before) return attempt;
	const userKey = await attempt.catch((error: unknown) => {
		if (isMemory(error)) throw error;
		return null;
	});
	if (!userKey) return open(before);
	// The recovery key only opens to replace both parts: `storeAccount` drops it
	// then, but the server may not answer
	if (kind === 'password') await dropBefore(accountId);
	return userKey;
}

// What the user has said to a `CompareError`. Not `isMine`: that account counts as not there.
export interface Compared {
	publicKey: string;
	isMine: boolean;
}

// The account with the later user key which the server names after a recovery, if the
// secret opens it: only then it takes the place of the one here. Without a question that is
// only the record which this device has made itself. The server knows the login password, so
// it can name one which that opens: `CompareError` for any other.
async function openOffered(
	kind: 'password' | 'recovery',
	secret: string,
	compared?: Compared
): Promise<(Opened & { record: AccountRecord }) | null> {
	const offered = await offeredItem.getValue();
	if (!offered) return null;
	const { accountId, record } = offered;
	const mine = await readAccount(areaOf('server'), accountId);
	if (!mine || record.keyId <= mine.keyId) return null;
	const isNamed = compared?.publicKey === record.publicKey;
	if (isNamed && !compared.isMine) return null;
	const open = (one: AccountRecord) =>
		openAccount(
			...([accountId, one, kind, secret, one.keyId] as const)
		).catch((error: unknown) => {
			if (isMemory(error)) throw error;
			return null;
		});
	const take = async (one: AccountRecord, userKey: UserKey) => {
		// With other wraps there, the next sync brings those
		const isSame =
			one.password.data === record.password.data &&
			one.recovery.data === record.recovery.data;
		const { revision } = offered;
		await withItemsLock(async () => {
			await takeKeys(accountId, one, {
				...offered,
				revision: isSame ? revision : revision - 1,
			});
			// The keys of organisations wait for what the next sync brings
			await statusItem.setValue({
				...(await statusItem.getValue()),
				...{ keys: undefined, syncedAt: undefined },
			});
		});
		void askForSync(true);
		return { accountId, userKey, record: one };
	};
	const next = await nextItem.getValue();
	const isOwn =
		next?.accountId === accountId &&
		next.record.keyId === record.keyId &&
		next.record.publicKey === record.publicKey;
	const own = isOwn && (await open(next.record));
	if (own) return take(next.record, own);
	const userKey = await open(record);
	if (!userKey) return null;
	if (!isNamed) throw new CompareError(record.publicKey);
	return take(record, userKey);
}

// The first account which the secret opens, beginning with the last opened. A
// damaged one is skipped. One which cannot be tried for lack of memory may be
// the one: if no other opens, that throws.
async function find(
	area: StorageArea,
	kind: 'password' | 'recovery',
	secret: string,
	compared?: Compared
): Promise<(Opened & { record: AccountRecord }) | null> {
	const offered =
		area === areaOf('server')
			? await openOffered(kind, secret, compared)
			: null;
	if (offered) return offered;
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
			const userKey = await openWithSecret(
				accountId,
				record,
				kind,
				secret
			);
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
			await openAccount(
				id,
				record,
				'password',
				password,
				record.keyId
			).catch((error: unknown) => {
				if (isMemory(error)) throw error;
				return null;
			})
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

// Call inside the vault lock
async function followPasskeys(area: StorageArea): Promise<void> {
	_usablePasskeys.value = await readUsable(area);
}

// Call inside the vault lock, with the open account. Those of its user key before a
// recovery open nothing any more, and go with this write.
async function writePasskeys(
	accountId: string,
	{ keyId }: AccountRecord,
	method: SavingMethod,
	change: (passkeys: Passkey[]) => Passkey[]
): Promise<void> {
	const all = await readPasskeys();
	await passkeysItem.setValue(
		change(
			all.filter(
				(one) => one.accountId !== accountId || one.keyId >= keyId
			)
		)
	);
	await followPasskeys(areaOf(method));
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

	// Creates account and vault on the server. The caller fetches the copy and
	// then unlocks with `enter`. `null`: the server has keys already.
	async function createOnServer(
		password: string,
		vaultName: string
	): Promise<Opened | null> {
		const { id, record, userKey } = await createAccount(password);
		const vault = await createVault(id, userKey, vaultName);
		try {
			await createKeys(id, record, new Map([[vault.id, vault.record]]));
		} catch (error) {
			if (error instanceof ApiError && error.code === 'K-EX') return null;
			throw error;
		}
		return { accountId: id, userKey };
	}

	// Call inside the vault lock, with what `createOnServer` returned
	const enter = (opened: Opened): Promise<boolean> =>
		activate(opened, areaOf('server'), true);

	// Throws `CompareError`: the user answers it with `compared`
	async function unlock(
		attempt: string,
		compared?: Compared
	): Promise<boolean> {
		return withVaultLock(async () => {
			const area = areaOf(await storedMethod());
			const found = await find(area, 'password', attempt, compared);
			return !!found && activate(found, area, true);
		});
	}

	async function recover(
		recoveryKey: string,
		newPwd: string,
		compared?: Compared
	): Promise<boolean> {
		return withVaultLock(async () => {
			const method = await storedMethod();
			const area = areaOf(method);
			const found = await find(area, 'recovery', recoveryKey, compared);
			if (!found) return false;

			const { accountId, userKey } = found;
			const { password } = await withPassword(
				accountId,
				found.record,
				userKey,
				newPwd,
				found.record.keyId
			);
			// Replace the used key
			const { record } = await withNewRecoveryKey(
				accountId,
				found.record,
				userKey,
				found.record.keyId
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
			if (!(await openWithSecret(accountId, record, 'password', oldPwd)))
				return false;
			const { password } = await withPassword(
				accountId,
				record,
				userKey,
				newPwd,
				record.keyId
			);
			await updateAccount(opened, method, { password });
			return true;
		});
	}

	// The account which is open here, if the password opens it. Changes nothing.
	const openedBy = (password: string) =>
		writeToOpenAccount(async ({ accountId }, record) =>
			(await openWithSecret(accountId, record, 'password', password))
				? { accountId, publicKey: record.publicKey }
				: null
		);

	const checkPassword = async (password: string): Promise<boolean> =>
		!!(await openedBy(password));

	// `false`: the password is wrong, and nobody was asked for a passkey. Call it in the
	// full page: the prompt would close the popup. After `signal` nothing is stored.
	async function addPasskey(
		password: string,
		name: string,
		signal?: AbortSignal
	): Promise<boolean> {
		if (!canUsePasskeys()) throw new PasskeyError('failed');
		const account = await openedBy(password);
		if (!account) return false;
		const isOwn = (one: Passkey) =>
			one.accountId === account.accountId &&
			one.publicKey === account.publicKey;
		const known = (await readPasskeys()).filter(isOwn);
		if (known.length >= MAX_PASSKEYS) throw new PasskeyError('full');
		// This can take minutes: no lock is held, and all is checked again after it
		const { credentialId, prf } = await createPasskey(
			name,
			known.map((one) => one.credentialId),
			signal
		);
		await writeToOpenAccount(
			async ({ accountId, userKey }, record, method) => {
				const { keyId, publicKey } = record;
				if (
					accountId !== account.accountId ||
					publicKey !== account.publicKey
				)
					throw new StorageError('locked');
				const id = [accountId, keyId, credentialId] as const;
				const wrap = async () => {
					const data = await wrapForPasskey(...id, userKey, prf);
					await openWithPasskey(...id, data, publicKey, prf);
					return data;
				};
				const data = await wrap().catch((error: unknown) => {
					throw new PasskeyError('failed', error);
				});
				await writePasskeys(accountId, record, method, (all) => {
					if (all.filter(isOwn).length >= MAX_PASSKEYS)
						throw new PasskeyError('full');
					// The last thing before the write
					throwIfGivenUp(signal);
					return [
						...all,
						{
							...{ credentialId, name, createdAt: Date.now() },
							...{ accountId, keyId, publicKey, data },
						},
					];
				});
			}
		);
		return true;
	}

	// Only an account which is here, never one that the server offers after a recovery:
	// that takes its password. `false`: the passkey has opened nothing, also if this page
	// was unlocked meanwhile. `signal` before the account is being opened: it opens
	// nothing.
	async function unlockWithPasskey(signal?: AbortSignal): Promise<boolean> {
		const known = await withVaultLock(async () =>
			readUsable(areaOf(await storedMethod()))
		);
		if (known.length === 0) return false;
		const last = await accountIdItem.getValue();
		const { credentialId, prf } = await askPasskey(
			known
				.sort(
					(a, b) =>
						Number(b.accountId === last) -
						Number(a.accountId === last)
				)
				.map((one) => one.credentialId),
			signal
		);
		return withVaultLock(async () => {
			if (_userKey.value) return false;
			const area = areaOf(await storedMethod());
			for (const one of await readUsable(area)) {
				if (one.credentialId !== credentialId) continue;
				const { accountId, keyId, data, publicKey } = one;
				// A damaged one must not stand in the way of the others
				const userKey = await openWithPasskey(
					accountId,
					keyId,
					credentialId,
					data,
					publicKey,
					prf
				).catch(() => null);
				throwIfGivenUp(signal);
				if (userKey)
					return activate({ accountId, userKey }, area, true);
			}
			return false;
		});
	}

	// The browser keeps the passkey itself, which opens nothing here any more
	async function removePasskey(credentialId: string): Promise<void> {
		await writeToOpenAccount(({ accountId }, record, method) =>
			writePasskeys(accountId, record, method, (all) =>
				all.filter(
					(one) =>
						one.accountId !== accountId ||
						one.credentialId !== credentialId
				)
			)
		);
	}

	async function createRecoveryKey(): Promise<void> {
		await writeToOpenAccount(async (opened, record, method) => {
			const { accountId, userKey } = opened;
			const renewed = await withNewRecoveryKey(
				accountId,
				record,
				userKey,
				record.keyId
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

	// On the server first. `reset` then tells the other devices to drop theirs.
	async function resetOnServer({
		origin,
		password,
		code,
		signal,
		other,
	}: LoginProof): Promise<'done' | 'code'> {
		const result = await confirmLogin(
			origin,
			password,
			code,
			signal,
			other
		);
		if (result === 'code') return 'code';
		await withSyncLock(async () => {
			const there = await readKeys();
			if (there && there.accountId !== (await copyAccountId()))
				throw new StorageError('otherAccount');
			// The view which asked is gone, or the user has cancelled
			if (signal?.aborted) throw new CloudError('cancelled');
			await deleteKeys();
			await withVaultLock(() =>
				withItemsLock(async () => {
					await dropPasskeys([await copyAccountId()]);
					await removeCopy();
					await statusItem.removeValue();
					await endSessionAndForget();
				})
			);
		});
		return 'done';
	}

	// Last resort: irrevocably delete the open account with its vaults, or
	// everything if no account can be opened anymore. With a server it takes the
	// login password; 'code': and one of the second factor, nothing is deleted.
	async function resetVault(proof?: LoginProof): Promise<'done' | 'code'> {
		// As the user saw it: locking while this waits must not widen it
		const accountId = _accountId.value;
		if ((await storedMethod()) === 'server') {
			if (!proof) throw new ApiError('A-RA', 403);
			return resetOnServer(proof);
		}
		await withVaultLock(() =>
			withItemsLock(async () => {
				const area = areaOf(await storedMethod());
				const all = await area.get(null);
				const keys = accountId
					? keysOf(parseRecords(all), accountId)
					: Object.keys(all).filter(isVaultData);
				await dropPasskeys(accountIdsIn(keys));
				if (keys.length > 0) await area.remove(keys);
				// With what an unfinished move has here. What has arrived on the
				// server stays there.
				const move = await moveItem.getValue();
				if (move && move.step !== 'erase') {
					await removeCopy();
					await moveItem.removeValue();
				}
				await endSessionAndForget();
			})
		);
		return 'done';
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
		passkeys: _passkeys as Readonly<Ref<Passkey[]>>,
		hasVault,
		setup,
		createOnServer,
		enter,
		unlock,
		recover,
		changePassword,
		checkPassword,
		addPasskey,
		unlockWithPasskey,
		removePasskey,
		followPasskeys,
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
