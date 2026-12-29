import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { large } from '../lib/body.js';
import { accountRecord, bytes, id, userKeyId, vault } from '../lib/format.js';
import { requireFresh, requireSession } from '../lib/fresh.js';
import * as proofs from '../services/KeyProofService.js';
import * as keys from '../services/KeyService.js';

const newKeys = z.strictObject({
	accountId: id,
	record: accountRecord,
	vaults: z.array(vault).min(1).max(200),
	again: z.literal(true).optional(),
});

const revision = z.int().positive();
const { password, recovery, pending } = accountRecord.shape;
const keyChange = z.strictObject({
	revision,
	change: z.union([
		z.strictObject({ password }),
		z.strictObject({ recovery, pending }),
		z.strictObject({ password, recovery, pending }),
	]),
});
const noPending = z.strictObject({ revision, pending: z.null() });

const seen = z
	.strictObject({
		revision,
		vaults: z.record(
			id,
			z.strictObject({ seq: z.int().nonnegative(), epoch: id })
		),
	})
	.optional();

/// Of a sealed one, else it is about the active key
const whichKey = z.strictObject({ keyId: userKeyId }).optional();
const proofAnswer = z.strictObject({ id: z.uuid(), tag: bytes(32) });

export function registerKeyRoutes(app: FastifyInstance): void {
	app.get('/api/v1/keys/me', async (request) => {
		const { user } = await requireSession(request);
		return keys.get(user.id);
	});

	app.post('/api/v1/keys/me', large, async (request, reply) => {
		const { user } = await requireSession(request);
		const revision = await keys.create(
			user.id,
			newKeys.parse(request.body)
		);
		return reply.status(201).send({ revision });
	});

	app.put('/api/v1/keys/me', async (request) => {
		const { user, session } = await requireFresh(request);
		const { revision, change } = keyChange.parse(request.body);
		return {
			revision: await keys.change(user.id, session.id, revision, change),
		};
	});

	app.put('/api/v1/keys/me/pending', async (request) => {
		const { user } = await requireSession(request);
		const { revision } = noPending.parse(request.body);
		return { revision: await keys.clearPending(user.id, revision) };
	});

	app.delete('/api/v1/keys/me', async (request, reply) => {
		const { user } = await requireFresh(request);
		await keys.remove(user.id, seen.parse(request.body ?? undefined));
		return reply.status(204).send();
	});

	app.post('/api/v1/keys/me/proof/challenge', async (request, reply) => {
		const { user, session } = await requireSession(request);
		const which = whichKey.parse(request.body ?? undefined);
		const challenge = await proofs.createChallenge(
			user.id,
			session.id,
			which?.keyId
		);
		return reply.status(201).send(challenge);
	});

	app.post('/api/v1/keys/me/proof', async (request, reply) => {
		const { user, session } = await requireSession(request);
		const { id, tag } = proofAnswer.parse(request.body);
		await proofs.verify(user.id, session.id, id, tag);
		return reply.status(204).send();
	});
}
