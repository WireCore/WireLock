import { computed, ref, shallowRef } from 'vue';
import { storage } from 'wxt/utils/storage';
import type { SyncResult } from '@wirelock/client';
import { StorageError } from '../utils/records';
import { report } from '../utils/report';
import {
	ConnectError,
	authRequest,
	confirmFresh as confirmLogin,
	endToken,
	loginItem,
	normalizeAddress,
	permissionOf,
	readInstance,
	readKeys,
	updateLogin,
	verifyCode,
	type Instance,
	type Login,
} from '../utils/server';
import { copyAccountId, readPending, removeCopy } from '../utils/serverArea';
import { endSession } from '../utils/session';
import {
	askForSync,
	runSync,
	statusItem,
	updateStatus,
	withSyncLock,
	type SyncStatus,
} from '../utils/syncRunner';
import { storedMethod, withItemsLock, withVaultLock } from '../utils/vault';

export type ServerState = 'connected' | 'offline' | 'signedOut';

// The user goes on without the login: until the next one, or until the browser
// is closed
export const withoutLogin = storage.defineItem<boolean>(
	'session:srv:withoutLogin',
	{ fallback: false }
);

// Singletons per page
const _login = shallowRef<Login | null>(null);
const _status = shallowRef<SyncStatus>({});
const _online = ref(true);
const _loaded = ref(false);
// Between the two steps of a sign-in. A closed window starts again.
let step: { origin: string; email: string; challenge: string } | undefined;
let started: Promise<void> | undefined;

const _state = computed<ServerState>(() => {
	// Nothing to say yet
	if (!_loaded.value) return 'connected';
	if (!_login.value?.token) return 'signedOut';
	return !_online.value || _status.value.offlineSince !== undefined
		? 'offline'
		: 'connected';
});

async function load() {
	loginItem.watch((login) => (_login.value = login));
	statusItem.watch((status) => (_status.value = status ?? {}));
	const onLine = () => (_online.value = navigator.onLine !== false);
	onLine();
	window.addEventListener('offline', onLine);
	window.addEventListener('online', () => {
		onLine();
		void askForSync(true);
	});
	_login.value = await loginItem.getValue();
	_status.value = await statusItem.getValue();
	_loaded.value = true;
}

// Once per page
function start(): Promise<void> {
	return (started ??= load());
}

// Call first thing in a click, before any `await`: else the browser does not
// ask. Only the address is kept; signing in is the next step.
async function connect(address: string): Promise<Instance> {
	const origin = normalizeAddress(address);
	const permission = permissionOf(origin);
	const asked = browser.permissions.request(permission);
	const before = await asked.then(async (granted) => {
		if (!granted) throw new ConnectError('denied');
		return loginItem.getValue();
	});
	const isUsed = (login: Login | null) =>
		!!login &&
		permissionOf(login.origin).origins[0] === permission.origins[0];
	const instance = await readInstance(origin).catch(
		async (error: unknown) => {
			if (!isUsed(before))
				await browser.permissions.remove(permission).catch(report);
			throw error;
		}
	);
	if (before?.origin === origin) return instance;
	let old: Login | null = null;
	await updateLogin((now) => {
		old = now;
		return { origin, token: null };
	});
	// Not awaited: that server may be gone
	if (old) void leave(old).catch(report);
	return instance;
}

// Ends the session at a server which is not used any more, then takes the
// permission back, without which nothing would arrive there
async function leave({ origin, token }: Login): Promise<void> {
	if (token) await endToken(origin, token).catch(report);
	const permission = permissionOf(origin);
	const now = await loginItem.getValue();
	if (now && permissionOf(now.origin).origins[0] === permission.origins[0])
		return;
	await browser.permissions.remove(permission);
}

// The functions below take the `origin` which the user saw: another window may
// have connected elsewhere, and a password is for no other server.
async function checkOrigin(origin: string): Promise<void> {
	if ((await loginItem.getValue())?.origin !== origin)
		throw new Error('Not connected');
}

async function enter(origin: string, email: string, token: string) {
	let old: string | null = null;
	// A sync must not fetch a copy between the check and the change
	await withSyncLock(async () => {
		const login = { origin, email, token };
		try {
			const mine = await copyAccountId();
			const keys = mine && (await readKeys(login));
			if (keys && keys.accountId !== mine)
				throw new StorageError('otherAccount');
			await updateLogin((now) => {
				// Another window has connected elsewhere
				if (now?.origin !== origin) throw new Error('Not connected');
				old = now.token;
				return login;
			});
		} catch (error) {
			await endToken(origin, token).catch(report);
			throw error;
		}
	});
	step = undefined;
	await withoutLogin.removeValue();
	// Nobody waits for it, and the server forgets the session after 30 days
	if (old) void endToken(origin, old).catch(report);
	// What failed before counts no more
	await updateStatus(({ owner, toConfirm, lostVaults, keys, stopped }) => ({
		owner,
		stopped,
		toConfirm,
		lostVaults,
		// Until the next sync has an answer, which may never come. The account
		// is the right one, as just checked.
		keys: keys === 'other' ? undefined : keys,
	}));
	await askForSync(true);
}

// 'code': goes on with `verifyTotp`
async function signIn(
	origin: string,
	email: string,
	password: string
): Promise<'signedIn' | 'code'> {
	await checkOrigin(origin);
	const address = email.trim().toLowerCase();
	const { token, challenge } = await authRequest(origin, 'sign-in/email', {
		email: address,
		password,
	});
	if (challenge) {
		step = { origin, email: address, challenge };
		return 'code';
	}
	if (!token) throw new Error('No token');
	await enter(origin, address, token);
	return 'signedIn';
}

