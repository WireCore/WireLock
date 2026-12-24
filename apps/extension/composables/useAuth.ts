import { ref } from 'vue';
import {
	encrypt,
	decrypt,
	generateVaultKey,
	importVaultKey,
	exportVaultKey,
	encryptWithKey,
	decryptWithKey,
	generateRecoveryKey,
	normalizeRecoveryKey,
} from '../utils/crypto';
import {
	sessionTimeout,
	normalizeTimeout,
	withSessionLock,
	saveSession,
	loadSession,
	loadPasswordWrap,
	savePasswordWrap,
	clearSession,
	endSession,
} from '../utils/session';
import {
	PASSWORD_WRAP_KEY,
	RECOVERY_WRAP_KEY,
	RECOVERY_PENDING_KEY,
	VERIFICATION_KEY,
	INDEX_KEY,
	storedArea,
	isVaultData,
	withVaultLock,
	withItemsLock,
	type StorageArea,
} from '../utils/vault';

const VERIFICATION_PLAINTEXT = 'WireLock-v1';

// Singletons: stay in memory for the lifetime of the popup context
const _vaultKey = ref<CryptoKey | null>(null);
const _pendingRecoveryKey = ref<string | null>(null);
// This page replaced an older recovery key; no secret is kept for this
const _keyReplaced = ref(false);

async function getString(
	area: StorageArea,
	key: string
): Promise<string | undefined> {
	const result = await area.get<Record<string, unknown>>(key);
	return result[key] as string | undefined;
}

// Returns the vault key (Base64), or null if the secret is wrong
async function unwrap(
	wrapped: string | undefined,
	secret: string
): Promise<string | null> {
	if (!wrapped) return null;
	try {
		return await decrypt(wrapped, secret);
	} catch {
		return null;
	}
}

// Creates a new recovery key, replacing an existing one, in the vault which
// `passwordWrap` identifies
async function writeRecoveryKey(
	vaultKey: CryptoKey,
	area: StorageArea,
	passwordWrap: string | undefined
): Promise<string> {
	const recoveryKey = generateRecoveryKey();
	const wrapped = await encrypt(
		await exportVaultKey(vaultKey),
		normalizeRecoveryKey(recoveryKey)
	);
	const pending = await encryptWithKey(recoveryKey, vaultKey);
	// Deriving the key takes long: another vault may have arrived meanwhile
	const current = await getString(area, PASSWORD_WRAP_KEY);
	if (!passwordWrap || current !== passwordWrap)
		throw new Error('Not unlocked');
	await area.set({
		[RECOVERY_WRAP_KEY]: wrapped,
		[RECOVERY_PENDING_KEY]: pending,
	});
	return recoveryKey;
}

function forget() {
	_vaultKey.value = null;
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
	const result = await area.get<Record<string, unknown>>([
		PASSWORD_WRAP_KEY,
		VERIFICATION_KEY,
	]);
	return !!result[PASSWORD_WRAP_KEY] || !!result[VERIFICATION_KEY];
}

// Call inside the session lock. The key of the session if it belongs to the
// vault in `area`; a session of another vault is ended.
async function sessionFor(area: StorageArea): Promise<string | null> {
	const vaultKeyB64 = await loadSession();
	if (!vaultKeyB64) return null;
	const known = await loadPasswordWrap();
	if (!known || known !== (await getString(area, PASSWORD_WRAP_KEY))) {
		await clearSession();
		return null;
	}
	return vaultKeyB64;
}

// Keeps this page unlocked only while its key belongs to the vault in `area`
async function confirmVault(area: StorageArea): Promise<boolean> {
	return withSessionLock(async () => {
		const vaultKey = _vaultKey.value;
		if (!vaultKey) return false;
		if ((await sessionFor(area)) === (await exportVaultKey(vaultKey)))
			return true;
		forget();
		return false;
	});
}

// A write with or for the key of this page: under the vault lock, in the area
// where the vault is now, and only if it is still the same vault
function writeToOpenVault<T>(
	fallback: StorageArea,
	write: (area: StorageArea, vaultKey: CryptoKey) => Promise<T>
): Promise<T> {
	return withVaultLock(async () => {
		const area = await storedArea(fallback);
		const vaultKey = _vaultKey.value;
		if (!vaultKey || !(await confirmVault(area)))
			throw new Error('Not unlocked');
		return write(area, vaultKey);
	});
}

