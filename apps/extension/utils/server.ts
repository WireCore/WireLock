// The login at the server of the user, and what goes there beside the sync
import {
	ApiError,
	Unreachable,
	createCall,
	isKeys,
	type KeysDto,
	type VaultState,
} from '@wirelock/client';
import {
	proofTag,
	type AccountRecord,
	type UserKey,
	type VaultRecord,
} from '@wirelock/core';
import { storage } from 'wxt/utils/storage';
import { language, resolveLanguage } from './preferences';
import { report } from './report';
import { withSessionLock } from './session';

// `token` null: signed out, or not signed in yet. It is sent to `origin` only.
export interface Login {
	origin: string;
	email?: string;
	token: string | null;
	// Through WireCloud: there is no login password, and `id` is the person. The
	// address can change and go to somebody else.
	cloud?: true;
	id?: string;
	// Connected elsewhere since, not signed in there yet: the person of WireCloud
	// whose copy is here
	left?: Omit<Login, 'left'>;
}

// The server which WireCore runs in WireCloud. A build for another one changes it here
export const CLOUD_SERVER = 'https://wirelock.wirecore.net';

export const loginItem = storage.defineItem<Login>('local:srv:session');

// Whose login it is, also after a new address in WireCloud
export const ownerOf = ({
	origin,
	email = '',
	cloud,
	id,
}: Pick<Login, 'origin' | 'email' | 'cloud' | 'id'>) =>
	`${cloud && id ? id : email} ${origin}`;

export interface Instance {
	wirelock: 'server';
	version: string;
	authMode: 'local' | 'wirecloud';
	// `wirecloud`: always `closed`
	registration: 'setup' | 'invite' | 'open' | 'closed';
	mail: boolean;
	// The app of WireCloud, for links
	wirecloudUrl?: string;
}

type ConnectCode =
	// Not an address, or one with more than a host and a port
	| 'address'
	// `http` is for this device only
	| 'insecure'
	// The user refuses the permission
	| 'denied'
	// No answer, or one which leads elsewhere
	| 'unreachable'
	// Something else than a WireLock server
	| 'foreign'
	// Another window has signed out, or connected elsewhere
	| 'changed'
	// The server has changed between own accounts and WireCloud
	| 'otherWay';

export class ConnectError extends Error {
	readonly code: ConnectCode;

	constructor(code: ConnectCode) {
		super(code);
		this.name = 'ConnectError';
		this.code = code;
	}
}

// The user waits for these answers, and other windows for the vault lock
const TIMEOUT = 20_000;

const isThisDevice = (hostname: string) =>
	['localhost', '127.0.0.1'].includes(hostname);

