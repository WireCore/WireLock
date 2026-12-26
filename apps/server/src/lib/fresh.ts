import type { FastifyRequest } from 'fastify';
import { auth, authLog } from './auth.js';
import { ApiError } from './errors.js';

const FRESH_MS = 10 * 60_000;

type SignedIn = typeof auth.$Infer.Session;

/// Who sends the request, by its signed bearer token only; cookies never count.
export async function sessionOf(
	request: FastifyRequest
): Promise<SignedIn | null> {
	const { authorization } = request.headers;
	if (!authorization) return null;
	const headers = new Headers({ authorization });
	return authLog.run(request.log, () => auth.api.getSession({ headers }));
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
