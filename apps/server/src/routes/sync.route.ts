import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { change, id } from '../lib/format.js';
import { requireSession } from '../lib/fresh.js';
import { apply } from '../services/ChangeService.js';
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
	app.post('/api/v1/sync', async (request) => {
		const { user } = await requireSession(request);
		return sync(user.id, known.parse(request.body));
	});

	app.post(
		'/api/v1/changes',
		{ bodyLimit: 4 * 1024 * 1024 },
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
