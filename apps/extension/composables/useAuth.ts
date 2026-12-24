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
	saveSession,
	loadSession,
	endSession,
} from '../utils/session';

// Vault-Key, mit dem Masterpasswort verschlüsselt
const PASSWORD_WRAP_KEY = 'auth:vaultKey:password';
// Vault-Key, mit dem Wiederherstellungsschlüssel verschlüsselt
const RECOVERY_WRAP_KEY = 'auth:vaultKey:recovery';
// Noch nicht bestätigter Wiederherstellungsschlüssel, mit dem Vault-Key
// verschlüsselt – damit er nach Schließen des Popups erneut angezeigt wird
const RECOVERY_PENDING_KEY = 'auth:recoveryPending';

// Legacy (v1): Items direkt mit dem Masterpasswort verschlüsselt
const VERIFICATION_KEY = 'auth:verification';
const VERIFICATION_PLAINTEXT = 'WireLock-v1';

// Singletons: bleiben für die Lifetime des Popup-Kontexts im Speicher
const _vaultKey = ref<CryptoKey | null>(null);
const _pendingRecoveryKey = ref<string | null>(null);

type StorageArea = typeof browser.storage.sync | typeof browser.storage.local;

async function getString(
	area: StorageArea,
	key: string
): Promise<string | undefined> {
	const result = (await area.get(key)) as Record<string, unknown>;
	return result[key] as string | undefined;
}

// Liefert den Vault-Key (Base64) oder null, wenn das Geheimnis falsch ist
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

// Neuen Wiederherstellungsschlüssel erzeugen; ersetzt einen bestehenden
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

// Vault-Key in die Session laden; einen noch unbestätigten
// Wiederherstellungsschlüssel erneut anzeigen bzw. fehlenden erzeugen.
// Refs werden erst am Ende gesetzt, damit die MainView nicht kurz aufblitzt.
async function activate(vaultKeyB64: string, area: StorageArea) {
	const vaultKey = await importVaultKey(vaultKeyB64);

	const result = (await area.get([
		RECOVERY_WRAP_KEY,
		RECOVERY_PENDING_KEY,
	])) as Record<string, unknown>;
	const pending = result[RECOVERY_PENDING_KEY] as string | undefined;

	let recoveryKey: string | null = null;
	if (!result[RECOVERY_WRAP_KEY]) {
		recoveryKey = await writeRecoveryKey(vaultKey, area);
	} else if (pending) {
		try {
			recoveryKey = await decryptWithKey(pending, vaultKey);
		} catch {
			// Beschädigt: kann in den Einstellungen neu erzeugt werden
		}
	}

	_pendingRecoveryKey.value = recoveryKey;
	_vaultKey.value = vaultKey;
}

// v1 → v2: Vault-Key erzeugen und alle Items damit neu verschlüsseln
async function migrateLegacy(password: string, area: StorageArea) {
	const vaultKeyB64 = generateVaultKey();
	const vaultKey = await importVaultKey(vaultKeyB64);

	const indexResult = (await area.get('items:index')) as Record<
		string,
		unknown
	>;
	const ids: string[] =
		(indexResult['items:index'] as string[] | undefined) ?? [];
	const itemKeys = ids.map((id) => `item:${id}`);
	const itemData =
		itemKeys.length > 0
			? ((await area.get(itemKeys)) as Record<string, unknown>)
			: {};

	const toWrite: Record<string, string> = {};
	for (const key of itemKeys) {
		const encrypted = itemData[key] as string | undefined;
		if (encrypted) {
			try {
				const plaintext = await decrypt(encrypted, password);
				toWrite[key] = await encryptWithKey(plaintext, vaultKey);
			} catch {
				// Beschädigten Eintrag überspringen
			}
		}
	}
	toWrite[PASSWORD_WRAP_KEY] = await encrypt(vaultKeyB64, password);

	// Ein einziger set-Aufruf; der Legacy-Verifier wird erst danach entfernt.
	// Bricht es dazwischen ab, gewinnt beim nächsten Entsperren der v2-Pfad.
	await area.set(toWrite);
	await area.remove(VERIFICATION_KEY);

	return vaultKeyB64;
}

export function useAuth() {
	async function hasVault(area: StorageArea): Promise<boolean> {
		const result = (await area.get([
			PASSWORD_WRAP_KEY,
			VERIFICATION_KEY,
		])) as Record<string, unknown>;
		return !!result[PASSWORD_WRAP_KEY] || !!result[VERIFICATION_KEY];
	}

	async function setup(password: string, area: StorageArea): Promise<void> {
		const vaultKeyB64 = generateVaultKey();
		await area.set({
			[PASSWORD_WRAP_KEY]: await encrypt(vaultKeyB64, password),
		});
		await activate(vaultKeyB64, area);
	}

	async function unlock(
		attempt: string,
		area: StorageArea
	): Promise<boolean> {
		if (await getString(area, PASSWORD_WRAP_KEY)) {
			const vaultKeyB64 = await unwrap(area, PASSWORD_WRAP_KEY, attempt);
			if (!vaultKeyB64) return false;
			await activate(vaultKeyB64, area);
			return true;
		}

		// Legacy-Tresor
		const token = await getString(area, VERIFICATION_KEY);
		if (!token) return false;
		try {
			if ((await decrypt(token, attempt)) !== VERIFICATION_PLAINTEXT)
				return false;
		} catch {
			return false;
		}
		await activate(await migrateLegacy(attempt, area), area);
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
		// Benutzten Schlüssel ersetzen
		_pendingRecoveryKey.value = await writeRecoveryKey(vaultKey, area);
		_vaultKey.value = vaultKey;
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

	// Letzter Ausweg: alle Einträge und Schlüssel unwiderruflich löschen
	async function resetVault(area: StorageArea): Promise<void> {
		const all = (await area.get(null)) as Record<string, unknown>;
		const keys = Object.keys(all).filter(
			(key) =>
				key === 'items:index' ||
				key.startsWith('item:') ||
				key.startsWith('auth:')
		);
		if (keys.length > 0) await area.remove(keys);
		_vaultKey.value = null;
		_pendingRecoveryKey.value = null;
		await endSession();
	}

	// Hält den Tresor nach dem Schließen des Popups für die eingestellte
	// Dauer entsperrt; wird regelmäßig aufgerufen, solange das Popup offen ist
	async function refreshSession(): Promise<void> {
		const minutes = await sessionTimeout.getValue();
		const vaultKey = _vaultKey.value;
		if (!vaultKey || minutes <= 0) return endSession();
		const vaultKeyB64 = await exportVaultKey(vaultKey);
		// Zwischenzeitlich gesperrt: Sitzung nicht wieder anlegen
		if (_vaultKey.value !== vaultKey) return;
		await saveSession(vaultKeyB64, minutes);
	}

	// Entsperrt aus einer noch gültigen Sitzung, ohne Passwort
	async function restoreSession(area: StorageArea): Promise<boolean> {
		const vaultKeyB64 = await loadSession();
		if (!vaultKeyB64) return false;
		await activate(vaultKeyB64, area);
		return true;
	}

	// Sofort sperren, unabhängig von der Sitzungsdauer
	async function lock(): Promise<void> {
		_vaultKey.value = null;
		_pendingRecoveryKey.value = null;
		await endSession();
	}

	async function setSessionTimeout(minutes: number): Promise<void> {
		await sessionTimeout.setValue(minutes);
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
	};
}
