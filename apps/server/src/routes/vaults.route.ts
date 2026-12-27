import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import prisma from '../database.js';
import { ApiError } from '../lib/errors.js';
import {
	id,
	itemKey,
	lineage,
	memberProof,
	publicKey,
	sealedName,
	teamId,
	teamProof,
	vaultKey,
} from '../lib/format.js';
import { requireSession } from '../lib/fresh.js';
import { RIGHTS } from '../services/access.js';
import * as grants from '../services/GrantService.js';
import type { Caller } from '../services/OrgKeyService.js';
import {
	forVault,
	renewVault,
	requireManager,
} from '../services/RenewService.js';
import { callerOf } from './orgKeys.route.js';

const version = z.int().positive();
const right = z.enum(RIGHTS);
/// The sender by public key; the server checks that it is the caller's.
const sent = { keyVersion: version, from: publicKey, wrap: vaultKey };

const memberGrant = z.strictObject({
	granteeType: z.literal('member'),
	granteeId: id,
	right,
	keyId: version,
	...sent,
	proof: memberProof,
});
const teamGrant = memberGrant.extend({
	granteeType: z.literal('team'),
	granteeId: teamId,
	proof: teamProof,
});
const newGrant = z.discriminatedUnion('granteeType', [memberGrant, teamGrant]);
/// The right is always `manage`.
const orgGrant = z.strictObject({
	granteeType: z.literal('org'),
	granteeId: z.string(),
	keyId: version,
	...sent,
});
/// The first version of its key
const first = { keyVersion: z.literal(1) };
const newVault = z.strictObject({
	id,
	name: sealedName,
	grants: z.tuple([
		memberGrant.extend(first),
		orgGrant.extend(first).optional(),
	]),
});
/// Of a renewed vault key, whose version is that of the request
const grantee = z.strictObject({
	granteeType: z.literal('org'),
	granteeId: z.string(),
	keyId: version,
	from: publicKey,
	wrap: vaultKey,
});
const renewed = z.strictObject({
	epoch: id,
	seq: z.int().nonnegative(),
	version,
	name: sealedName,
	lineage,
	grants: z.array(
		z.discriminatedUnion('granteeType', [
			grantee,
			grantee.extend({
				granteeType: z.literal('member'),
				proof: memberProof,
			}),
			grantee.extend({
				granteeType: z.literal('team'),
				proof: teamProof,
			}),
		])
	),
	items: z.array(z.strictObject({ id, k: itemKey })),
});
const newRight = z.strictObject({ right });
const own = z.strictObject({ ...sent, proof: memberProof });
/// In ms, as the caller has seen it
const exposure = z.strictObject({ exposedAt: z.int().nonnegative() });

/// Renewals whose body is being read or worked on, by account: 16 MiB each, one per
/// account and `MAX_RENEWALS` in all.
/// shortcut: in the memory of this process, like the queue of `inTurn`; a shared store
/// once there are several.
const renewals = new Map<
	string,
	{
		request: FastifyRequest;
		caller: Caller;
		isRunning: boolean;
		/// Ends the connection if the body does not come.
		timer: NodeJS.Timeout;
	}
>();
const MAX_RENEWALS = 2;

type Params = { Params: { id: string } };
type Grant = { Params: { id: string; granteeId: string } };

/// The routes to the grant of a member and of a team
const GRANTS = [
	['member', '/api/v1/vaults/:id/grants/:granteeId', id],
	['team', '/api/v1/vaults/:id/grants/teams/:granteeId', teamId],
] as const;

/// Vaults of organisations. Private ones and all entries go through `changes`.
/// `renewalBodyMs`: how long the body of a renewal may take.
export function registerVaultRoutes(
	app: FastifyInstance,
	renewalBodyMs = 2 * 60_000
): void {
	app.post<Params>('/api/v1/orgs/:id/vaults', async (request, reply) => {
		const caller = callerOf(await requireSession(request));
		const vault = newVault.parse(request.body);
		const created = await grants.create(caller, request.params.id, vault);
		return reply.status(201).send(created);
	});

	app.get<Params>('/api/v1/vaults/:id/grants', async (request) => {
		const { user } = await requireSession(request);
		return grants.list(user.id, id.parse(request.params.id));
	});

	app.post<Params>('/api/v1/vaults/:id/grants', async (request, reply) => {
		const caller = callerOf(await requireSession(request));
		const vaultId = id.parse(request.params.id);
		const grant = newGrant.parse(request.body);
		await grants.share(caller, vaultId, grant);
		return reply.status(204).send();
	});

	app.put<Params>(
		'/api/v1/vaults/:id/grants/mine',
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const vaultId = id.parse(request.params.id);
			await grants.adopt(caller, vaultId, own.parse(request.body));
			return reply.status(204).send();
		}
	);

	app.get<Params>('/api/v1/vaults/:id/renew', async (request) => {
		const caller = callerOf(await requireSession(request));
		return forVault(caller, id.parse(request.params.id));
	});

	app.post<Params>(
		'/api/v1/vaults/:id/renew',
		{
			bodyLimit: 16 * 1024 * 1024,
			// Before the body is read
			preParsing: async (request, reply) => {
				const caller = callerOf(await requireSession(request));
				const { userId } = caller;
				const vaultId = id.parse(request.params.id);
				await requireManager(prisma, userId, vaultId);
				if (renewals.has(userId) || renewals.size >= MAX_RENEWALS)
					throw new ApiError(429, 'RL');
				// Gone meanwhile: `close` would not come any more.
				if (reply.raw.destroyed) throw new ApiError(400, 'V-IP');
				const timer = setTimeout(
					() => request.raw.destroy(),
					renewalBodyMs
				);
				const renewal = { request, caller, isRunning: false, timer };
				renewals.set(userId, renewal);
				// Without a handler: the body is bad or too slow, or the client has
				// gone.
				reply.raw.once('close', () => {
					clearTimeout(timer);
					if (!renewal.isRunning && renewals.get(userId) === renewal)
						renewals.delete(userId);
				});
			},
		},
		async (request, reply) => {
			const renewal = [...renewals.values()].find(
				(one) => one.request === request
			);
			if (!renewal) throw new ApiError(400, 'V-IP');
			// The body is complete: the renewal itself may take longer.
			clearTimeout(renewal.timer);
			renewal.isRunning = true;
			const { caller } = renewal;
			try {
				const vaultId = id.parse(request.params.id);
				await renewVault(caller, vaultId, renewed.parse(request.body));
				return await reply.status(204).send();
			} finally {
				renewals.delete(caller.userId);
			}
		}
	);

	app.delete<Params>(
		'/api/v1/vaults/:id/exposure',
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const vaultId = id.parse(request.params.id);
			const { exposedAt } = exposure.parse(request.body);
			await grants.clearExposure(caller, vaultId, exposedAt);
			return reply.status(204).send();
		}
	);

	for (const [granteeType, path, form] of GRANTS) {
		app.patch<Grant>(path, async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const vaultId = id.parse(request.params.id);
			const granteeId = form.parse(request.params.granteeId);
			const { right } = newRight.parse(request.body);
			const grantee = { granteeType, granteeId };
			await grants.changeRight(caller, vaultId, grantee, right);
			return reply.status(204).send();
		});

		app.delete<Grant>(path, async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const vaultId = id.parse(request.params.id);
			const granteeId = form.parse(request.params.granteeId);
			const grantee = { granteeType, granteeId };
			await grants.withdraw(caller, vaultId, grantee);
			return reply.status(204).send();
		});
	}
}