// Another page may acknowledge or replace the key which this page shows
async function followRecoveryKey(fallback: StorageArea): Promise<void> {
	await withVaultLock(async () => {
		const vaultKey = _vaultKey.value;
		if (!vaultKey || _pendingRecoveryKey.value === null) return;
		const area = await storedArea(fallback);
		const pending = await getString(area, RECOVERY_PENDING_KEY);
		_pendingRecoveryKey.value = pending
			? await decryptWithKey(pending, vaultKey).catch(() => null)
			: null;
	});
}

// Unlocks this page; shows a not yet acknowledged
// recovery key again, or creates a missing one after a secret was entered.
// Refs are set last so that the entries do not flash up briefly.
// `passwordWrap`: the wrap which an entered secret has just opened or which was
// just written. Without it the key comes from a session, which must still exist
// and is not extended.
async function activate(
	vaultKeyB64: string,
	area: StorageArea,
	passwordWrap?: string
): Promise<boolean> {
	const vaultKey = await importVaultKey(vaultKeyB64);

	const result = await area.get<Record<string, unknown>>([
		RECOVERY_WRAP_KEY,
		RECOVERY_PENDING_KEY,
	]);
	const pending = result[RECOVERY_PENDING_KEY] as string | undefined;

	let recoveryKey: string | null = null;
	if (!result['auth:vaultKey:recovery'] && passwordWrap) {
		recoveryKey = await writeRecoveryKey(vaultKey, area, passwordWrap);
	} else if (pending) {
		try {
			recoveryKey = await decryptWithKey(pending, vaultKey);
		} catch {
			// Corrupted: can be regenerated in the settings
		}
	}

	return withSessionLock(async () => {
		if (passwordWrap)
			await saveSession(vaultKeyB64, await lockMinutes(), passwordWrap);
		// Already unlocked: a late restore must not bring back an
		// acknowledged recovery key
		else if (_vaultKey.value) return false;
		if ((await sessionFor(area)) !== vaultKeyB64) return false;
		_pendingRecoveryKey.value = recoveryKey;
		_vaultKey.value = vaultKey;
		return true;
	});
}

// v1 → v2: create a vault key and re-encrypt all items with it
async function migrateLegacy(password: string, area: StorageArea) {
	const vaultKeyB64 = generateVaultKey();
	const vaultKey = await importVaultKey(vaultKeyB64);

	const indexResult = await area.get<Record<string, unknown>>(INDEX_KEY);
	const ids: string[] =
		(indexResult['items:index'] as string[] | undefined) ?? [];
	const itemKeys = ids.map((id) => `item:${id}`);
	const itemData =
		itemKeys.length > 0
			? await area.get<Record<string, unknown>>(itemKeys)
			: {};

	const toWrite: Record<string, string> = {};
	for (const key of itemKeys) {
		const encrypted = itemData[key] as string | undefined;
		if (encrypted) {
			try {
				const plaintext = await decrypt(encrypted, password);
				toWrite[key] = await encryptWithKey(plaintext, vaultKey);
			} catch {
				// Skip the corrupted item
			}
		}
	}
	toWrite[PASSWORD_WRAP_KEY] = await encrypt(vaultKeyB64, password);

	// A single set call; the legacy verifier is only removed afterwards.
	// If it aborts in between, the v2 path wins on the next unlock.
	await area.set(toWrite);
	await area.remove(VERIFICATION_KEY);

	return { vaultKeyB64, wrapped: toWrite[PASSWORD_WRAP_KEY] };
}

