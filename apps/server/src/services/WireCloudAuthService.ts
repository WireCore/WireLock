import { createHash, randomBytes } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import prisma from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';
import { auth, authLog } from '../lib/auth.js';
import { ApiError } from '../lib/errors.js';
import { endSessions, lockUser } from '../wirecloud/access.js';
import {
	applyContract,
	ensureLocalId,
	localIdOf,
	NO_ACCESS,
	parseContract,
	repeated,
} from '../wirecloud/contract.js';
import { codeOf } from '../wirecloud/http.js';
import {
	authorizeUrl,
	discover,
	exchange,
	s256,
	settings,
	valuesOf,
	type Claims,
} from '../wirecloud/oidc.js';
import { registration } from './InstanceService.js';
import { transaction } from './KeyService.js';

type Tx = Prisma.TransactionClient;

export const ATTEMPT_S = 10 * 60;
const CODE_MS = 60_000;

/// Where a sign-in may lead: the published extensions. Others only by
/// `EXTENSION_REDIRECT_URIS`.
const EXTENSIONS = [
	// Chrome Web Store
	'https://kbfhfaiogldnljcdnbfbahdmadnckfob.chromiumapp.org/',
	// Firefox
	'https://542ebe07c45afdc374231710ee9f3ace3588ddba.extensions.allizom.org/',
];

/// Why WireCloud refuses someone. Those with `true` say that the access has
/// ended, the others refuse only this one sign-in: whoever has the password but
/// not the second factor must not be able to sign the person out.
const REFUSALS = new Map([
	['no_grant', true],
	['app_not_available', true],
	['subscription_required', true],
	['account_suspended', true],
	['mfa_required', false],
	['unknown_audience', false],
	['access_denied', false],
]);

/// The sign-in ends with `reason`, which the extension gets.
class Refused extends Error {
	constructor(readonly reason: string) {
		super();
	}
}

const refusal = (reason: string) =>
	REFUSALS.has(reason) ? new Refused(reason) : new Error('unknown refusal');

const newSecret = () => randomBytes(32).toString('base64url');
const hash = (secret: string) =>
	new Uint8Array(createHash('sha256').update(secret).digest());

function withParams(address: string, params: Record<string, string>): string {
	const url = new URL(address);
	for (const [name, value] of Object.entries(params)) {
		url.searchParams.set(name, value);
	}
	return url.href;
}

/// Only what identifies the failure: no token, code or address.
const logFailure = (log: FastifyBaseLogger, error: unknown) =>
	log.error(
		{ err: error, code: codeOf(error) },
		'sign-in through WireCloud failed'
	);

/// Begins a sign-in: where to send the browser, and the secret for its cookie,
/// which is the only thing that can finish it. 400 `V-IP` for an address that is
/// not on the list.
export async function start(
	{
		redirect_uri: redirectUri,
		challenge,
		state,
		prompt,
	}: {
		redirect_uri: string;
		challenge: string;
		state: string;
		prompt?: 'select_account';
	},
	log: FastifyBaseLogger
): Promise<{ location: string; secret?: string }> {
	const allowed = [...EXTENSIONS, ...settings().EXTENSION_REDIRECT_URIS];
	if (!allowed.includes(redirectUri)) throw new ApiError(400, 'V-IP');
	const secret = newSecret();
	let location: string;
	try {
		location = await authorizeUrl(secret, prompt);
	} catch (error) {
		logFailure(log, error);
		return {
			location: withParams(redirectUri, { error: 'failed', state }),
		};
	}
	const expiresAt = new Date(Date.now() + ATTEMPT_S * 1000);
	await prisma.cloudSignIn.create({
		data: { id: hash(secret), redirectUri, challenge, state, expiresAt },
	});
	return { location, secret };
}

/// WireCloud sends the browser back. Uses the attempt up and returns where to go
/// on: to the extension with a code or a reason. 400 `V-IP` if this browser has
/// no such attempt; then there is no address to go to.
export async function finish(
	query: { state?: string; code?: string; error?: string; iss?: string },
	secret: string,
	log: FastifyBaseLogger
): Promise<string> {
	// Else the attempt stays: a page could end that of someone else.
	if (query.state !== valuesOf(secret).state) throw new ApiError(400, 'V-IP');
	const id = hash(secret);
	const attempt = await prisma.cloudSignIn.findUnique({ where: { id } });
	const { count } = await prisma.cloudSignIn.deleteMany({
		where: { id, userId: null, expiresAt: { gt: new Date() } },
	});
	// Of two at the same moment one deletes it.
	if (!attempt?.redirectUri || attempt.state === null || count !== 1)
		throw new ApiError(400, 'V-IP');
	const { redirectUri, state, challenge } = attempt;
	try {
		const code = await signIn(query, secret, challenge, log);
		return withParams(redirectUri, { code, state });
	} catch (error) {
		if (!(error instanceof Refused)) logFailure(log, error);
		const reason = error instanceof Refused ? error.reason : 'failed';
		return withParams(redirectUri, { error: reason, state });
	}
}

