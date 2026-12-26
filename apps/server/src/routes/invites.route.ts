import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import prisma from '../database.js';
import { ApiError } from '../lib/errors.js';
import { requireAdmin } from '../lib/fresh.js';
import * as invites from '../services/InviteService.js';

const body = z.strictObject({
	email: z.email().max(255).toLowerCase().optional(),
});

export function registerInviteRoutes(app: FastifyInstance): void {
	app.get('/api/v1/invites', async (request) => {
		await requireAdmin(request);
		return invites.list();
	});

	app.post('/api/v1/invites', async (request, reply) => {
		await requireAdmin(request);
		const { email } = body.parse(request.body);
		return reply.status(201).send(await invites.create(email));
	});

	app.delete<{ Params: { id: string } }>(
		'/api/v1/invites/:id',
		async (request, reply) => {
			await requireAdmin(request);
			if (!(await invites.remove(prisma, null, request.params.id))) {
				throw new ApiError(404, 'NF');
			}
			return reply.status(204).send();
		}
	);
}
