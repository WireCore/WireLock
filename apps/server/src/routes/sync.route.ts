import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import prisma from '../database.js';
import { large } from '../lib/body.js';
import { change, id } from '../lib/format.js';
import { requireSession } from '../lib/fresh.js';
import { apply } from '../services/ChangeService.js';
import { requireProof } from '../services/KeyProofService.js';
import { sync } from '../services/SyncService.js';

const count = z.int().nonnegative();
const known = z.strictObject({
	accountId: id.optional(),
	keys: count,
	vaults: z.record(id, z.strictObject({ seq: count, epoch: id })),
	/// By the id of the organisation
	pins: z.record(z.string(), count).optional(),
	teams: z.record(z.string(), z.string()).optional(),
});

const outbox = z.strictObject({
	epochs: z.record(id, id),
	// Each is checked by itself: a bad one must not stop the others.
	changes: z
		.array(z.looseObject({ id: z.string() }))
		.min(1)
		.max(200),
	keys: count.optional(),
});

export function registerSyncRoutes(app: FastifyInstance): void {
	app.post('/api/v1/sync', large, async (request) => {
		const { user, session } = await requireSession(request);
		const body = known.parse(request.body);
		if (user.role !== 'service') return sync(user.id, body);
		// Without its key its token says nothing about the organisation.
		await requireProof(prisma, session.id, 1);
		// It has no record: its key is not under a password.
		return { ...(await sync(user.id, body)), keys: undefined };
	});

	app.post(
		'/api/v1/changes',
		{ ...large, bodyLimit: 4 * 1024 * 1024 },
		async (request) => {
			const { user } = await requireSession(request);
			const { epochs, changes, keys } = outbox.parse(request.body);
			const results = await apply(
				user.id,
				epochs,
				changes.map(
					(raw) =>
						change.safeParse(raw).data ?? {
							kind: 'invalid',
							id: raw.id,
						}
				),
				keys
			);
			return { results };
		}
	);
}