// A code of the app or a backup code
async function verifyTotp(code: string): Promise<void> {
	if (!step) throw new Error('Not signing in');
	const { origin, email, challenge } = step;
	await enter(origin, email, await verifyCode(origin, challenge, code));
}

// 'verify': the server has sent a code for `verifyEmail`
async function signUp(
	origin: string,
	email: string,
	password: string,
	inviteCode?: string
): Promise<'signedIn' | 'verify'> {
	await checkOrigin(origin);
	const address = email.trim().toLowerCase();
	const { token } = await authRequest(origin, 'sign-up/email', {
		email: address,
		password,
		...(inviteCode && { inviteCode }),
	});
	if (!token) return 'verify';
	await enter(origin, address, token);
	return 'signedIn';
}

async function post(origin: string, path: string, body: object) {
	await checkOrigin(origin);
	await authRequest(origin, `email-otp/${path}`, body);
}

// Another code for `verifyEmail`
const sendCode = (origin: string, email: string) =>
	post(origin, 'send-verification-otp', {
		email,
		type: 'email-verification',
	});

// Does not sign in: `signIn` follows
const verifyEmail = (origin: string, email: string, otp: string) =>
	post(origin, 'verify-email', { email, otp });

// Always the same answer, also for an address without an account
const requestReset = (origin: string, email: string) =>
	post(origin, 'request-password-reset', { email });

const resetPassword = (
	origin: string,
	email: string,
	otp: string,
	password: string
) => post(origin, 'reset-password', { email, otp, password });

// As in `utils/server.ts`, and what waited for a login goes on
async function confirmFresh(
	...proof: Parameters<typeof confirmLogin>
): Promise<'done' | 'code'> {
	const result = await confirmLogin(...proof);
	if (result === 'done') {
		await withoutLogin.removeValue();
		void askForSync(true);
	}
	return result;
}

// What signing out would lose. `unchecked`: nobody knows what the server has.
export type Loss =
	| 'unchecked'
	| 'otherAccount'
	| 'keysMissing'
	| 'unsent'
	| 'unmerged'
	| 'keysOlder';
// With the `wl1:` keys of `unsent` and `unmerged`
export type Losses = ReadonlyMap<Loss, string[]>;
export class LossError extends Error {
	constructor(readonly losses: Losses) {
		super([...losses.keys()].join());
	}
}

// As far as this device can tell. Empty without a copy.
export async function knownLosses(): Promise<Map<Loss, string[]>> {
	const losses = new Map<Loss, string[]>();
	if (!(await copyAccountId())) return losses;
	const { keys } = await statusItem.getValue();
	if (keys === 'other') losses.set('otherAccount', []);
	if (keys === 'missing') losses.set('keysMissing', []);
	for (const [key, { theirs }] of Object.entries(await readPending())) {
		const loss = theirs ? 'unmerged' : 'unsent';
		losses.set(loss, [...(losses.get(loss) ?? []), key]);
	}
	if (keys === 'older') losses.set('keysOlder', []);
	return losses;
}

const covers = (accepted: Losses, found: Losses): boolean =>
	[...found].every(
		([loss, keys]) =>
			accepted.has(loss) &&
			keys.every((key) => accepted.get(loss)!.includes(key))
	);

// A last sync. `null`: the server cannot tell what it has. Rejects once the user
// does not wait any longer.
async function syncBefore(signal?: AbortSignal): Promise<SyncResult | null> {
	signal?.throwIfAborted();
	const stopped = new Promise<never>((_, reject) =>
		signal?.addEventListener('abort', () => reject(new Error('stopped')))
	);
	try {
		return await Promise.race([runSync(), stopped]);
	} catch (error) {
		signal?.throwIfAborted();
		report(error);
		return null;
	}
}

// Syncs, then removes the copy, the login and the permission. If something would
// be lost, it throws `LossError` with all of it instead. `accepted`: what the
// user was shown and gives up; anything else asks again. `signal`: the user does
// not wait any longer, and nothing is removed.
async function signOut(
	accepted: Losses = new Map(),
	signal?: AbortSignal
): Promise<void> {
	// With these a sync would tell nothing new
	const before = (['unchecked', 'otherAccount'] as const).filter((loss) =>
		accepted.has(loss)
	);
	let wasDeleted = false;
	if (before.length === 0 && (await copyAccountId())) {
		const result = await syncBefore(signal);
		if (!result) before.push('unchecked');
		// The user has to learn that the server has nothing any more. With a
		// copy which stayed, the question says so.
		wasDeleted = !!result?.reset && !(await copyAccountId());
	}
	const login = await withSyncLock(async () => {
		const login = await loginItem.getValue();
		await withVaultLock(() =>
			withItemsLock(async () => {
				const losses: Losses = new Map<Loss, string[]>([
					...before.map((loss): [Loss, string[]] => [loss, []]),
					...(await knownLosses()),
				]);
				if (!covers(accepted, losses)) throw new LossError(losses);
				signal?.throwIfAborted();
				// The session may belong to a vault which lies elsewhere
				if ((await storedMethod()) === 'server') await endSession();
				await removeCopy();
				if (!wasDeleted) await statusItem.removeValue();
			})
		);
		await updateLogin(() => null);
		return login;
	}, signal);
	if (!login) return;
	// The rest is done, and the server forgets the session after 30 days
	if (login.token) await endToken(login.origin, login.token).catch(report);
	await browser.permissions.remove(permissionOf(login.origin)).catch(report);
}

export function useServer() {
	return {
		start,
		state: _state,
		login: _login as Readonly<typeof _login>,
		status: _status as Readonly<typeof _status>,
		connect,
		signIn,
		verifyTotp,
		signUp,
		sendCode,
		verifyEmail,
		requestReset,
		resetPassword,
		confirmFresh,
		signOut,
	};
}
