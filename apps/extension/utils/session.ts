import { storage } from 'wxt/utils/storage';

// Vault-Key der entsperrten Sitzung (Base64). storage.session liegt nur im
// Arbeitsspeicher und wird beim Beenden des Browsers verworfen.
const SESSION_KEY = 'session:vaultKey';
const SESSION_EXPIRES_KEY = 'session:expiresAt';
export const SESSION_ALARM = 'session-lock';

// Minuten, die der Tresor nach dem Schließen des Popups entsperrt bleibt;
// 0 = Passwort bei jedem Öffnen abfragen
export const sessionTimeout = storage.defineItem<number>(
	'local:sessionTimeout',
	{ fallback: 0 }
);

export async function saveSession(
	vaultKeyB64: string,
	minutes: number
): Promise<void> {
	const expiresAt = Date.now() + minutes * 60_000;
	await browser.storage.session.set({
		[SESSION_KEY]: vaultKeyB64,
		[SESSION_EXPIRES_KEY]: expiresAt,
	});
	// Löscht den Schlüssel im Background, auch wenn das Popup nicht mehr geöffnet wird
	await browser.alarms.create(SESSION_ALARM, { when: expiresAt });
}

// Liefert den Vault-Key einer noch gültigen Sitzung, sonst null
export async function loadSession(): Promise<string | null> {
	const result = (await browser.storage.session.get([
		SESSION_KEY,
		SESSION_EXPIRES_KEY,
	])) as Record<string, unknown>;
	const vaultKeyB64 = result[SESSION_KEY] as string | undefined;
	const expiresAt = result[SESSION_EXPIRES_KEY] as number | undefined;
	if (vaultKeyB64 && expiresAt && expiresAt > Date.now()) return vaultKeyB64;
	await endSession();
	return null;
}

export async function endSession(): Promise<void> {
	await browser.storage.session.remove([SESSION_KEY, SESSION_EXPIRES_KEY]);
	await browser.alarms.clear(SESSION_ALARM);
}
