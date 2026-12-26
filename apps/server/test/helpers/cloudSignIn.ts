import { createHash } from 'node:crypto';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { cloud } from './cloudEnv.js';
import type { Account, Next } from './fakeWireCloud.js';
import { inject } from './http.js';

export const REDIRECT =
	'https://542ebe07c45afdc374231710ee9f3ace3588ddba.extensions.allizom.org/';
export const VERIFIER = 'v'.repeat(43);
export const STATE = 'state-of-the-extension';
const PATH = '/api/v1/auth/wirecloud';

export const startQuery = {
	redirect_uri: REDIRECT,
	challenge: createHash('sha256').update(VERIFIER).digest('base64url'),
	state: STATE,
};

/// What WireCloud says of someone with private access.
export const contract = (over: object = {}) => ({
	ver: 1,
	memberships: [] as object[],
	private_access: true,
	acr: 'pwd',
	amr: ['pwd'],
	...over,
});
export const refused = (error: string) =>
	contract({ private_access: false, error });
export const company = (id: string, over: object = {}) => ({
	company: id,
	name: `Company ${id}`,
	tool_role: 'member',
	teams: [] as object[],
	...over,
});
export const person = (over: Partial<Account> = {}): Account => ({
	sub: 'acc-1',
	email: 'olga@example.com',
	name: 'Olga',
	wc: contract(),
	...over,
});

type Send = (options: InjectOptions) => Promise<LightMyRequestResponse>;

export const open = (
	query: Record<string, string> = startQuery,
	send: Send = inject
) => send({ url: `${PATH}/start`, query });

/// The header with the cookie that the answer sets.
export const cookieOf = (res: LightMyRequestResponse) => ({
	cookie: String(res.headers['set-cookie']).split(';')[0]!,
});

/// WireCloud signs `next` in; the path to which it sends the browser back.
export async function atCloud(
	opened: LightMyRequestResponse,
	next: Next
): Promise<string> {
	cloud.setNext(next);
	const res = await fetch(opened.headers.location!, { redirect: 'manual' });
	const { pathname, search } = new URL(res.headers.get('location')!);
	return pathname + search;
}

/// The answer to the browser that comes back, and what it brings the extension.
export async function comeBack(
	url: string,
	headers: Record<string, string>,
	send: Send = inject
) {
	const res = await send({ url, headers });
	const { searchParams } = new URL(res.headers.location ?? 'x:');
	return {
		res,
		code: searchParams.get('code') ?? '',
		error: searchParams.get('error'),
	};
}

/// The whole way through the window.
export async function throughWindow(next: Next, send: Send = inject) {
	const opened = await open(startQuery, send);
	return comeBack(await atCloud(opened, next), cookieOf(opened), send);
}

export const redeem = (
	code: string,
	verifier = VERIFIER,
	send: Send = inject
) =>
	send({
		method: 'POST',
		url: `${PATH}/token`,
		payload: { code, verifier },
	});
