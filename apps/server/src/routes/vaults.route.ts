import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { id, publicKey, sealedName, teamId, vaultKey } from '../lib/format.js';
import { requireSession } from '../lib/fresh.js';
import { RIGHTS } from '../services/access.js';
import * as grants from '../services/GrantService.js';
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
});
const teamGrant = memberGrant.extend({
	granteeType: z.literal('team'),
	granteeId: teamId,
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
const newRight = z.strictObject({ right });
const own = z.strictObject(sent);

type Params = { Params: { id: string } };
type Grant = { Params: { id: string; granteeId: string } };

/// The routes to the grant of a member and of a team
const GRANTS = [
	['member', '/api/v1/vaults/:id/grants/:granteeId', id],
	['team', '/api/v1/vaults/:id/grants/teams/:granteeId', teamId],
] as const;

/// Vaults of organisations. Private ones and all entries go through `changes`.
export function registerVaultRoutes(app: FastifyInstance): void {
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