/// A code for a session of the person whom WireCloud names.
async function signIn(
	query: { code?: string; error?: string; iss?: string },
	secret: string,
	challenge: string,
	log: FastifyBaseLogger
): Promise<string> {
	const endpoints = await discover();
	if (
		query.iss === undefined
			? endpoints.authorization_response_iss_parameter_supported
			: query.iss !== endpoints.issuer
	)
		throw new Error('other issuer');
	if (query.error !== undefined) throw refusal(query.error);
	if (query.code === undefined) throw new Error('no code');
	const askedAt = new Date();
	const claims = await exchange(query.code, secret, endpoints);
	const contract = parseContract(claims.wc, log);
	if ('denied' in contract) {
		if (REFUSALS.get(contract.denied)) await takeAccess(claims.sub);
		throw refusal(contract.denied);
	}
	const code = newSecret();
	await repeated(async (tx) => {
		const { id: userId, accessEndedAt } = await personOf(tx, claims);
		if (accessEndedAt && accessEndedAt >= askedAt)
			throw new Error('access withdrawn meanwhile');
		const issuedAt = new Date(claims.iat * 1000);
		await applyContract(tx, userId, contract, askedAt, issuedAt);
		// In the same transaction, so that a later withdrawal finds it.
		const expiresAt = new Date(Date.now() + CODE_MS);
		await tx.cloudSignIn.create({
			data: { id: hash(code), userId, challenge, expiresAt },
		});
	});
	return code;
}

/// WireCloud says that the person has no access any more.
const takeAccess = (sub: string) =>
	transaction(async (tx) => {
		const userId = await localIdOf(tx, 'user', sub);
		if (!userId) return;
		await lockUser(tx, userId);
		await applyContract(tx, userId, NO_ACCESS, new Date());
		await endSessions(tx, userId);
	});

/// The account of the person, new at the first sign-in, with the name and
/// address of WireCloud. Only `sub` tells who it is: an account that has the
/// address already is never taken for theirs.
async function personOf(tx: Tx, { sub, email, name }: Claims) {
	const id = await ensureLocalId(tx, 'user', sub);
	await lockUser(tx, id);
	const holder = await tx.user.findUnique({ where: { email } });
	if (holder && holder.id !== id) {
		const issuer = settings().WIRECLOUD_ISSUER;
		const cloud = await tx.externalRef.findFirst({
			where: { issuer, kind: 'user', localId: holder.id },
		});
		if (!cloud) throw new Refused('email_conflict');
		// WireCloud has given it to someone else since. That person gets the
		// new one at the next sign-in.
		// Only if it still has the old one: it may be signing in right now.
		await tx.user.updateMany({
			where: { id: holder.id, email },
			data: { email: `${holder.id}@wirecloud.invalid` },
		});
	}
	return tx.user.upsert({
		where: { id },
		create: { id, email, name },
		update: { email, name },
	});
}

/// A session for the code, `token` as in `set-auth-token`. 401 `WC-CD` if the
/// code is unknown, used, older than 60 seconds or for another verifier; it is
/// used up in any case.
export async function redeem(
	code: string,
	verifier: string,
	log: FastifyBaseLogger
): Promise<{ id: string; email: string; token: string }> {
	const id = hash(code);
	const found = await prisma.cloudSignIn.findUnique({ where: { id } });
	const userId = found?.userId;
	const session =
		userId &&
		(await transaction(async (tx) => {
			await lockUser(tx, userId);
			// Gone if it was used or the access withdrawn meanwhile.
			const { count } = await tx.cloudSignIn.deleteMany({
				where: { id },
			});
			if (
				count !== 1 ||
				found.expiresAt.getTime() <= Date.now() ||
				found.challenge !== s256(verifier)
			)
				return null;
			return { id: userId, ...(await sessionTokenOf(tx, userId, log)) };
		}));
	// Only now: thrown above, it would bring the code back.
	if (!session) throw new ApiError(401, 'WC-CD');
	return session;
}

/// A new session of this account, `token` as in `set-auth-token`.
export async function sessionTokenOf(
	tx: Tx,
	userId: string,
	log: FastifyBaseLogger
): Promise<{ email: string; token: string }> {
	// better-auth writes the session through `tx`.
	const scope = { tx, role: null, created: false };
	const { headers, response } = await registration.run(scope, () =>
		authLog.run(log, () =>
			auth.api.startSession({ body: { userId }, returnHeaders: true })
		)
	);
	const token = headers.get('set-auth-token');
	if (!token) throw new Error('no token');
	return { email: response.email, token };
}

export const clearSignIns = () =>
	prisma.cloudSignIn.deleteMany({ where: { expiresAt: { lt: new Date() } } });
