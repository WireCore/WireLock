import { computed, ref, shallowRef } from 'vue';
import { StorageError } from '../utils/records';
import { report } from '../utils/report';
import {
	ConnectError,
	authRequest,
	confirmFresh,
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
	statusItem,
	updateStatus,
	withSyncLock,
	type SyncStatus,
} from '../utils/syncRunner';
import { storedMethod, withItemsLock, withVaultLock } from '../utils/vault';

export type ServerState = 'connected' | 'offline' | 'signedOut';

// Singletons per page
const _login = shallowRef<Login | null>(null);
const _status = shallowRef<SyncStatus>({});
const _online = ref(true);
// Between the two steps of a sign-in. A closed window starts again.
let step: { origin: string; email: string; challenge: string } | undefined;
let started: Promise<void> | undefined;

const _state = computed<ServerState>(() => {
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
	await updateLogin(() => ({ origin, token: null }));
	if (before && !isUsed(before))
		await browser.permissions
			.remove(permissionOf(before.origin))
			.catch(report);
	return instance;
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
	// Nobody waits for it, and the server forgets the session after 30 days
	if (old) void endToken(origin, old).catch(report);
	// What failed before counts no more
	await updateStatus(({ owner, toConfirm, lostVaults }) => ({
		owner,
		toConfirm,
		lostVaults,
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

// What signing out would lose, the worst first
async function lossOf(): Promise<
	'keysMissing' | 'unsent' | 'keysOlder' | undefined
> {
	if (!(await copyAccountId())) return undefined;
	const { keys } = await statusItem.getValue();
	if (keys === 'missing') return 'keysMissing';
	if (Object.keys(await readPending()).length > 0) return 'unsent';
	return keys === 'older' ? 'keysOlder' : undefined;
}

// Removes the copy, the login and the permission. If something would be lost,
// only on `discard`, after the user was asked: the code of the `StorageError`
// says what, as `lossOf`.
async function signOut(discard = false): Promise<void> {
	const login = await withSyncLock(async () => {
		const login = await loginItem.getValue();
		await withVaultLock(() =>
			withItemsLock(async () => {
				const loss = await lossOf();
				if (loss && !discard) throw new StorageError(loss);
				// The session may belong to a vault which lies elsewhere
				if ((await storedMethod()) === 'server') await endSession();
				await removeCopy();
				await statusItem.removeValue();
			})
		);
		await updateLogin(() => null);
		return login;
	});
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
