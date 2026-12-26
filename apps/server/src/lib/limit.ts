import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiError } from './errors.js';

/// At most `max` requests with the same `key`, whatever their address.
export function limit(
	app: FastifyInstance,
	max: number,
	timeWindow: string,
	keyGenerator: (request: FastifyRequest) => string | Promise<string>
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
	const count = app.createRateLimit({ max, timeWindow, keyGenerator });
	return async (request, reply) => {
		const result = await count(request);
		if (result.isAllowed || !result.isExceeded) return;
		reply.header('retry-after', result.ttlInSeconds);
		throw new ApiError(429, 'RL');
	};
}
