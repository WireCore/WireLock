import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, {
	type FastifyError,
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from 'fastify';
import { setTimeout } from 'node:timers/promises';
import prisma from './database.js';
import { env } from './lib/env.js';
import { registerInstanceRoutes } from './routes/instance.route.js';

/// `log`: where the request log goes; without it there is none (tests).
export async function buildApp(
	options: { log?: { write(line: string): void } } = {}
): Promise<FastifyInstance> {
	const trust = env.TRUST_PROXY;
	const app: FastifyInstance = Fastify({
		bodyLimit: 4 * 1024 * 1024,
		logger: options.log
			? {
					stream: options.log,
					serializers: { req: logRequest, err: logError },
					redact: SECRET_HEADERS,
				}
			: false,
		// Fastify ignores a plain number: it cannot check the nearest proxy.
		trustProxy:
			typeof trust === 'number'
				? (_address: string, hop: number) => hop < trust
				: trust,
		frameworkErrors: sendError,
	});
	app.setErrorHandler(sendError);
	await app.register(helmet);
	// shortcut: counted in the memory of this process, so each instance counts
	// on its own; use a shared store once there are several.
	await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
	app.setNotFoundHandler({ preHandler: app.rateLimit() }, (_request, reply) =>
		reply.status(404).send({ code: 'NF' })
	);
	app.get('/health', async (request, reply) => {
		// The driver waits much longer for a connection than a health check does.
		const reachable = await Promise.race([
			prisma.$queryRaw`SELECT 1`.then(
				() => true,
				(error: unknown) => {
					request.log.error({ err: error }, 'database unreachable');
					return false;
				}
			),
			setTimeout(2_000, false, { ref: false }),
		]);
		if (!reachable) return reply.status(503).send({ status: 'error' });
		return { status: 'ok' };
	});
	registerInstanceRoutes(app);
	return app;
}

/// Errors are `{ code }`; details stay in the log.
function sendError(
	error: FastifyError,
	request: FastifyRequest,
	reply: FastifyReply
): void {
	const status = error.statusCode ?? 500;
	if (status >= 500) {
		// With a text of its own: the log would else take the error's message.
		request.log.error({ err: error }, 'request failed');
		void reply.status(500).send({ code: 'IE' });
	} else {
		void reply
			.status(status)
			.send({ code: status === 429 ? 'RL' : 'V-IP' });
	}
}

/// Never the body, the headers or the query string.
const logRequest = (request: FastifyRequest) => ({
	method: request.method,
	url: request.url.split('?')[0],
	remoteAddress: request.ip,
});

/// Without message and details: those of a failed query hold its values.
const logError = (error: FastifyError) => ({
	type: error.name,
	code: error.code,
	message: '',
	stack: (error.stack ?? '')
		.split('\n')
		.filter((line) => /^\s+at /.test(line))
		.join('\n'),
});

/// In case someone logs headers anyway.
const SECRET_HEADERS = [
	'authorization',
	'cookie',
	'x-two-factor-token',
].flatMap((name) => [`headers["${name}"]`, `*.headers["${name}"]`]);