export function normalizeAddress(input: string): string {
	const text = input.trim();
	const url = URL.parse(
		/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`
	);
	if (
		!url ||
		!['https:', 'http:'].includes(url.protocol) ||
		url.href !== `${url.origin}/` ||
		// `*` would ask for every site
		!/^([a-z\d.-]+|\[[a-f\d:.]+\])$/.test(url.hostname)
	)
		throw new ConnectError('address');
	if (url.protocol === 'http:' && !isThisDevice(url.hostname))
		throw new ConnectError('insecure');
	return url.origin;
}

// To show it; empty if it is no address
export function hostOf(address: string): string {
	try {
		return new URL(normalizeAddress(address)).host;
	} catch {
		return '';
	}
}

// Without the port: Firefox takes none in a pattern
export function permissionOf(origin: string) {
	const { protocol, hostname } = new URL(origin);
	return { origins: [`${protocol}//${hostname}/*`] };
}

// `seen` gets the headers of the answer
const send =
	(
		headers: Record<string, string> = {},
		seen: (headers: Headers) => void = () => {},
		timeout = TIMEOUT
	): NonNullable<Parameters<typeof createCall>[2]> =>
	async (url, init) => {
		const response = await fetch(url, {
			...init,
			headers: {
				...init.headers,
				...headers,
				// In which the server writes its mails
				'accept-language': resolveLanguage(
					await language.getValue(),
					navigator.language
				),
			},
			signal: AbortSignal.timeout(timeout),
		});
		seen(response.headers);
		return response;
	};

const isObject = (value: unknown): value is object =>
	typeof value === 'object' && value !== null;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- names the type
const anything = (value: unknown): value is unknown => true;

// It is opened as a link
function isLink(value: unknown): boolean {
	const url = typeof value === 'string' ? URL.parse(value) : null;
	return (
		!!url &&
		!url.username &&
		!url.password &&
		(url.protocol === 'https:' ||
			(url.protocol === 'http:' && isThisDevice(url.hostname)))
	);
}

function isInstance(value: unknown): value is Instance {
	if (!isObject(value)) return false;
	const { wirelock, version, authMode, registration, mail, wirecloudUrl } =
		value as Partial<Instance>;
	return (
		wirelock === 'server' &&
		typeof version === 'string' &&
		(authMode === 'wirecloud'
			? registration === 'closed'
			: authMode === 'local' &&
				['setup', 'invite', 'open'].includes(registration!)) &&
		typeof mail === 'boolean' &&
		(wirecloudUrl === undefined || isLink(wirecloudUrl))
	);
}

export async function readInstance(origin: string): Promise<Instance> {
	const call = createCall(origin, async () => null, send());
	try {
		return await call('GET', '/api/v1/instance', undefined, isInstance);
	} catch (error) {
		throw new ConnectError(
			error instanceof ApiError &&
				error.status < 500 &&
				error.status !== 429
				? 'foreign'
				: 'unreachable'
		);
	}
}

// Changes the login as it is stored now
export async function updateLogin(
	change: (now: Login | null) => Login | null | Promise<Login | null>
): Promise<void> {
	await withSessionLock(async () => {
		const now = await loginItem.getValue();
		const next = await change(now);
		if (next !== now) await loginItem.setValue(next);
	});
}

export const signedOut = () => new ApiError('A-UA', 401);

export async function currentLogin(): Promise<Login & { token: string }> {
	const login = await loginItem.getValue();
	if (!login?.token) throw signedOut();
	return { ...login, token: login.token };
}

// The server does not know the token any more. Another window can have a new one.
export const expireToken = (token: string): Promise<void> =>
	updateLogin((now) =>
		now?.token === token ? { ...now, token: null } : now
	);

type Method = Parameters<ReturnType<typeof createCall>>[0];

// A request with the login as it is now, or with `login`
export async function request<T = unknown>(
	method: Method,
	path: string,
	body?: unknown,
	check: (answer: unknown) => answer is T = anything as never,
	login?: Login & { token: string },
	timeout?: number
): Promise<T> {
	const used = login ?? (await currentLogin());
	const { origin, token } = used;
	let next: string | null = null;
	const call = createCall(
		origin,
		async () => token,
		send({}, (headers) => (next = headers.get('set-auth-token')), timeout)
	);
	try {
		return await call(method, path, body, check);
	} catch (error) {
		if (error instanceof ApiError && error.code === 'A-UA')
			await expireToken(token);
		throw error;
	} finally {
		// The old one is dead then
		if (next !== null)
			await updateLogin((now) =>
				now && ownerOf(now) === ownerOf(used)
					? { ...now, token: next }
					: now
			);
	}
}

// A request to `/api/auth/` without the login: a token would take precedence
// over `challenge`, also a dead one
export async function authRequest(
	origin: string,
	path: string,
	body: object,
	challenge?: string
): Promise<{ token: string | null; challenge: string | null }> {
	let headers = new Headers();
	const call = createCall(
		origin,
		async () => null,
		send(
			challenge ? { 'x-two-factor-token': challenge } : {},
			(seen) => (headers = seen)
		)
	);
	await call('POST', `/api/auth/${path}`, body, anything);
	return {
		token: headers.get('set-auth-token'),
		challenge: headers.get('set-two-factor-token'),
	};
}

// The second step: a code of the app, else one of the backup codes
export async function verifyCode(
	origin: string,
	challenge: string,
	code: string
): Promise<string> {
	const digits = code.replace(/\s/g, '');
	const isTotp = /^\d{6}$/.test(digits);
	const { token } = await authRequest(
		origin,
		`two-factor/${isTotp ? 'verify-totp' : 'verify-backup-code'}`,
		{ code: isTotp ? digits : code.trim() },
		challenge
	);
	if (!token) throw new Unreachable();
	return token;
}

// The end of a sign-in through WireCloud: the code counts once
export async function redeemCode(
	origin: string,
	code: string,
	verifier: string
): Promise<{ id: string; email: string; token: string }> {
	let token: string | null = null;
	const call = createCall(
		origin,
		async () => null,
		send({}, (headers) => (token = headers.get('set-auth-token')))
	);
	const { id, email } = await call(
		'POST',
		'/api/v1/auth/wirecloud/token',
		{ code, verifier },
		isPerson
	);
	if (!token) throw new Unreachable();
	return { id, email, token };
}
const isPerson = (value: unknown): value is { id: string; email: string } =>
	isObject(value) &&
	['id', 'email'].every((name) => {
		const text: unknown = Reflect.get(value, name);
		return typeof text === 'string' && /^\S{1,320}$/.test(text);
	});

// Signs in once more, as the server wants it before it changes an account.
// 'code': it also needs one of the second factor, nothing has changed. Also signs
// in again if the session is over. `origin`: the server which the user saw.
export async function confirmFresh(
	origin: string,
	password: string,
	code?: string
): Promise<'done' | 'code'> {
	const { origin: stored, email } = (await loginItem.getValue()) ?? {};
	if (!stored || !email) throw signedOut();
	if (stored !== origin) throw new ConnectError('changed');
	const first = await authRequest(origin, 'sign-in/email', {
		email,
		password,
	});
	if (first.challenge && !code) return 'code';
	const token = first.challenge
		? await verifyCode(origin, first.challenge, code!)
		: first.token;
	if (!token) throw new Unreachable();
	let old: string | null = null;
	let isSame = false;
	await updateLogin((now) => {
		isSame = now?.origin === origin && now.email === email;
		if (!isSame) return now;
		old = now!.token;
		return { ...now!, token };
	});
	if (!isSame) {
		await endToken(origin, token).catch(report);
		throw new ConnectError('changed');
	}
	if (old) await endToken(origin, old).catch(report);
	return 'done';
}

export async function endToken(origin: string, token: string): Promise<void> {
	const call = createCall(origin, async () => token, send());
	await call('POST', '/api/auth/sign-out', undefined, anything);
}

const KEYS = '/api/v1/keys/me';

// `null`: the login has no account yet
export async function readKeys(
	login?: Login & { token: string }
): Promise<KeysDto | null> {
	return request('GET', KEYS, undefined, isKeys, login).catch(
		(error: unknown) => {
			if (error instanceof ApiError && error.code === 'K-NF') return null;
			throw error;
		}
	);
}

// A new account, or one which the server has lost, with its vaults. `again` only
// for a move which the user has started: it undoes a deletion. Returns the
// revision.
export async function createKeys(
	accountId: string,
	record: AccountRecord,
	vaults: Map<string, VaultRecord>,
	login?: Login & { token: string },
	again = false
): Promise<number> {
	const body = {
		accountId,
		record,
		vaults: [...vaults].map(([id, { key, name }]) => ({ id, key, name })),
		...(again && { again }),
	};
	return (await request('POST', KEYS, body, isRevision, login)).revision;
}

const isRevision = (value: unknown): value is { revision: number } =>
	isObject(value) && Number.isSafeInteger(Reflect.get(value, 'revision'));
const isChallenge = (
	value: unknown
): value is { id: string; serverPublicKey: string; nonce: string } =>
	isObject(value) &&
	['id', 'serverPublicKey', 'nonce'].every(
		(name) => typeof Reflect.get(value, name) === 'string'
	);

export type KeyChange = Partial<
	Pick<AccountRecord, 'password' | 'recovery' | 'pending'>
>;

// That this device has the user key. It counts only for the session it was made
// in: once for a change of the account, 10 minutes for keys of organisations. `keyId`: of
// a key from before a recovery.
export async function prove(
	userKey: UserKey,
	login?: Login & { token: string },
	keyId?: number
): Promise<void> {
	const { id, serverPublicKey, nonce } = await request(
		'POST',
		`${KEYS}/proof/challenge`,
		keyId === undefined ? undefined : { keyId },
		isChallenge,
		login
	);
	const tag = await proofTag(userKey, serverPublicKey, nonce);
	await request('POST', `${KEYS}/proof`, { id, tag }, undefined, login);
}

// Returns the new revision
export async function changeKeys(
	userKey: UserKey,
	revision: number,
	change: KeyChange,
	login?: Login & { token: string }
): Promise<number> {
	await prove(userKey, login);
	const body = { revision, change };
	const answer = await request('PUT', KEYS, body, isRevision, login);
	return answer.revision;
}

export async function clearPending(
	revision: number,
	login?: Login & { token: string }
): Promise<number> {
	const body = { revision, pending: null };
	const path = `${KEYS}/pending`;
	return (await request('PUT', path, body, isRevision, login)).revision;
}

// What a device has of the account, as the last sync has left it
export interface SeenAccount {
	revision: number;
	vaults: Record<string, VaultState>;
}

// `K-NF`: an earlier request has arrived. With `seen`, the server refuses if it
// has something else by now: `S-CF`.
export async function deleteKeys(seen?: SeenAccount): Promise<void> {
	await request('DELETE', KEYS, seen).catch((error: unknown) => {
		if (!(error instanceof ApiError && error.code === 'K-NF')) throw error;
	});
}
