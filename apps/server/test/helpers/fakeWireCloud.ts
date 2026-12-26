import { createHash, randomBytes } from 'node:crypto';
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import {
	exportJWK,
	generateKeyPair,
	SignJWT,
	type CryptoKey,
	type JWK,
} from 'jose';

export interface Account {
	sub: string;
	email: string;
	name?: string;
	/// The claim `wc`. WireCloud also says there, in `wc.error`, why somebody
	/// has no access.
	wc?: unknown;
}

/// What the next `authorize` answers: at once, as if the person was signed in.
/// `error` is a refusal by OAuth, such as `access_denied`.
export type Next = Account | { error: string };

/// What an admin token has other than a good one.
export interface AdminTokenChanges {
	alg?: string;
	kid?: string;
	key?: CryptoKey;
	typ?: string;
	iss?: string;
	aud?: string;
	/// In seconds
	iat?: number;
	ttl?: number;
}

export interface FakeWireCloud {
	/// `WIRECLOUD_TOOL_ISSUER`; `WIRECLOUD_ISSUER` is `<url>/api/auth`.
	url: string;
	/// The public keys for admin tokens, to add others.
	toolKeys: JWK[];
	setNext(next: Next): void;
	adminToken(scope: string, changes?: AdminTokenChanges): Promise<string>;
	stop(): Promise<void>;
}

export const CLIENT_ID = 'wirelock';
export const CLIENT_SECRET = 'fake-client-secret';

interface Grant {
	account: Account;
	redirectUri: string;
	challenge: string;
	nonce?: string;
}

const now = () => Math.floor(Date.now() / 1000);

export async function makeKey(alg: string, kid: string) {
	const { publicKey, privateKey } = await generateKeyPair(alg);
	const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg, use: 'sig' };
	return { privateKey, jwk };
}

async function bodyOf(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString();
}

