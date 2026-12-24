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
	endSession,
} from '../utils/session';

// Vault key, encrypted with the master password
const PASSWORD_WRAP_KEY = 'auth:vaultKey:password';
// Vault key, encrypted with the recovery key
const RECOVERY_WRAP_KEY = 'auth:vaultKey:recovery';
// Not yet acknowledged recovery key, encrypted with the vault key,
// so it is shown again after the popup was closed
const RECOVERY_PENDING_KEY = 'auth:recoveryPending';

// Legacy (v1): items encrypted directly with the master password
const VERIFICATION_KEY = 'auth:verification';
const VERIFICATION_PLAINTEXT = 'WireLock-v1';

// Singletons: stay in memory for the lifetime of the popup context
const _vaultKey = ref<CryptoKey | null>(null);
const _pendingRecoveryKey = ref<string | null>(null);

type StorageArea = typeof browser.storage.sync | typeof browser.storage.local;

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

// Unlocks this page; shows a not yet acknowledged
// recovery key again, or creates a missing one.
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
	if (!result[RECOVERY_WRAP_KEY]) {
		recoveryKey = await writeRecoveryKey(vaultKey, area);
	} else if (pending) {
		try {
			recoveryKey = await decryptWithKey(pending, vaultKey);
		} catch {
			// Corrupted: can be regenerated in the settings
		}
	}

	return withSessionLock(async () => {
		if (newSession) await saveSession(vaultKeyB64, await lockMinutes());
		// Already unlocked: a late restore must not bring back an
		// acknowledged recovery key
		else if (_vaultKey.value || (await loadSession()) !== vaultKeyB64)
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

	const indexResult = await area.get<Record<string, unknown>>('items:index');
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
	// False if there is a vault already; it is never overwritten
	async function setup(
		password: string,
		area: StorageArea
	): Promise<boolean> {
		const vaultKeyB64 = generateVaultKey();
		const wrapped = await encrypt(vaultKeyB64, password);
		if (await hasVault(area)) return false;
		await area.set({ [PASSWORD_WRAP_KEY]: wrapped });
		await activate(vaultKeyB64, area, true);
		return true;
	}

	async function unlock(
		attempt: string,
		area: StorageArea
	): Promise<boolean> {
		if (await getString(area, PASSWORD_WRAP_KEY)) {
			const vaultKeyB64 = await unwrap(area, PASSWORD_WRAP_KEY, attempt);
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
		await activate(await migrateLegacy(attempt, area), area, true);
		return true;
	}

	async function recover(
		recoveryKey: string,
		newPwd: string,
		area: StorageArea
	): Promise<boolean> {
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
	}

	async function changePassword(
		oldPwd: string,
		newPwd: string,
		area: StorageArea
	): Promise<boolean> {
		const vaultKeyB64 = await unwrap(area, PASSWORD_WRAP_KEY, oldPwd);
		if (!vaultKeyB64) return false;
		await area.set({
			[PASSWORD_WRAP_KEY]: await encrypt(vaultKeyB64, newPwd),
		});
		return true;
	}

	async function createRecoveryKey(area: StorageArea): Promise<void> {
		if (!_vaultKey.value) throw new Error('Not unlocked');
		_pendingRecoveryKey.value = await writeRecoveryKey(
			_vaultKey.value,
			area
		);
	}

	async function acknowledgeRecoveryKey(area: StorageArea): Promise<void> {
		await area.remove(RECOVERY_PENDING_KEY);
		_pendingRecoveryKey.value = null;
	}

	// Last resort: irrevocably delete all items and keys
	async function resetVault(area: StorageArea): Promise<void> {
		const all = await area.get<Record<string, unknown>>(null);
		const keys = Object.keys(all).filter(
			(key) =>
				key === 'items:index' ||
				key.startsWith('item:') ||
				key.startsWith('auth:')
		);
		if (keys.length > 0) await area.remove(keys);
		forget();
		await endSession();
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
	async function restoreSession(area: StorageArea): Promise<boolean> {
		const vaultKeyB64 = await loadSession();
		// Without a vault, activating would write a recovery key into `area`
		if (!vaultKeyB64 || !(await hasVault(area))) return false;
		return activate(vaultKeyB64, area, false);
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
		lock,
		setSessionTimeout,
		// The session ended in another page or in the background
		forget,
	};
}
