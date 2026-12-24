import { storage } from 'wxt/utils/storage';

// Vault key of the unlocked session (Base64). storage.session only lives in
// memory and is discarded when the browser quits.
const SESSION_KEY = 'session:vaultKey';
const SESSION_EXPIRES_KEY = 'session:expiresAt';
export const SESSION_ALARM = 'session-lock';

// Minutes the vault stays unlocked after the popup is closed;
// 0 = ask for the password every time it is opened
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
	// Deletes the key in the background even if the popup is never opened again
	await browser.alarms.create(SESSION_ALARM, { when: expiresAt });
}

// Returns the vault key of a still valid session, otherwise null
export async function loadSession(): Promise<string | null> {
	const result = await browser.storage.session.get<Record<string, unknown>>([
		SESSION_KEY,
		SESSION_EXPIRES_KEY,
	]);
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
