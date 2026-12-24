import { storage } from 'wxt/utils/storage';

// Vault key of the unlocked session (Base64). storage.session only lives in
// memory and is discarded when the browser quits.
const SESSION_KEY = 'session:vaultKey';
const SESSION_EXPIRES_KEY = 'session:expiresAt';
export const SESSION_ALARM = 'session-lock';

// Minutes the vault stays unlocked without input; -1 = until the browser closes
export const LOCK_OPTIONS = [5, 15, 60, -1] as const;
const DEFAULT_TIMEOUT = 15;
const UNTIL_BROWSER_CLOSES = -1;

export const sessionTimeout = storage.defineItem<number>(
	'local:sessionTimeout',
	{ fallback: DEFAULT_TIMEOUT }
);

export function normalizeTimeout(value: number): number {
	return (LOCK_OPTIONS as readonly number[]).includes(value)
		? value
		: DEFAULT_TIMEOUT;
}

// Serializes all pages and the background, so that a session which is being
// ended cannot be written again by a concurrent refresh
export function withSessionLock<T>(task: () => Promise<T>): Promise<T> {
	return navigator.locks.request('wirelock-session', task);
}

export async function saveSession(
	vaultKeyB64: string,
	minutes: number
): Promise<void> {
	const expiresAt =
		minutes === UNTIL_BROWSER_CLOSES
			? UNTIL_BROWSER_CLOSES
			: Date.now() + minutes * 60_000;
	await browser.storage.session.set({
		[SESSION_KEY]: vaultKeyB64,
		[SESSION_EXPIRES_KEY]: expiresAt,
	});
	// Deletes the key in the background even if no page is open anymore
	if (expiresAt === UNTIL_BROWSER_CLOSES)
		await browser.alarms.clear(SESSION_ALARM);
	else await browser.alarms.create(SESSION_ALARM, { when: expiresAt });
}

// Returns the vault key of a still valid session, otherwise null
export async function loadSession(): Promise<string | null> {
	const result = await browser.storage.session.get<Record<string, unknown>>([
		SESSION_KEY,
		SESSION_EXPIRES_KEY,
	]);
	const vaultKeyB64 = result[SESSION_KEY] as string | undefined;
	const expiresAt = result[SESSION_EXPIRES_KEY] as number | undefined;
	if (
		vaultKeyB64 &&
		expiresAt &&
		(expiresAt === UNTIL_BROWSER_CLOSES || expiresAt > Date.now())
	)
		return vaultKeyB64;
	await clearSession();
	return null;
}

async function clearSession(): Promise<void> {
	await browser.storage.session.remove([SESSION_KEY, SESSION_EXPIRES_KEY]);
	await browser.alarms.clear(SESSION_ALARM);
}

export function endSession(): Promise<void> {
	return withSessionLock(clearSession);
}
