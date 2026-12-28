import type { FastifyRequest } from 'fastify';
import { auth, authLog } from './auth.js';
import { ApiError } from './errors.js';

const FRESH_MS = 10 * 60_000;

type SignedIn = typeof auth.$Infer.Session;

/// How long a session of a provisioner counts, whatever the other sessions do
const SERVICE_MS = 10 * 60_000;
/// All that a provisioner can ask for with its session. A list of what is allowed, so that
/// a route which is added later is closed to it.
const SERVICE_ROUTES = new Set([
	'POST /api/v1/keys/me/proof/challenge',
	'POST /api/v1/keys/me/proof',
	'POST /api/v1/sync',
	'PUT /api/v1/orgs/:id/keys/mine',
	'GET /api/v1/orgs/:id/vouches',
	'DELETE /api/v1/orgs/:id/vouches/:vouchId',
	'GET /api/v1/orgs/:id/key-requests',
	'POST /api/v1/key-requests/:id/fulfill',
]);

/// Who sends the request, by its signed bearer token only; cookies never count. 403
/// `PV-SVC` for a provisioner outside of `SERVICE_ROUTES`.
export async function sessionOf(
	request: FastifyRequest
): Promise<SignedIn | null> {
	const { authorization } = request.headers;
	if (!authorization) return null;
	const headers = new Headers({ authorization });
	const found = await authLog.run(request.log, () =>
		auth.api.getSession({ headers })
	);
	if (found?.user.role !== 'service') return found;
	if (Date.now() - found.session.createdAt.getTime() >= SERVICE_MS)
		return null;
	const route = `${request.method} ${request.routeOptions.url}`;
	if (!SERVICE_ROUTES.has(route)) throw new ApiError(403, 'PV-SVC');
	return found;
}

export async function requireSession(
	request: FastifyRequest
): Promise<SignedIn> {
	const found = await sessionOf(request);
	if (!found) throw new ApiError(401, 'A-UA');
	return found;
}

/// A session younger than 10 minutes. With WireCloud nobody may have typed anything
/// for it: the browser can still be signed in there.
export async function requireFresh(request: FastifyRequest): Promise<SignedIn> {
	const found = await requireSession(request);
	if (Date.now() - found.session.createdAt.getTime() >= FRESH_MS) {
		throw new ApiError(403, 'A-RA');
	}
	return found;
}

export async function requireAdmin(request: FastifyRequest): Promise<SignedIn> {
	const found = await requireSession(request);
	if (found.user.role !== 'admin') throw new ApiError(403, 'A-NATR');
	return found;
}
