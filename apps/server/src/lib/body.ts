import type { FastifyRequest } from 'fastify';
import { requireSession } from './fresh.js';

/// Of a body for which nobody has to be signed in. No other client sends a larger one to
/// a route without `large`.
export const BODY_LIMIT = 64 * 1024;

/// For the options of a route with larger bodies: nothing of one is read without a session.
export const large = {
	bodyLimit: 1024 * 1024,
	preParsing: async (request: FastifyRequest) => {
		await requireSession(request);
	},
};
