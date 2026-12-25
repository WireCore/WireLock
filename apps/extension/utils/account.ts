// The login itself, at the server the user saw (`origin`): what is typed here is
// for no other one
import {
	ConnectError,
	currentLogin,
	expireToken,
	request,
	signedOut,
} from './server';

export interface User {
	isAdmin: boolean;
	hasTwoFactor: boolean;
}

export interface Invite {
	id: string;
	code: string;
	// Only for this one
	email: string | null;
	expiresAt: string;
	usedAt: string | null;
}

const isObject = (value: unknown): value is object =>
	typeof value === 'object' && value !== null;

async function requestAt<T>(
	origin: string,
	method: Parameters<typeof request>[0],
	path: string,
	body?: object,
	check?: (answer: unknown) => answer is T
): Promise<T> {
	const login = await currentLogin();
	if (login.origin !== origin) throw new ConnectError('changed');
	return request(method, path, body, check, login);
}

const isSession = (value: unknown): value is { user: object } | null =>
	value === null ||
	(isObject(value) && isObject(Reflect.get(value, 'user') as unknown));

export async function readUser(): Promise<User> {
	const login = await currentLogin();
	const answer = await request(
		'GET',
		'/api/auth/get-session',
		undefined,
		isSession,
		login
	);
	if (!answer) {
		await expireToken(login.token);
		throw signedOut();
	}
	return {
		isAdmin: Reflect.get(answer.user, 'role') === 'admin',
		hasTwoFactor: Reflect.get(answer.user, 'twoFactorEnabled') === true,
	};
}

// The next four want a fresh session: `useFresh`. Changing the password, and
// switching the second factor on or off, brings a new token, which `request`
// stores. If that answer is lost, the old one is dead.

// Also ends the sessions of all other devices
export const changeLoginPassword = (
	origin: string,
	currentPassword: string,
	newPassword: string
) =>
	requestAt(origin, 'POST', '/api/auth/change-password', {
		currentPassword,
		newPassword,
	});

const isTwoFactor = (
	value: unknown
): value is { totpURI: string; backupCodes: string[] } =>
	isObject(value) &&
	URL.canParse(String(Reflect.get(value, 'totpURI'))) &&
	Array.isArray(Reflect.get(value, 'backupCodes'));

// Counts only after `verifyTwoFactor`; until then a new one replaces it
export const startTwoFactor = (origin: string, password: string) =>
	requestAt(
		origin,
		'POST',
		'/api/auth/two-factor/enable',
		{ password },
		isTwoFactor
	);

export const verifyTwoFactor = (origin: string, code: string) =>
	requestAt(origin, 'POST', '/api/auth/two-factor/verify-totp', { code });

export const stopTwoFactor = (origin: string, password: string) =>
	requestAt(origin, 'POST', '/api/auth/two-factor/disable', { password });

// Only for the admin, else `A-NATR`
const INVITES = '/api/v1/invites';

const isInvite = (value: unknown): value is Invite =>
	isObject(value) &&
	['id', 'code', 'expiresAt'].every(
		(name) => typeof Reflect.get(value, name) === 'string'
	) &&
	['email', 'usedAt'].every((name) =>
		['string', 'object'].includes(typeof Reflect.get(value, name))
	);
const isInvites = (value: unknown): value is Invite[] =>
	Array.isArray(value) && value.every(isInvite);

export const listInvites = (origin: string) =>
	requestAt(origin, 'GET', INVITES, undefined, isInvites);

export const createInvite = (origin: string, email?: string) =>
	requestAt(origin, 'POST', INVITES, email ? { email } : {}, isInvite);

export const removeInvite = (origin: string, id: string) =>
	requestAt(origin, 'DELETE', `${INVITES}/${encodeURIComponent(id)}`);
