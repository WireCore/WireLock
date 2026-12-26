import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
	pins,
	publicKey,
	vaultKey,
	wrappedKey as wrap,
} from '../lib/format.js';
import { requireFresh, requireSession } from '../lib/fresh.js';
import * as orgKeys from '../services/OrgKeyService.js';

export const keyId = z.int().positive();
/// The sender by public key; the server checks that it is the caller's.
const from = publicKey;

const membershipKey = z.strictObject({ keyId, publicKey, wrap });
const newPins = z.strictObject({ revision: z.int().nonnegative(), pins });
const orgKey = z.strictObject({ publicKey, from, wrap });
export const sent = z.strictObject({ keyId, from, wrap });
/// Of a vault, for the org
const sentVault = sent.extend({ keyVersion: keyId, wrap: vaultKey });
/// Of a team, for one of its members or the org
const sentTeam = sent.extend({ teamKeyId: keyId });
const page = z.strictObject({ after: z.uuid().optional() });
const policy = z.strictObject({ adminsSeeAll: z.boolean() });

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
	app.put<Params>(
		'/api/v1/orgs/:id/membership-key',
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const key = membershipKey.parse(request.body);
			await orgKeys.createMembershipKey(caller, request.params.id, key);
			return reply.status(204).send();
		}
	);

	app.put<Params>('/api/v1/orgs/:id/membership-key/pins', async (request) => {
		const caller = callerOf(await requireSession(request));
		const body = newPins.parse(request.body);
		const { id } = request.params;
		return { revision: await orgKeys.putPins(caller, id, body) };
	});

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
		const { adminsSeeAll } = policy.parse(request.body);
		await orgKeys.setPolicy(caller, request.params.id, adminsSeeAll);
		return reply.status(204).send();
	});
}
