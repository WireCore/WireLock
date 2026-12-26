import type { FastifyBaseLogger } from 'fastify';
import {
	createLocalJWKSet,
	errors,
	jwtVerify,
	type JSONWebKeySet,
	type JWTVerifyGetKey,
} from 'jose';
import { env } from '../lib/env.js';

const MAX_LIFETIME_S = 300;
const REFRESH_MS = 10 * 60_000;
const RETRY_MS = 30_000;

/// WireCloud's keys, the last ones that could be loaded: unlike those of jose's
/// own `createRemoteJWKSet` they outlast a failure, and failures count towards
/// the 30 seconds too.
let keys: ReturnType<typeof createLocalJWKSet> | undefined;
let loadedAt = -Infinity;
let triedAt = -Infinity;
let loading: Promise<void> | undefined;

async function load(url: string, log: FastifyBaseLogger): Promise<void> {
	try {
		const response = await fetch(url, {
			redirect: 'error',
			signal: AbortSignal.timeout(5_000),
		});
		if (!response.ok) throw new HttpError(response.status);
		keys = createLocalJWKSet((await response.json()) as JSONWebKeySet);
		loadedAt = Date.now();
	} catch (error) {
		log.error({ code: codeOf(error) }, 'keys of WireCloud not loaded');
	}
}

class HttpError extends Error {
	constructor(status: number) {
		super();
		this.name = `HTTP ${status}`;
	}
}

/// Such as `ECONNREFUSED`, which `fetch` hides in the cause.
function codeOf(error: unknown): string {
	const { name, code, cause } = error as Error & { code?: unknown };
	const inner = (cause as { code?: unknown } | undefined)?.code;
	return [inner, code].find((c) => typeof c === 'string') ?? name;
}

/// Loads the keys, at most every 30 seconds. Who comes meanwhile waits too.
function refresh(url: string, log: FastifyBaseLogger): Promise<void> {
	if (!loading && Date.now() - triedAt >= RETRY_MS) {
		triedAt = Date.now();
		loading = load(url, log).finally(() => (loading = undefined));
	}
	return loading ?? Promise.resolve();
}

const keyFrom =
	(url: string, log: FastifyBaseLogger): JWTVerifyGetKey =>
	async (header, token) => {
		if (Date.now() - loadedAt >= REFRESH_MS) await refresh(url, log);
		try {
			if (keys) return await keys(header, token);
		} catch (error) {
			if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
		}
		await refresh(url, log);
		if (!keys) throw new errors.JWKSNoMatchingKey();
		return keys(header, token);
	};

/// Whether `authorization` has a token with which WireCloud itself may do
/// `scope` here. The tokens of people never pass.
export async function verifyAdminToken(
	authorization: string | undefined,
	scope: string,
	log: FastifyBaseLogger
): Promise<boolean> {
	const token = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
	if (!token || env.AUTH_MODE !== 'wirecloud') return false;
	const issuer = env.WIRECLOUD_TOOL_ISSUER;
	const url =
		env.WIRECLOUD_JWKS_URL ??
		`${issuer.replace(/\/+$/, '')}/.well-known/jwks.json`;
	try {
		const { payload } = await jwtVerify(token, keyFrom(url, log), {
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