export function useAuth() {
	// False if there is a vault already; it is never overwritten.
	// `beforeUnlock` runs once the vault is written. The caller holds the vault
	// lock.
	async function setup(
		password: string,
		area: StorageArea,
		beforeUnlock?: () => Promise<void>
	): Promise<boolean> {
		const vaultKeyB64 = generateVaultKey();
		const wrapped = await encrypt(vaultKeyB64, password);
		if (await hasVault(area)) return false;
		await area.set({ [PASSWORD_WRAP_KEY]: wrapped });
		await beforeUnlock?.();
		await activate(vaultKeyB64, area, wrapped);
		return true;
	}

	async function unlock(
		attempt: string,
		fallback: StorageArea
	): Promise<boolean> {
		return withVaultLock(async () => {
			const area = await storedArea(fallback);
			const wrapped = await getString(area, PASSWORD_WRAP_KEY);
			if (wrapped) {
				const vaultKeyB64 = await unwrap(wrapped, attempt);
				if (!vaultKeyB64) return false;
				return activate(vaultKeyB64, area, wrapped);
			}

			// Legacy vault
			const token = await getString(area, VERIFICATION_KEY);
			if (!token) return false;
			try {
				if ((await decrypt(token, attempt)) !== VERIFICATION_PLAINTEXT)
					return false;
			} catch {
				return false;
			}
			const migrated = await withItemsLock(() =>
				migrateLegacy(attempt, area)
			);
			return activate(migrated.vaultKeyB64, area, migrated.wrapped);
		});
	}

	async function recover(
		recoveryKey: string,
		newPwd: string,
		fallback: StorageArea
	): Promise<boolean> {
		return withVaultLock(async () => {
			const area = await storedArea(fallback);
			const vaultKeyB64 = await unwrap(
				await getString(area, RECOVERY_WRAP_KEY),
				normalizeRecoveryKey(recoveryKey)
			);
			if (!vaultKeyB64) return false;

			const vaultKey = await importVaultKey(vaultKeyB64);
			const wrapped = await encrypt(vaultKeyB64, newPwd);
			await area.set({ [PASSWORD_WRAP_KEY]: wrapped });
			// Replace the used key
			await writeRecoveryKey(vaultKey, area, wrapped);
			_keyReplaced.value = true;
			return activate(vaultKeyB64, area, wrapped);
		});
	}

	async function changePassword(
		oldPwd: string,
		newPwd: string,
		fallback: StorageArea
	): Promise<boolean> {
		return writeToOpenVault(fallback, async (area, vaultKey) => {
			const old = await getString(area, PASSWORD_WRAP_KEY);
			const vaultKeyB64 = await unwrap(old, oldPwd);
			// Another vault may have the same password: never adopt it
			if (
				!vaultKeyB64 ||
				vaultKeyB64 !== (await exportVaultKey(vaultKey))
			)
				return false;
			const wrapped = await encrypt(vaultKeyB64, newPwd);
			// Together: a check in another page sees both old or both new
			await withSessionLock(async () => {
				if ((await getString(area, PASSWORD_WRAP_KEY)) !== old)
					throw new Error('Not unlocked');
				await area.set({ [PASSWORD_WRAP_KEY]: wrapped });
				if (await loadSession()) await savePasswordWrap(wrapped);
			});
			return true;
		});
	}

	async function createRecoveryKey(fallback: StorageArea): Promise<void> {
		await writeToOpenVault(fallback, async (area, vaultKey) => {
			const recoveryKey = await writeRecoveryKey(
				vaultKey,
				area,
				await loadPasswordWrap()
			);
			_keyReplaced.value = true;
			_pendingRecoveryKey.value = recoveryKey;
		});
	}

	async function acknowledgeRecoveryKey(
		fallback: StorageArea
	): Promise<void> {
		await writeToOpenVault(fallback, async (area) => {
			await area.remove(RECOVERY_PENDING_KEY);
			_pendingRecoveryKey.value = null;
		});
	}

	// Last resort: irrevocably delete all items and keys
	async function resetVault(fallback: StorageArea): Promise<void> {
		await withVaultLock(() =>
			withItemsLock(async () => {
				const area = await storedArea(fallback);
				const all = await area.get<Record<string, unknown>>(null);
				const keys = Object.keys(all).filter(isVaultData);
				if (keys.length > 0) await area.remove(keys);
				await endSessionAndForget();
			})
		);
	}

	// Locks this page if the session has expired or is gone, and extends it
	// if the user was active
	async function refreshSession(active = true): Promise<void> {
		await withSessionLock(async () => {
			const vaultKey = _vaultKey.value;
			if (!vaultKey) return;
			const vaultKeyB64 = await exportVaultKey(vaultKey);
			if ((await loadSession()) !== vaultKeyB64) return forget();
			if (active) await saveSession(vaultKeyB64, await lockMinutes());
		});
	}

	// Unlocks from a still valid session, without the password
	async function restoreSession(fallback: StorageArea): Promise<boolean> {
		return withVaultLock(async () => {
			const area = await storedArea(fallback);
			const vaultKeyB64 = await withSessionLock(() => sessionFor(area));
			if (!vaultKeyB64) return false;
			return activate(vaultKeyB64, area);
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
		vaultKey: _vaultKey as Readonly<typeof _vaultKey>,
		pendingRecoveryKey: _pendingRecoveryKey as Readonly<
			typeof _pendingRecoveryKey
		>,
		keyReplaced: _keyReplaced as Readonly<typeof _keyReplaced>,
		hasVault,
		setup,
		unlock,
		recover,
		changePassword,
		createRecoveryKey,
		acknowledgeRecoveryKey,
		followRecoveryKey,
		resetVault,
		refreshSession,
		restoreSession,
		// Call inside the vault lock
		confirmVault,
		lock,
		setSessionTimeout,
		// The session ended in another page or in the background
		forget,
	};
}