/// A WireCloud for the tool at `toolUrl` (its `PUBLIC_URL`). In a process of its
/// own, `POST /test/next` and `POST /test/admin-token` do what `setNext` and
/// `adminToken` do. After `POST /test/page` with `true`, `authorize` shows a page
/// with a link, as to someone who is not signed in there. With
/// `prompt=select_account` it always does: there one chooses the account.
export async function start({
	port = 0,
	toolUrl = 'http://localhost:8100',
} = {}): Promise<FakeWireCloud> {
	const oidc = await makeKey('EdDSA', 'oidc');
	const tool = await makeKey('EdDSA', 'tool');
	const toolKeys = [tool.jwk];
	const callback = `${toolUrl}/api/v1/auth/wirecloud/callback`;
	const client = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`);
	const codes = new Map<string, Grant>();
	let next: Next | undefined;
	let hasPage = false;

	function authorize(query: URLSearchParams): string | undefined {
		const state = query.get('state') ?? '';
		const challenge = query.get('code_challenge');
		if (
			!next ||
			!challenge ||
			state.length < 8 ||
			query.get('client_id') !== CLIENT_ID ||
			query.get('redirect_uri') !== callback ||
			query.get('response_type') !== 'code' ||
			query.get('code_challenge_method') !== 'S256' ||
			!query.get('scope')?.split(' ').includes('openid')
		)
			return;
		const back = new URL(callback);
		if ('error' in next) back.searchParams.set('error', next.error);
		else {
			const code = randomBytes(16).toString('base64url');
			codes.set(code, {
				account: next,
				redirectUri: callback,
				challenge,
				nonce: query.get('nonce') ?? undefined,
			});
			back.searchParams.set('code', code);
		}
		back.searchParams.set('state', state);
		back.searchParams.set('iss', issuer);
		return back.href;
	}

	function idToken({ account, nonce }: Grant): Promise<string> {
		const { sub, ...claims } = account;
		return new SignJWT({ ...claims, email_verified: true, nonce })
			.setProtectedHeader({ alg: 'EdDSA', kid: 'oidc', typ: 'JWT' })
			.setIssuer(issuer)
			.setSubject(sub)
			.setAudience(CLIENT_ID)
			.setIssuedAt()
			.setExpirationTime('5 minutes')
			.sign(oidc.privateKey);
	}

	function adminToken(scope: string, changes: AdminTokenChanges = {}) {
		const { alg = 'EdDSA', kid = 'tool', typ = 'wc-admin' } = changes;
		const { iat = now(), ttl = 300, key = tool.privateKey } = changes;
		return new SignJWT({ scope })
			.setProtectedHeader({ alg, kid, typ })
			.setIssuer(changes.iss ?? url)
			.setSubject('wirecloud')
			.setAudience(changes.aud ?? toolUrl)
			.setIssuedAt(iat)
			.setExpirationTime(iat + ttl)
			.setJti(randomBytes(16).toString('hex'))
			.sign(key);
	}

	async function handle(request: IncomingMessage, response: ServerResponse) {
		const send = (status: number, json: unknown) =>
			response
				.writeHead(status, { 'content-type': 'application/json' })
				.end(JSON.stringify(json));
		const { pathname, searchParams } = new URL(request.url!, url);
		switch (`${request.method} ${pathname}`) {
			case 'GET /api/auth/.well-known/openid-configuration':
				return send(200, {
					issuer,
					authorization_endpoint: `${issuer}/oauth2/authorize`,
					token_endpoint: `${issuer}/oauth2/token`,
					jwks_uri: `${issuer}/jwks`,
					scopes_supported: ['openid', 'profile', 'email'],
					response_types_supported: ['code'],
					grant_types_supported: ['authorization_code'],
					token_endpoint_auth_methods_supported: [
						'client_secret_basic',
					],
					code_challenge_methods_supported: ['S256'],
					authorization_response_iss_parameter_supported: true,
					subject_types_supported: ['public'],
					id_token_signing_alg_values_supported: ['EdDSA'],
				});
			case 'GET /api/auth/jwks':
				return send(200, { keys: [oidc.jwk] });
			case 'GET /.well-known/jwks.json':
				return send(200, { keys: toolKeys });
			case 'GET /api/auth/oauth2/authorize': {
				const location = authorize(searchParams);
				if (!location) return send(400, { error: 'invalid_request' });
				if (hasPage || searchParams.get('prompt') === 'select_account')
					return response
						.writeHead(200, { 'content-type': 'text/html' })
						.end(
							`<!doctype html><title>WireCloud</title><a href="${location.replaceAll('&', '&amp;')}">Sign in</a>`
						);
				return response.writeHead(302, { location }).end();
			}
			case 'POST /api/auth/oauth2/token': {
				const { authorization } = request.headers;
				if (authorization !== `Basic ${client.toString('base64')}`)
					return send(401, { error: 'invalid_client' });
				const form = new URLSearchParams(await bodyOf(request));
				const code = form.get('code') ?? '';
				const grant = codes.get(code);
				codes.delete(code);
				const challenge = createHash('sha256')
					.update(form.get('code_verifier') ?? '')
					.digest('base64url');
				if (
					form.get('grant_type') !== 'authorization_code' ||
					form.get('redirect_uri') !== grant?.redirectUri ||
					challenge !== grant?.challenge
				)
					return send(400, { error: 'invalid_grant' });
				return send(200, {
					access_token: randomBytes(24).toString('base64url'),
					token_type: 'Bearer',
					expires_in: 300,
					id_token: await idToken(grant),
				});
			}
			case 'POST /test/next':
				next = JSON.parse(await bodyOf(request)) as Next;
				return send(200, {});
			case 'POST /test/page':
				hasPage = (await bodyOf(request)) === 'true';
				return send(200, {});
			case 'POST /test/admin-token': {
				const { scope } = JSON.parse(await bodyOf(request)) as {
					scope: string;
				};
				return send(200, { token: await adminToken(scope) });
			}
			default:
				return send(404, { error: 'not_found' });
		}
	}

	const server = createServer((request, response) => {
		handle(request, response).catch((error: unknown) => {
			if (response.headersSent) response.destroy();
			else response.writeHead(500).end(String(error));
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, '127.0.0.1', resolve);
	});
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const issuer = `${url}/api/auth`;

	return {
		url,
		toolKeys,
		setNext: (value) => (next = value),
		adminToken,
		stop: () =>
			new Promise((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
				server.closeAllConnections();
			}),
	};
}
