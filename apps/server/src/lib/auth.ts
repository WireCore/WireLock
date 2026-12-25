import { AsyncLocalStorage } from 'node:async_hooks';
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { bearer, emailOTP, twoFactor } from 'better-auth/plugins';
import type { FastifyBaseLogger } from 'fastify';
import prisma from '../database.js';
import { registration } from '../services/InstanceService.js';
import { env } from './env.js';
import { languageOf, sendCode } from './mails.js';

/// The log of the request that calls better-auth.
export const authLog = new AsyncLocalStorage<FastifyBaseLogger>();

/// During a sign-up the transaction of `register`, so that the account and the
/// used invitation land in one commit.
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
	session: { expiresIn: 30 * 86_400, updateAge: 86_400 },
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

/// Expired ones only: better-auth deletes one just when it is used again.
export const clearSessions = () =>
	prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } });
