import { storage } from 'wxt/utils/storage';

// Vault key of the unlocked session (Base64). storage.session only lives in
// memory and is discarded when the browser quits.
const SESSION_KEY = 'session:vaultKey';
const SESSION_EXPIRES_KEY = 'session:expiresAt';
// The password wrap of the vault the session key belongs to: it identifies it
const SESSION_WRAP_KEY = 'session:passwordWrap';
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
	minutes: number,
	passwordWrap?: string
): Promise<void> {
	const expiresAt =
		minutes === UNTIL_BROWSER_CLOSES
			? UNTIL_BROWSER_CLOSES
			: Date.now() + minutes * 60_000;
	await browser.storage.session.set({
		[SESSION_KEY]: vaultKeyB64,
		[SESSION_EXPIRES_KEY]: expiresAt,
		...(passwordWrap && { [SESSION_WRAP_KEY]: passwordWrap }),
	});
	// Deletes the key in the background even if no page is open anymore
	if (expiresAt === UNTIL_BROWSER_CLOSES)
		await browser.alarms.clear(SESSION_ALARM);
	else await browser.alarms.create(SESSION_ALARM, { when: expiresAt });
}

export async function loadPasswordWrap(): Promise<string | undefined> {
	const result =
		await browser.storage.session.get<Record<string, unknown>>(
			SESSION_WRAP_KEY
		);
	return result['session:passwordWrap'] as string | undefined;
}

export async function savePasswordWrap(passwordWrap: string): Promise<void> {
	await browser.storage.session.set({ [SESSION_WRAP_KEY]: passwordWrap });
}

// Returns the vault key of a still valid session, otherwise null and removes
// what is left of it. Call inside the session lock: unlocked, the removal could
// hit a session that another page has just written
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

// Call inside the session lock
export async function clearSession(): Promise<void> {
	await browser.storage.session.remove([
		SESSION_KEY,
		SESSION_EXPIRES_KEY,
		SESSION_WRAP_KEY,
	]);
	await browser.alarms.clear(SESSION_ALARM);
}

export function endSession(): Promise<void> {
	return withSessionLock(clearSession);
}

// The alarm may belong to an expiry which has been extended since
export function onSessionAlarm(): Promise<void> {
	return withSessionLock(async () => {
		if (!(await loadSession())) return;
		const result =
			await browser.storage.session.get<Record<string, unknown>>(
				SESSION_EXPIRES_KEY
			);
		const expiresAt = result['session:expiresAt'] as number;
		if (expiresAt !== UNTIL_BROWSER_CLOSES)
			await browser.alarms.create(SESSION_ALARM, { when: expiresAt });
	});
}
