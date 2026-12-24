import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { auth, authLog } from '../lib/auth.js';
import { env } from '../lib/env.js';
import { ApiError } from '../lib/errors.js';
import { requireFresh, sessionOf } from '../lib/fresh.js';
import { register } from '../services/InstanceService.js';

type Check = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const email = z.email().max(255).toLowerCase();
const text = z.string();
const twoFactorCode = z.strictObject({ code: text });
const ownPassword = z.strictObject({ password: text });
const newAccount = z.strictObject({
	email,
	password: text,
	inviteCode: text.optional(),
});

/// The routes of better-auth that the extension uses, with exactly the fields
/// it needs; any other route or field is refused. better-auth sees no cookie of
/// the client: its session token comes and goes in `authorization` and
/// `set-auth-token`, the token between the two steps of a sign-in in
/// `x-two-factor-token` and `set-two-factor-token`.
export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
	const context = await auth.$context;
	const challengeCookie = context.createAuthCookie('two_factor').name;

	async function call(
		request: FastifyRequest,
		path: string,
		body?: object
	): Promise<Response> {
		const headers = new Headers({ 'content-type': 'application/json' });
		const { authorization, 'accept-language': language } = request.headers;
		if (authorization) headers.set('authorization', authorization);
		if (language) headers.set('accept-language', language);
		const challenge = challengeOf(request);
		if (challenge) headers.set('cookie', `${challengeCookie}=${challenge}`);
		return authLog.run(request.log, () =>
			auth.handler(
				new Request(`${env.PUBLIC_URL}/api/auth/${path}`, {
					method: request.method,
					headers,
					body: body && JSON.stringify(body),
				})
			)
		);
	}

	async function answer(reply: FastifyReply, response: Response) {
		reply.status(response.status).header('cache-control', 'no-store');
		if (response.status >= 500) throw new Error('better-auth failed');
		if (response.status === 429) return reply.send({ code: 'RL' });
		const body = (await response.json()) as { code?: string } | null;
		if (!response.ok) return reply.send({ code: body?.code ?? 'V-IP' });
		const challenge = response.headers
			.getSetCookie()
			.find((cookie) => cookie.startsWith(`${challengeCookie}=`))
			?.slice(challengeCookie.length + 1)
			.split(';')[0];
		const token = response.headers.get('set-auth-token');
		// With a challenge the token is that of a session already deleted.
		if (challenge) reply.header('set-two-factor-token', challenge);
		else if (token) reply.header('set-auth-token', token);
		// `null` as JSON, not as an empty body.
		return reply.type('application/json').send(JSON.stringify(body));
	}

	/// At most `max` requests with the same `key`, whatever their address.
	function limit(
		max: number,
		timeWindow: string,
		keyGenerator: (request: FastifyRequest) => string | Promise<string>
	): Check {
		const count = app.createRateLimit({ max, timeWindow, keyGenerator });
		return async (request, reply) => {
			const result = await count(request);
			if (result.isAllowed || !result.isExceeded) return;
			reply.header('retry-after', result.ttlInSeconds);
			throw new ApiError(429, 'RL');
		};
	}
	const byEmail = (request: FastifyRequest) =>
		(request.body as { email: string }).email;

	/// The account whose code is tried: that of the session or of the first
	/// step. Without either better-auth refuses the request.
	async function byUser(request: FastifyRequest): Promise<string> {
		const signedIn = await sessionOf(request);
		if (signedIn) return signedIn.user.id;
		const [id] = challengeOf(request)?.split('.') ?? [];
		const found =
			id && (await context.internalAdapter.findVerificationValue(id));
		return found ? found.value : request.ip;
	}

	const mails = limit(5, '1 hour', byEmail);
	const mailCodes = limit(5, '1 minute', byEmail);
	const twoFactorCodes = limit(5, '1 minute', byUser);

	/// Without mail the answer is the same, but no code is made: it would
	/// replace the one of the script `reset-password`.
	const needsMail: Check = async (_request, reply) =>
		env.SMTP_HOST ? undefined : reply.send({ success: true });

	function post(
		path: string,
		body: z.ZodType<object | null | undefined>,
		checks: Check[] = [],
		handle: (
			request: FastifyRequest,
			reply: FastifyReply
		) => Promise<Response> = (request) =>
			call(request, path, request.body as object)
	): void {
		app.post(
			`/api/auth/${path}`,
			{
				bodyLimit: 16 * 1024,
				config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
				preHandler: [
					async (request) => {
						request.body = body.parse(request.body);
					},
					...checks,
				],
			},
			async (request, reply) =>
				answer(reply, await handle(request, reply))
		);
	}

	app.get('/api/auth/get-session', async (request, reply) =>
		answer(reply, await call(request, 'get-session'))
	);
	post('sign-up/email', newAccount, [], (request, reply) => {
		const { inviteCode, ...account } = request.body as z.infer<
			typeof newAccount
		>;
		return register(account.email, inviteCode, async () => {
			// Only now: a refused invitation sends no mail.
			if (env.SMTP_HOST) await mails(request, reply);
			return call(request, 'sign-up/email', { ...account, name: '' });
		});
	});
	post('sign-in/email', z.strictObject({ email, password: text }));
	post('sign-out', z.strictObject({}).nullish());
	post(
		'change-password',
		z
			.strictObject({ currentPassword: text, newPassword: text })
			.transform((body) => ({ ...body, revokeOtherSessions: true })),
		[requireFresh]
	);
	post('two-factor/enable', ownPassword, [requireFresh]);
	post('two-factor/disable', ownPassword, [requireFresh]);
	post('two-factor/verify-totp', twoFactorCode, [twoFactorCodes]);
	post('two-factor/verify-backup-code', twoFactorCode, [twoFactorCodes]);
	post(
		'email-otp/send-verification-otp',
		z.strictObject({ email, type: z.literal('email-verification') }),
		[needsMail, mails]
	);
	post('email-otp/verify-email', z.strictObject({ email, otp: text }), [
		mailCodes,
	]);
	post('email-otp/request-password-reset', z.strictObject({ email }), [
		needsMail,
		mails,
	]);
	post(
		'email-otp/reset-password',
		z.strictObject({ email, otp: text, password: text }),
		[mailCodes]
	);
}

/// Only what a cookie value may hold, so that no second cookie comes with it.
function challengeOf(request: FastifyRequest): string | undefined {
	const token = request.headers['x-two-factor-token'];
	return typeof token === 'string' && /^[\w.%-]+$/.test(token)
		? token
		: undefined;
}
