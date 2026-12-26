import { createRemoteJWKSet, jwtVerify } from 'jose';
import { env } from '../lib/env.js';

const MAX_LIFETIME_S = 300;

let keys: ReturnType<typeof createRemoteJWKSet> | undefined;

/// WireCloud's keys, kept in memory. An unknown `kid` loads them again, at most
/// every 30 seconds.
const keysAt = (url: string) =>
	(keys ??= createRemoteJWKSet(new URL(url), { cooldownDuration: 30_000 }));

/// Whether `authorization` has a token with which WireCloud itself may do
/// `scope` here. The tokens of people never pass.
export async function verifyAdminToken(
	authorization: string | undefined,
	scope: string
): Promise<boolean> {
	const token = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
	if (!token || env.AUTH_MODE !== 'wirecloud') return false;
	const issuer = env.WIRECLOUD_TOOL_ISSUER;
	const url = env.WIRECLOUD_JWKS_URL ?? `${issuer}/.well-known/jwks.json`;
	try {
		const { payload } = await jwtVerify(token, keysAt(url), {
			algorithms: ['EdDSA'],
			typ: 'wc-admin',
			issuer,
			audience: env.PUBLIC_URL,
			requiredClaims: ['exp'],
			// Also refuses one without `iat` or from the future
			maxTokenAge: MAX_LIFETIME_S,
			clockTolerance: 60,
		});
		return (
			payload.exp! - payload.iat! <= MAX_LIFETIME_S &&
			typeof payload.scope === 'string' &&
			payload.scope.split(' ').includes(scope)
		);
	} catch {
		return false;
	}
}
