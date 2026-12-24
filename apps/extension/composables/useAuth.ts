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
	loadSessionWraps,
	saveSessionWraps,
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
	readWraps,
	sameVault,
	isVaultData,
	withVaultLock,
	withItemsLock,
	type StorageArea,
} from '../utils/vault';

const VERIFICATION_PLAINTEXT = 'WireLock-v1';

// Singletons: stay in memory for the lifetime of the popup context
const _vaultKey = ref<CryptoKey | null>(null);
const _pendingRecoveryKey = ref<string | null>(null);

async function getString(
	area: StorageArea,
	key: string
): Promise<string | undefined> {
	const result = await area.get<Record<string, unknown>>(key);
	return result[key] as string | undefined;
}

// Returns the vault key (Base64), or null if the secret is wrong
async function unwrap(
	area: StorageArea,
	wrapKey: string,
	secret: string
): Promise<string | null> {
	const wrapped = await getString(area, wrapKey);
	if (!wrapped) return null;
	try {
		return await decrypt(wrapped, secret);
	} catch {
		return null;
	}
}

// Creates a new recovery key, replacing an existing one
async function writeRecoveryKey(
	vaultKey: CryptoKey,
	area: StorageArea
): Promise<string> {
	const recoveryKey = generateRecoveryKey();
	await area.set({
		[RECOVERY_WRAP_KEY]: await encrypt(
			await exportVaultKey(vaultKey),
			normalizeRecoveryKey(recoveryKey)
		),
		[RECOVERY_PENDING_KEY]: await encryptWithKey(recoveryKey, vaultKey),
	});
	return recoveryKey;
}

function forget() {
	_vaultKey.value = null;
	_pendingRecoveryKey.value = null;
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
	const seen = await loadSessionWraps();
	const current = await readWraps(area);
	if (!sameVault(seen, current)) {
		await clearSession();
		return null;
	}
	if (
		seen.password !== current.password ||
		seen.recovery !== current.recovery
	)
		await saveSessionWraps(current);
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
		const result = await write(area, vaultKey);
		// The other pages compare against these
		await withSessionLock(async () => {
			if (await loadSession())
				await saveSessionWraps(await readWraps(area));
		});
		return result;
	});
}

// Unlocks this page; shows a not yet acknowledged
// recovery key again, or creates a missing one after a secret was entered.
// Refs are set last so that the MainView does not flash up briefly.
// `newSession`: the user just entered a secret. Otherwise the key comes from a
// session, which must still exist and is not extended.
async function activate(
	vaultKeyB64: string,
	area: StorageArea,
	newSession: boolean
): Promise<boolean> {
	const vaultKey = await importVaultKey(vaultKeyB64);

	const result = await area.get<Record<string, unknown>>([
		RECOVERY_WRAP_KEY,
		RECOVERY_PENDING_KEY,
	]);
	const pending = result[RECOVERY_PENDING_KEY] as string | undefined;

	let recoveryKey: string | null = null;
	if (!result['auth:vaultKey:recovery'] && newSession) {
		recoveryKey = await writeRecoveryKey(vaultKey, area);
	} else if (pending) {
		try {
			recoveryKey = await decryptWithKey(pending, vaultKey);
		} catch {
			// Corrupted: can be regenerated in the settings
		}
	}

	return withSessionLock(async () => {
		if (newSession) {
			await saveSession(vaultKeyB64, await lockMinutes());
			await saveSessionWraps(await readWraps(area));
		}
		// Already unlocked: a late restore must not bring back an
		// acknowledged recovery key
		else if (_vaultKey.value || (await sessionFor(area)) !== vaultKeyB64)
			return false;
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

	return vaultKeyB64;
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
		await activate(vaultKeyB64, area, true);
		return true;
	}

	async function unlock(
		attempt: string,
		fallback: StorageArea
	): Promise<boolean> {
		return withVaultLock(async () => {
			const area = await storedArea(fallback);
			if (await getString(area, PASSWORD_WRAP_KEY)) {
				const vaultKeyB64 = await unwrap(
					area,
					PASSWORD_WRAP_KEY,
					attempt
				);
				if (!vaultKeyB64) return false;
				await activate(vaultKeyB64, area, true);
				return true;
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
			await activate(migrated, area, true);
			return true;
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
				area,
				RECOVERY_WRAP_KEY,
				normalizeRecoveryKey(recoveryKey)
			);
			if (!vaultKeyB64) return false;

			const vaultKey = await importVaultKey(vaultKeyB64);
			await area.set({
				[PASSWORD_WRAP_KEY]: await encrypt(vaultKeyB64, newPwd),
			});
			// Replace the used key
			await writeRecoveryKey(vaultKey, area);
			await activate(vaultKeyB64, area, true);
			return true;
		});
	}

	async function changePassword(
		oldPwd: string,
		newPwd: string,
		fallback: StorageArea
	): Promise<boolean> {
		return writeToOpenVault(fallback, async (area) => {
			const vaultKeyB64 = await unwrap(area, PASSWORD_WRAP_KEY, oldPwd);
			if (!vaultKeyB64) return false;
			await area.set({
				[PASSWORD_WRAP_KEY]: await encrypt(vaultKeyB64, newPwd),
			});
			return true;
		});
	}

	async function createRecoveryKey(fallback: StorageArea): Promise<void> {
		await writeToOpenVault(fallback, async (area, vaultKey) => {
			_pendingRecoveryKey.value = await writeRecoveryKey(vaultKey, area);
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
				forget();
				await endSession();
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
			return activate(vaultKeyB64, area, false);
		});
	}

	// Locks immediately, regardless of the session timeout
	async function lock(): Promise<void> {
		forget();
		await endSession();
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
		hasVault,
		setup,
		unlock,
		recover,
		changePassword,
		createRecoveryKey,
		acknowledgeRecoveryKey,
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
