import { AsyncLocalStorage } from 'node:async_hooks';
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { bearer, emailOTP, twoFactor } from 'better-auth/plugins';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import prisma from '../database.js';
import { registration } from '../services/InstanceService.js';
import { env } from './env.js';
import { languageOf, sendCode } from './mails.js';

/// The log of the request that calls better-auth.
export const authLog = new AsyncLocalStorage<FastifyBaseLogger>();

/// During a sign-up the transaction of `register`, so that the account and the
/// used invitation land in one commit. The same for the session of a one-time
/// code (`WireCloudAuthService`).
const client = new Proxy(prisma, {
	get(target, property): unknown {
		const source = registration.getStore()?.tx ?? target;
		const value = Reflect.get(source, property) as unknown;
		return typeof value === 'function'
			? (value.bind(source) as unknown)
			: value;
	},
});

const mail = Boolean(env.SMTP_HOST);

/// WireCloud says only at a sign-in what a person may do, so it has to be
/// repeated: such a session is not extended.
const CLOUD_SESSION_S = 12 * 3_600;
const cloud = env.AUTH_MODE === 'wirecloud';

/// `auth.api.startSession`: a session for someone who has signed in elsewhere,
/// its token in `set-auth-token`. Without a path no request can reach it.
const startSession = createAuthEndpoint(
	{ method: 'POST', body: z.object({ userId: z.string() }) },
	async (ctx) => {
		const { internalAdapter } = ctx.context;
		const user = await internalAdapter.findUserById(ctx.body.userId);
		if (!user) throw new Error('no such account');
		const session = await internalAdapter.createSession(user.id);
		await setSessionCookie(ctx, { session, user });
		return { email: user.email };
	}
);

export const auth = betterAuth({
	secret: env.BETTER_AUTH_SECRET,
	baseURL: env.PUBLIC_URL,
	database: prismaAdapter(client, { provider: 'mysql' }),
	// `routes/auth.route.ts` limits by address and by account.
	rateLimit: { enabled: false },
	// The origin of an extension is not known in advance. The check protects
	// cookies, and our route hands on none.
	advanced: { disableCSRFCheck: true },
	// Only errors, whose message our log leaves out: better-auth's own texts
	// contain e-mail addresses.
	logger: {
		log: (_level, _text, ...args: unknown[]) => {
			const error = args.find((arg) => arg instanceof Error);
			if (!error) return;
			authLog.getStore()?.error({ err: error }, 'better-auth failed');
		},
	},
	// Else its router prints an unexpected error to the console, values of the
	// query included. This way it reaches the error handler of the app.
	onAPIError: { throw: true },
	session: cloud
		? { expiresIn: CLOUD_SESSION_S, disableSessionRefresh: true }
		: { expiresIn: 30 * 86_400, updateAge: 86_400 },
	user: {
		additionalFields: {
			role: { type: 'string', required: false, input: false },
		},
	},
	databaseHooks: {
		user: {
			create: {
				before: async (user) => {
					const scope = registration.getStore();
					if (!scope) throw new Error('only a sign-up adds accounts');
					scope.created = true;
					return { data: { ...user, role: scope.role } };
				},
			},
		},
	},
	emailAndPassword: {
		enabled: true,
		// Without mail nobody could confirm an address.
		requireEmailVerification: mail,
		revokeSessionsOnPasswordReset: true,
	},
	plugins: [
		bearer({ requireSignature: true }),
		{ id: 'wirecloud', endpoints: { startSession } },
		twoFactor({ issuer: 'WireLock' }),
		emailOTP({
			expiresIn: 600,
			allowedAttempts: 3,
			storeOTP: 'encrypted',
			disableSignUp: true,
			sendVerificationOnSignUp: mail,
			sendVerificationOTP: async ({ email, otp, type }, ctx) => {
				const log = authLog.getStore();
				// Not awaited: a sign-up holds the registration lock, and a
				// reset must not take longer for an address that exists.
				sendCode(
					type === 'forget-password' ? 'reset' : 'verify',
					email,
					otp,
					languageOf(ctx?.request?.headers.get('accept-language'))
				).catch((error: unknown) =>
					log?.error({ err: error }, 'mail not sent')
				);
			},
		}),
	],
});

/// The expired ones: better-auth deletes one just when it is used again. In the
/// mode `wirecloud` also those that last longer than any of its own: they are
/// from the mode `local`, before the server was switched. The minute is for
/// sessions made meanwhile and for the clocks of several servers.
export const clearSessions = () => {
	const now = Date.now();
	const latest = new Date(now + CLOUD_SESSION_S * 1000 + 60_000);
	const expiresAt = [
		{ lt: new Date(now) },
		...(cloud ? [{ gt: latest }] : []),
	];
	return prisma.session.deleteMany({
		where: { OR: expiresAt.map((range) => ({ expiresAt: range })) },
	});
};

/// Ends what is left from the other mode, before the server listens. In `local`
/// those are the sessions of people of WireCloud, which would be extended there.
export const endOldSessions = () =>
	cloud
		? clearSessions()
		: prisma.$executeRaw`
			DELETE Session FROM Session
			JOIN ExternalRef ON ExternalRef.localId = Session.userId
			WHERE ExternalRef.kind = 'user'`;
