import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import prisma from '../database.js';
import { large } from '../lib/body.js';
import {
	id,
	memberProof,
	pins,
	publicKey,
	sender as from,
	teamId,
	vaultKey,
	vouch,
	wrappedKey as wrap,
} from '../lib/format.js';
import { requireFresh, requireSession } from '../lib/fresh.js';
import { limit } from '../lib/limit.js';
import * as orgKeys from '../services/OrgKeyService.js';
import { requireMember } from '../services/OrgService.js';
import * as renewals from '../services/RenewService.js';

export const keyId = z.int().positive();
const membershipKey = z.strictObject({ keyId, publicKey, wrap });
const newPins = z.strictObject({ revision: z.int().nonnegative(), pins });
export const sent = z.strictObject({ keyId, from, wrap });
/// For all other members with a key; the server knows the sender.
const vouches = z.array(
	z.strictObject({ memberId: z.string(), keyId, wrap: vouch })
);
const orgKey = sent.extend({
	keyId: keyId.default(1),
	publicKey,
});
/// The wraps of current keys of teams and vaults for a renewed key; null: the old one did
/// not open
const teams = z.array(sent.extend({ teamId, wrap: wrap.nullable() }));
const vault = z.strictObject({
	vaultId: id,
	keyVersion: keyId,
	from,
	wrap: vaultKey.nullable(),
});
export const vaults = z.array(vault);
const renewedMembershipKey = membershipKey.extend({
	pinsRevision: z.int().nonnegative(),
	pins,
	org: sent.extend({ wrap: wrap.nullable() }).optional(),
	teams,
	vaults: z.array(
		vault
			.extend({ proof: memberProof.optional() })
			.refine(({ wrap, proof }) => !proof === (wrap === null))
	),
	vouches,
});
const renewedOrgKey = z.strictObject({
	keyId,
	publicKey,
	grants: z.array(sent.extend({ memberId: z.string() })),
	teams,
	vaults,
	vouches,
	recoveries: z
		.array(
			z.strictObject({
				memberId: z.string(),
				keyId,
				wrap: wrap.nullable(),
			})
		)
		.default([]),
});
/// Of a vault, for the org
const sentVault = sent.extend({ keyVersion: keyId, wrap: vaultKey });
/// Of a team, for one of its members or the org
const sentTeam = sent.extend({ teamKeyId: keyId });
const page = z.strictObject({ after: z.uuid().optional() });
const policy = z
	.strictObject({ adminsSeeAll: z.boolean(), recovery: z.boolean() })
	.partial()
	.refine((wanted) => Object.keys(wanted).length > 0);
const recovery = z.strictObject({ keyId, orgKeyId: keyId, wrap });

type Params = { Params: { id: string } };

export const callerOf = ({
	user,
	session,
}: Awaited<ReturnType<typeof requireSession>>): orgKeys.Caller => ({
	userId: user.id,
	sessionId: session.id,
});

/// Also in the mode `wirecloud`: keys are always WireLock's own.
export function registerOrgKeyRoutes(app: FastifyInstance): void {
	/// Each one leaves work for all others in the organisation. By its stored id: the
	/// database also finds it by one in other case.
	const renewed = limit(app, 10, '1 hour', async (request) => {
		const { user } = await requireSession(request);
		const { id } = request.params as Params['Params'];
		const member = await requireMember(prisma, user.id, id);
		return `${user.id} ${member.organizationId}`;
	});

	app.put<Params>(
		'/api/v1/orgs/:id/membership-key',
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const key = membershipKey.parse(request.body);
			await orgKeys.createMembershipKey(caller, request.params.id, key);
			return reply.status(204).send();
		}
	);

	app.put<Params>(
		'/api/v1/orgs/:id/membership-key/mine',
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const key = membershipKey.parse(request.body);
			await orgKeys.adoptMembershipKey(caller, request.params.id, key);
			return reply.status(204).send();
		}
	);

	app.delete<Params>(
		'/api/v1/orgs/:id/membership-key',
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			await orgKeys.giveUpMembershipKey(caller, request.params.id);
			return reply.status(204).send();
		}
	);

	app.put<Params>(
		'/api/v1/orgs/:id/membership-key/recovery',
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const wrapped = recovery.parse(request.body);
			await orgKeys.putRecovery(caller, request.params.id, wrapped);
			return reply.status(204).send();
		}
	);

	app.put<Params>(
		'/api/v1/orgs/:id/membership-key/pins',
		large,
		async (request) => {
			const caller = callerOf(await requireSession(request));
			const body = newPins.parse(request.body);
			const { id } = request.params;
			return { revision: await orgKeys.putPins(caller, id, body) };
		}
	);

	app.get<Params>(
		'/api/v1/orgs/:id/membership-key/renew',
		async (request) => {
			const caller = callerOf(await requireSession(request));
			return renewals.forMembershipKey(caller, request.params.id);
		}
	);

	app.post<Params>(
		'/api/v1/orgs/:id/membership-key/renew',
		large,
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const key = renewedMembershipKey.parse(request.body);
			await renewed(request, reply);
			await renewals.renewMembershipKey(caller, request.params.id, key);
			return reply.status(204).send();
		}
	);

	app.get<Params>('/api/v1/orgs/:id/vouches', async (request) => {
		const caller = callerOf(await requireSession(request));
		return orgKeys.listVouches(caller, request.params.id);
	});

	app.delete<{ Params: { id: string; vouchId: string } }>(
		'/api/v1/orgs/:id/vouches/:vouchId',
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const { id, vouchId } = request.params;
			await orgKeys.removeVouch(caller, id, vouchId);
			return reply.status(204).send();
		}
	);

	app.get<Params>('/api/v1/orgs/:id/keys/renew', async (request) => {
		const caller = callerOf(await requireSession(request));
		return renewals.forOrgKey(caller, request.params.id);
	});

	app.post<Params>(
		'/api/v1/orgs/:id/keys/renew',
		large,
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const key = renewedOrgKey.parse(request.body);
			await renewals.renewOrgKey(caller, request.params.id, key);
			return reply.status(204).send();
		}
	);

	app.put<Params>('/api/v1/orgs/:id/keys', async (request, reply) => {
		const caller = callerOf(await requireSession(request));
		const key = orgKey.parse(request.body);
		await orgKeys.createOrgKey(caller, request.params.id, key);
		return reply.status(204).send();
	});

	app.put<Params>('/api/v1/orgs/:id/keys/mine', async (request, reply) => {
		const caller = callerOf(await requireSession(request));
		const own = sent.parse(request.body);
		await orgKeys.adoptOrgKey(caller, request.params.id, own);
		return reply.status(204).send();
	});

	app.get<Params>('/api/v1/orgs/:id/key-requests', async (request) => {
		const caller = callerOf(await requireSession(request));
		const { after } = page.parse(request.query);
		return orgKeys.listRequests(caller, request.params.id, after);
	});

	app.post<Params>(
		'/api/v1/key-requests/:id/fulfill',
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const wrapped = z
				.union([sent, sentVault, sentTeam])
				.parse(request.body);
			await orgKeys.fulfill(caller, request.params.id, wrapped);
			return reply.status(204).send();
		}
	);

	app.patch<Params>('/api/v1/orgs/:id/policy', async (request, reply) => {
		const caller = callerOf(await requireFresh(request));
		const wanted = policy.parse(request.body);
		await orgKeys.setPolicy(caller, request.params.id, wanted);
		return reply.status(204).send();
	});
}
