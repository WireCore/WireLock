import { storage } from 'wxt/utils/storage';

// The user key of the unlocked account and the id of that account.
// storage.session only lives in memory and is discarded when the browser quits.
export const SESSION_KEY = 'session:userKey';
const SESSION_ACCOUNT_KEY = 'session:accountId';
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

export interface Session {
	accountId: string;
	userKey: string;
}

// Without `session` it only extends the current one
export async function saveSession(
	minutes: number,
	session?: Session
): Promise<void> {
	const expiresAt =
		minutes === UNTIL_BROWSER_CLOSES
			? UNTIL_BROWSER_CLOSES
			: Date.now() + minutes * 60_000;
	await browser.storage.session.set({
		...(session && {
			[SESSION_KEY]: session.userKey,
			[SESSION_ACCOUNT_KEY]: session.accountId,
		}),
		[SESSION_EXPIRES_KEY]: expiresAt,
	});
	// Deletes the key in the background even if no page is open anymore
	if (expiresAt === UNTIL_BROWSER_CLOSES)
		await browser.alarms.clear(SESSION_ALARM);
	else await browser.alarms.create(SESSION_ALARM, { when: expiresAt });
}

// Returns a still valid session, otherwise null and removes what is left of
// it. Call inside the session lock: unlocked, the removal could hit a session
// that another page has just written
export async function loadSession(): Promise<Session | null> {
	const result = await browser.storage.session.get<Record<string, unknown>>([
		SESSION_KEY,
		SESSION_ACCOUNT_KEY,
		SESSION_EXPIRES_KEY,
	]);
	/* eslint-disable security/detect-object-injection -- constant keys */
	const userKey = result[SESSION_KEY] as string | undefined;
	const accountId = result[SESSION_ACCOUNT_KEY] as string | undefined;
	const expiresAt = result[SESSION_EXPIRES_KEY] as number | undefined;
	/* eslint-enable security/detect-object-injection */
	if (
		userKey &&
		accountId &&
		expiresAt &&
		(expiresAt === UNTIL_BROWSER_CLOSES || expiresAt > Date.now())
	)
		return { accountId, userKey };
	await clearSession();
	return null;
}

// Call inside the session lock
export async function clearSession(): Promise<void> {
	await browser.storage.session.remove([
		SESSION_KEY,
		SESSION_ACCOUNT_KEY,
		SESSION_EXPIRES_KEY,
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
