import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { large } from '../lib/body.js';
import { id, publicKey, teamId } from '../lib/format.js';
import { requireSession } from '../lib/fresh.js';
import { forTeamKey, renewTeamKey } from '../services/RenewService.js';
import * as teams from '../services/TeamService.js';
import { callerOf, keyId, sent, vaults } from './orgKeys.route.js';
import { naming, requireEditor, requireOwnOrgs } from './orgs.route.js';

const grants = z.array(
	sent.extend({
		granteeType: z.enum(['member', 'org']),
		granteeId: z.string(),
	})
);
const key = z.strictObject({
	publicKey,
	grants: grants
		// At most one of each
		.refine(
			(grants) =>
				new Set(grants.map((g) => g.granteeType)).size === grants.length
		),
});
const newTeam = naming.extend({ id, key });
const newKey = key.safeExtend({ keyId });
const renewedKey = z.strictObject({ keyId, publicKey, grants, vaults });

type Params = { Params: { id: string } };
type Member = { Params: { id: string; memberId: string } };

/// With WireCloud teams and their members come from there only, but not their keys.
export function registerTeamRoutes(app: FastifyInstance): void {
	app.get<Params>('/api/v1/orgs/:id/teams', async (request) => {
		const { user } = await requireSession(request);
		return teams.list(user.id, request.params.id);
	});

	app.post<Params>('/api/v1/orgs/:id/teams', async (request, reply) => {
		const caller = callerOf(await requireSession(request));
		requireOwnOrgs();
		const team = newTeam.parse(request.body);
		await teams.create(caller, request.params.id, team);
		return reply.status(204).send();
	});

	app.patch<Params>('/api/v1/teams/:id', async (request, reply) => {
		const user = await requireEditor(request);
		const team = teamId.parse(request.params.id);
		const { name } = naming.parse(request.body);
		await teams.rename(user.id, team, name);
		return reply.status(204).send();
	});

	app.delete<Params>('/api/v1/teams/:id', async (request, reply) => {
		const user = await requireEditor(request);
		await teams.remove(user.id, teamId.parse(request.params.id));
		return reply.status(204).send();
	});

	app.put<Params>('/api/v1/teams/:id/keys', async (request, reply) => {
		const caller = callerOf(await requireSession(request));
		const team = teamId.parse(request.params.id);
		await teams.putKey(caller, team, newKey.parse(request.body));
		return reply.status(204).send();
	});

	app.put<Params>('/api/v1/teams/:id/keys/mine', async (request, reply) => {
		const caller = callerOf(await requireSession(request));
		const team = teamId.parse(request.params.id);
		await teams.adopt(caller, team, sent.parse(request.body));
		return reply.status(204).send();
	});

	app.get<Params>('/api/v1/teams/:id/keys/renew', async (request) => {
		const caller = callerOf(await requireSession(request));
		return forTeamKey(caller, teamId.parse(request.params.id));
	});

	app.post<Params>(
		'/api/v1/teams/:id/keys/renew',
		large,
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const team = teamId.parse(request.params.id);
			await renewTeamKey(caller, team, renewedKey.parse(request.body));
			return reply.status(204).send();
		}
	);

	const member = '/api/v1/teams/:id/members/:memberId';
	app.post<Member>(member, async (request, reply) => {
		const user = await requireEditor(request);
		const team = teamId.parse(request.params.id);
		const memberId = id.parse(request.params.memberId);
		await teams.addMember(user.id, team, memberId);
		return reply.status(204).send();
	});

	app.delete<Member>(member, async (request, reply) => {
		const user = await requireEditor(request);
		const team = teamId.parse(request.params.id);
		const memberId = id.parse(request.params.memberId);
		await teams.removeMember(user.id, team, memberId);
		return reply.status(204).send();
	});
}
