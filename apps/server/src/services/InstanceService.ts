import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import prisma from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';
import { env } from '../lib/env.js';
import { ApiError } from '../lib/errors.js';
import * as invites from './InviteService.js';

const { version } = JSON.parse(
	// eslint-disable-next-line security/detect-non-literal-fs-filename -- own file
	readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
) as { version: string };

/// What anyone may know: `setup` while there is no account yet. With WireCloud
/// nobody signs up here, and no codes are mailed.
export async function describe() {
	if (env.AUTH_MODE === 'wirecloud') {
		return {
			wirelock: 'server',
			version,
			authMode: 'wirecloud',
			registration: 'closed',
			mail: false,
			wirecloudUrl: env.WIRECLOUD_APP_URL,
		};
	}
	const user = await prisma.user.findFirst({ select: { id: true } });
	return {
		wirelock: 'server',
		version,
		authMode: 'local',
		registration: user ? env.REGISTRATION : 'setup',
		mail: Boolean(env.SMTP_HOST),
	};
}

/// The sign-up in progress. `lib/auth.ts` writes through `tx`, gives the new
/// account `role` and sets `created`.
export const registration = new AsyncLocalStorage<{
	tx: Prisma.TransactionClient;
	role: 'admin' | null;
	created: boolean;
}>();

/// Runs `signUp` in a transaction, one at a time: the first account becomes the
/// admin, the others need an invitation unless the registration is open. An
/// invitation of the server is used up only if an account was created; an answer
/// other than 2xx leaves nothing behind.
export async function register(
	email: string,
	inviteCode: string | undefined,
	signUp: () => Promise<Response>
): Promise<Response> {
	// Without waiting for the lock; what counts is the check below it.
	const needed = (accounts: unknown) =>
		Boolean(accounts) && env.REGISTRATION === 'invite';
	const anyone = { select: { id: true } } as const;
	if (!inviteCode && needed(await prisma.user.findFirst(anyone))) {
		throw new ApiError(403, 'I-RQ');
	}
	let refused: Response | undefined;
	const rollback = new Error('sign-up refused');
	try {
		return await prisma.$transaction(
			async (tx) => {
				// Has to come first: what follows sees the account of the
				// sign-up it waited for.
				const lock = await tx.$queryRaw<unknown[]>`
					SET STATEMENT innodb_lock_wait_timeout = 5 FOR
					SELECT \`key\` FROM InstanceSetting
					WHERE \`key\` = 'registration-lock' FOR UPDATE`;
				if (lock.length !== 1) throw new Error('no registration lock');
				const user = await tx.user.findFirst(anyone);
				let invite: Awaited<ReturnType<typeof invites.find>> = null;
				if (needed(user)) {
					if (!inviteCode) throw new ApiError(403, 'I-RQ');
					invite = await invites.find(tx, inviteCode, email);
					if (!invite) throw new ApiError(403, 'I-IV');
				}
				const scope = {
					tx,
					role: user ? null : ('admin' as const),
					created: false,
				};
				const response = await registration.run(scope, signUp);
				if (!response.ok) {
					refused = response;
					throw rollback;
				}
				// One of an organisation is used up by joining it.
				if (invite && !invite.organizationId && scope.created)
					await invites.use(tx, invite.id);
				return response;
			},
			{ timeout: 15_000 }
		);
	} catch (error) {
		if (error === rollback && refused) return refused;
		throw error;
	}
}
