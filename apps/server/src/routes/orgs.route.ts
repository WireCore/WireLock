import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import prisma from '../database.js';
import { env } from '../lib/env.js';
import { ApiError } from '../lib/errors.js';
import { id, teamId } from '../lib/format.js';
import { requireSession } from '../lib/fresh.js';
import { ACTIONS, list } from '../services/AuditService.js';
import * as orgs from '../services/OrgService.js';
import { MANAGERS } from '../wirecloud/access.js';
import { role } from '../wirecloud/contract.js';

export const naming = z.strictObject({
	name: z.string().trim().min(1).max(255),
});
const newRole = z.strictObject({ role });
const newInvite = z.strictObject({
	email: z.email().max(255).toLowerCase(),
	role: role.exclude(['owner']),
	teamId: teamId.optional(),
});
const search = z.strictObject({
	before: z.coerce.number().int().positive().optional(),
	actor: z.string().optional(),
	action: z.enum(ACTIONS).optional(),
});

type Org = { Params: { id: string } };
type Member = { Params: { id: string; memberId: string } };
type Invite = { Params: { id: string; inviteId: string } };
type Code = { Params: { code: string } };

/// With WireCloud companies, their members, roles and teams come from there only.
export function requireOwnOrgs(): void {
	if (env.AUTH_MODE === 'wirecloud') throw new ApiError(403, 'WC-MG');
}

/// Who changes something here.
export async function requireEditor(request: FastifyRequest) {
	const { user } = await requireSession(request);
	requireOwnOrgs();
	return user;
}

export function registerOrgRoutes(app: FastifyInstance): void {
	app.post('/api/v1/orgs', async (request, reply) => {
		const user = await requireEditor(request);
		if (user.role !== 'admin' && env.REGISTRATION !== 'open')
			throw new ApiError(403, 'A-NATR');
		const { name } = naming.parse(request.body);
		return reply.status(201).send(await orgs.create(user.id, name));
	});

	app.patch<Org>('/api/v1/orgs/:id', async (request, reply) => {
		const user = await requireEditor(request);
		const { name } = naming.parse(request.body);
		await orgs.rename(user.id, request.params.id, name);
		return reply.status(204).send();
	});

	app.delete<Org>('/api/v1/orgs/:id', async (request, reply) => {
		const user = await requireEditor(request);
		await orgs.remove(user.id, request.params.id);
		return reply.status(204).send();
	});

	app.get<Org>('/api/v1/orgs/:id/members', async (request) => {
		const { user } = await requireSession(request);
		return orgs.members(user.id, request.params.id);
	});

	app.patch<Member>(
		'/api/v1/orgs/:id/members/:memberId',
		async (request, reply) => {
			const user = await requireEditor(request);
			const memberId = id.parse(request.params.memberId);
			const { role } = newRole.parse(request.body);
			await orgs.changeRole(user.id, request.params.id, memberId, role);
			return reply.status(204).send();
		}
	);

	app.delete<Member>(
		'/api/v1/orgs/:id/members/:memberId',
		async (request, reply) => {
			const user = await requireEditor(request);
			const memberId = id.parse(request.params.memberId);
			await orgs.removeMember(user.id, request.params.id, memberId);
			return reply.status(204).send();
		}
	);

	app.get<Org>('/api/v1/orgs/:id/invites', async (request) => {
		const user = await requireEditor(request);
		return orgs.listInvites(user.id, request.params.id);
	});

	app.post<Org>('/api/v1/orgs/:id/invites', async (request, reply) => {
		const user = await requireEditor(request);
		const wanted = newInvite.parse(request.body);
		const created = await orgs.invite(user.id, request.params.id, wanted);
		return reply.status(201).send(created);
	});

	app.delete<Invite>(
		'/api/v1/orgs/:id/invites/:inviteId',
		async (request, reply) => {
			const user = await requireEditor(request);
			const { id, inviteId } = request.params;
			await orgs.withdraw(user.id, id, inviteId);
			return reply.status(204).send();
		}
	);

	app.get<Code>(
		'/api/v1/org-invites/:code',
		{ config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
		(request) => {
			requireOwnOrgs();
			return orgs.preview(request.params.code);
		}
	);

	app.post<Code>('/api/v1/org-invites/:code/accept', async (request) => {
		const user = await requireEditor(request);
		return orgs.accept(user, request.params.code);
	});

	app.get<Org>('/api/v1/orgs/:id/audit', async (request) => {
		const { user } = await requireSession(request);
		const { organizationId } = await orgs.requireMember(
			prisma,
			user.id,
			request.params.id,
			MANAGERS
		);
		return list(organizationId, search.parse(request.query));
	});
}
