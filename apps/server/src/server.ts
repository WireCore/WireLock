import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, {
	type FastifyError,
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from 'fastify';
import { ZodError } from 'zod';
import prisma from './database.js';
import { BODY_LIMIT } from './lib/body.js';
import { env } from './lib/env.js';
import { ApiError } from './lib/errors.js';
import { registerAuthRoutes } from './routes/auth.route.js';
import { registerInstanceRoutes } from './routes/instance.route.js';
import { registerInviteRoutes } from './routes/invites.route.js';
import { registerKeyRoutes } from './routes/keys.route.js';
import { registerOrgKeyRoutes } from './routes/orgKeys.route.js';
import { registerOrgRoutes } from './routes/orgs.route.js';
import { registerRecoveryRoutes } from './routes/recovery.route.js';
import { registerServiceRoutes } from './routes/service.route.js';
import { registerSyncRoutes } from './routes/sync.route.js';
import { registerTeamRoutes } from './routes/teams.route.js';
import { registerVaultRoutes } from './routes/vaults.route.js';
import { registerWireCloudRoutes } from './routes/wirecloud.route.js';
import { onRepeat } from './services/KeyService.js';

/// `log`: where the request log goes; without it there is none (tests).
/// `renewalBodyMs`: see `registerVaultRoutes`, for tests.
/// `requestMs`: how long a request may take to arrive. No client is meant to send for
/// longer: most give up earlier, and what the renewal of a vault waits longer for is the answer.
export async function buildApp(
	options: {
		log?: { write(line: string): void };
		renewalBodyMs?: number;
		requestMs?: number;
	} = {}
): Promise<FastifyInstance> {
	const trust = env.TRUST_PROXY;
	const { requestMs = 2 * 60_000 } = options;
	const app: FastifyInstance = Fastify({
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
		bodyLimit: BODY_LIMIT,
		// Without it there is no end: a body that stalls would stay in memory.
		requestTimeout: requestMs,
		http: {
			// The default of Node. It must not be longer than the whole request.
			headersTimeout: requestMs / 2,
			connectionsCheckingInterval: requestMs / 20,
		},
	});
	app.setErrorHandler(sendError);
	onRepeat((code) => app.log.warn({ code }, 'transaction repeated'));
	await app.register(helmet);
	// shortcut: counted in the memory of this process, so each instance counts
	// on its own; use a shared store once there are several.
	await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
	app.setNotFoundHandler({ preHandler: app.rateLimit() }, (_request, reply) =>
		reply.status(404).send({ code: 'NF' })
	);
	app.get('/health', async (request, reply) => {
		try {
			await prisma.$queryRaw`SELECT 1`;
			return { status: 'ok' };
		} catch (error) {
			request.log.error({ err: error }, 'database unreachable');
			return reply.status(503).send({ status: 'error' });
		}
	});
	registerInstanceRoutes(app);
	await registerAuthRoutes(app);
	if (env.AUTH_MODE === 'wirecloud') registerWireCloudRoutes(app);
	else registerInviteRoutes(app);
	registerKeyRoutes(app);
	registerRecoveryRoutes(app);
	registerSyncRoutes(app);
	registerOrgRoutes(app);
	registerOrgKeyRoutes(app);
	registerServiceRoutes(app);
	registerTeamRoutes(app);
	registerVaultRoutes(app, options.renewalBodyMs);
	return app;
}

/// Errors are `{ code }`; details stay in the log.
function sendError(
	error: FastifyError | ZodError | ApiError,
	request: FastifyRequest,
	reply: FastifyReply
): void {
	// A body that does not match its schema
	const status = error instanceof ZodError ? 400 : (error.statusCode ?? 500);
	if (status >= 500) {
		// With a text of its own: the log would else take the error's message.
		request.log.error({ err: error }, 'request failed');
		void reply.status(500).send({ code: 'IE' });
	} else if (error instanceof ApiError) {
		// Too much of one account at once, not per minute
		if (status === 429 && !reply.hasHeader('retry-after')) {
			reply.header('retry-after', 1);
		}
		const { code, details } = error;
		void reply.status(status).send({ code, ...details });
	} else {
		void reply
			.status(status)
			.send({ code: status === 429 ? 'RL' : 'V-IP' });
	}
}

/// Never the body, the headers, the query string or the code of an invitation.
const logRequest = (request: FastifyRequest) => ({
	method: request.method,
	// The pattern instead of the path: the code can be written in many ways.
	url: request.routeOptions.url?.includes(':code')
		? request.routeOptions.url
		: request.url.split('?')[0],
	remoteAddress: request.ip,
});

interface DatabaseError extends FastifyError {
	meta?: {
		driverAdapterError?: {
			cause?: { originalCode?: string; cause?: string };
		};
	};
}

/// Without message and details: those of a failed query hold its values.
const logError = (error: DatabaseError) => ({
	type: error.name,
	code: error.code,
	driverCode: driverCode(error),
	message: '',
	stack: (error.stack ?? '')
		.split('\n')
		.filter((line) => /^\s+at /.test(line))
		.join('\n'),
});

/// The database's own error number below a Prisma error. Without a connection
/// that is only the pool's timeout; the reason is then a text, which starts with
/// a code such as `ECONNREFUSED` or 1045 (wrong password).
function driverCode(error: DatabaseError): string | undefined {
	const cause = error.meta?.driverAdapterError?.cause;
	const reason = /^(?:\(conn:-?\d+, no: (\d+)|\w+ (E[A-Z]+)\b)/.exec(
		cause?.cause ?? ''
	);
	return reason?.[1] ?? reason?.[2] ?? cause?.originalCode;
}

/// In case someone logs headers anyway.
const SECRET_HEADERS = [
	'authorization',
	'cookie',
	'x-two-factor-token',
].flatMap((name) => [`headers["${name}"]`, `*.headers["${name}"]`]);
