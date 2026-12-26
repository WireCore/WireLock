import { createHash, createHmac } from 'node:crypto';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { z } from 'zod';
import { env } from '../lib/env.js';
import { fetchJson } from './http.js';

/// The settings, which only the mode `wirecloud` has.
export function settings() {
	if (env.AUTH_MODE !== 'wirecloud') throw new Error('not in this mode');
	return env;
}

/// An id of WireCloud. Without spaces, which the database ignores at the end.
export const externalId = z.string().regex(/^[\x21-\x7e]{1,191}$/);

const callback = () => `${env.PUBLIC_URL}/api/v1/auth/wirecloud/callback`;

export const s256 = (text: string) =>
	createHash('sha256').update(text).digest('base64url');

/// The values of one sign-in at WireCloud. They follow from the secret in the
/// cookie, so only the browser that started it can finish it, and the database
/// has none of them.
export function valuesOf(secret: string) {
	const derive = (name: string) =>
		createHmac('sha256', secret).update(name).digest('base64url');
	return {
		state: derive('state'),
		nonce: derive('nonce'),
		verifier: derive('verifier'),
	};
}

/// WireCloud's endpoints, by its own description. Asked each time: a sign-in
/// needs WireCloud anyway.
export async function discover() {
	const issuer = settings().WIRECLOUD_ISSUER;
	const { origin } = new URL(issuer);
	const endpoint = z.url().refine((url) => new URL(url).origin === origin);
	return z
		.object({
			issuer: z.literal(issuer),
			authorization_endpoint: endpoint,
			token_endpoint: endpoint,
			jwks_uri: endpoint,
			authorization_response_iss_parameter_supported: z
				.boolean()
				.default(false),
		})
		.parse(
			await fetchJson(
				`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`
			)
		);
}

/// Where the person signs in.
export async function authorizeUrl(
	secret: string,
	prompt?: 'select_account'
): Promise<string> {
	const { state, nonce, verifier } = valuesOf(secret);
	const url = new URL((await discover()).authorization_endpoint);
	const params = {
		response_type: 'code',
		client_id: settings().WIRECLOUD_CLIENT_ID,
		redirect_uri: callback(),
		scope: 'openid profile email',
		state,
		nonce,
		code_challenge: s256(verifier),
		code_challenge_method: 'S256',
		...(prompt && { prompt }),
	};
	for (const [name, value] of Object.entries(params)) {
		url.searchParams.set(name, value);
	}
	return url.href;
}

const claims = z.object({
	sub: externalId,
	email: z.email().max(255).toLowerCase(),
	name: z.string().default(''),
	/// When WireCloud issued it, in seconds; `jwtVerify` insists on it.
	iat: z.number(),
	/// The contract, see `contract.ts`
	wc: z.unknown(),
});
export type Claims = z.infer<typeof claims>;

/// Exchanges WireCloud's code and returns what the ID token says, once it is
/// verified. No token leaves this function.
export async function exchange(
	code: string,
	secret: string,
	{ token_endpoint, jwks_uri }: Awaited<ReturnType<typeof discover>>
): Promise<Claims> {
	const {
		WIRECLOUD_ISSUER: issuer,
		WIRECLOUD_CLIENT_ID: audience,
		WIRECLOUD_CLIENT_SECRET,
	} = settings();
	const { nonce, verifier } = valuesOf(secret);
	const basic = Buffer.from(`${audience}:${WIRECLOUD_CLIENT_SECRET}`);
	const { id_token } = z.object({ id_token: z.string() }).parse(
		await fetchJson(token_endpoint, {
			method: 'POST',
			headers: { authorization: `Basic ${basic.toString('base64')}` },
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				code,
				redirect_uri: callback(),
				code_verifier: verifier,
			}),
		})
	);
	const keys = createLocalJWKSet(
		(await fetchJson(jwks_uri)) as JSONWebKeySet
	);
	const { payload } = await jwtVerify(id_token, keys, {
		algorithms: ['EdDSA', 'ES256'],
		issuer,
		audience,
		requiredClaims: ['sub', 'exp'],
		// Also refuses one without `iat` or from the future
		maxTokenAge: 600,
		clockTolerance: 60,
	});
	// jose is content if one of several fits.
	if ([payload.aud].flat().length !== 1) throw new Error('other audiences');
	if (payload.nonce !== nonce) throw new Error('other nonce');
	return claims.parse(payload);
}
