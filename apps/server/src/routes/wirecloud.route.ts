import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { env } from '../lib/env.js';
import { ApiError } from '../lib/errors.js';
import * as signIns from '../services/WireCloudAuthService.js';
import { verifyAdminToken } from '../wirecloud/adminToken.js';
import { ROLES } from '../wirecloud/contract.js';
import { applyEvents } from '../wirecloud/events.js';

/// The events of WireCloud that this server understands.
const EVENTS = [
	'membership.revoked',
	'membership.role_changed',
	'team.deleted',
	'account.suspended',
	'account.deleted',
	'org.deleted',
	'membership.snapshot',
	'team.member_added',
	'team.member_removed',
	'org.suspended',
	'org.resumed',
];

const startQuery = z.strictObject({
	redirect_uri: z.string(),
	/// SHA-256 as base64url
	challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
	state: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
});
/// WireCloud may add others.
const callbackQuery = z.object({
	state: z.string().optional(),
	code: z.string().optional(),
	error: z.string().optional(),
	iss: z.string().optional(),
});
const tokenBody = z.strictObject({
	code: z.string().max(128),
	verifier: z.string().max(128),
});
/// Each event is checked on its own: a bad one must not hold up the others.
const eventsBody = z.object({ events: z.array(z.unknown()).max(100) });

/// The only cookie of the server: it ties a sign-in to the browser that started
/// it. `__Host-` needs https.
const secure = env.PUBLIC_URL.startsWith('https:');
const COOKIE = `${secure ? '__Host-' : ''}wirelock-sign-in`;

/// `Lax`: the browser comes back from another site.
const setCookie = (reply: FastifyReply, value: string, maxAge: number) =>
	reply.header(
		'set-cookie',
		`${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`
	);

const cookieOf = (request: FastifyRequest) =>
	request.headers.cookie
		?.split(/; */)
		.find((pair) => pair.startsWith(`${COOKIE}=`))
		?.slice(COOKIE.length + 1);

/// Only in the mode `wirecloud`.
export function registerWireCloudRoutes(app: FastifyInstance): void {
	/// How WireCloud learns what this server is and can do.
	app.get('/.well-known/wirecloud-tool.json', () => ({
		contract_version: 1,
		tool: 'wirelock',
		audience: env.PUBLIC_URL,
		role_keys: ROLES,
		capabilities: { teams: true, events: true, limits: false },
		project_shares: 'tool',
		admin_api: '/wc/v1',
		events: EVENTS,
		wirecloud_url:
			(env.AUTH_MODE === 'wirecloud' && env.WIRECLOUD_APP_URL) || null,
	}));

	app.post(
		'/wc/v1/events',
		{
			// All memberships at once
			bodyLimit: 16 * 1024 * 1024,
			// After the rate limit and before the body is read
			preParsing: async (request) => {
				const { authorization } = request.headers;
				const scope = 'events:write';
				if (
					!(await verifyAdminToken(authorization, scope, request.log))
				)
					throw new ApiError(401, 'A-UA');
			},
		},
		(request) => applyEvents(eventsBody.parse(request.body).events)
	);

	const limited = {
		config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
	};
	// Without HEAD, which would run the handler too.
	app.get(
		'/api/v1/auth/wirecloud/start',
		{ ...limited, exposeHeadRoute: false },
		async (request, reply) => {
			const query = startQuery.parse(request.query);
			const { location, secret } = await signIns.start(
				query,
				request.log
			);
			if (secret) setCookie(reply, secret, signIns.ATTEMPT_S);
			return reply.header('cache-control', 'no-store').redirect(location);
		}
	);
	app.get(
		'/api/v1/auth/wirecloud/callback',
		{ exposeHeadRoute: false },
		async (request, reply) => {
			reply.header('cache-control', 'no-store');
			const query = callbackQuery.parse(request.query);
			const secret = cookieOf(request);
			if (!secret) throw new ApiError(400, 'V-IP');
			const location = await signIns.finish(query, secret, request.log);
			return setCookie(reply, '', 0).redirect(location);
		}
	);
	app.post(
		'/api/v1/auth/wirecloud/token',
		{ ...limited, bodyLimit: 16 * 1024 },
		async (request, reply) => {
			const { code, verifier } = tokenBody.parse(request.body);
			const { email, token } = await signIns.redeem(
				code,
				verifier,
				request.log
			);
			reply
				.header('cache-control', 'no-store')
				.header('set-auth-token', token);
			return { email };
		}
	);
}
