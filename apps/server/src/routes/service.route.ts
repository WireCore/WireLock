import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { bytes, id, publicKey, wrappedKey } from '../lib/format.js';
import { requireFresh, requireSession } from '../lib/fresh.js';
import * as provisioners from '../services/ServiceAccountService.js';

const token = bytes(32);
const access = z.strictObject({ memberId: id });
const setup = z.strictObject({
	token,
	newToken: token,
	key: z.strictObject({ publicKey, wrap: wrappedKey }),
	tag: bytes(32),
});
const signIn = z.strictObject({ token });

type Org = { Params: { id: string } };

/// Also in the mode `wirecloud`: a provisioner is WireLock's own.
export function registerServiceRoutes(app: FastifyInstance): void {
	app.get<Org>('/api/v1/orgs/:id/provisioner', async (request, reply) => {
		const { user } = await requireSession(request);
		const found = await provisioners.get(user.id, request.params.id);
		// `null` as JSON, not as an empty body.
		return reply.type('application/json').send(JSON.stringify(found));
	});

	app.post<Org>('/api/v1/orgs/:id/provisioner', async (request, reply) => {
		const { user } = await requireFresh(request);
		const { memberId } = access.parse(request.body);
		const { id } = request.params;
		const token = await provisioners.create(user.id, id, memberId);
		return reply
			.status(201)
			.header('cache-control', 'no-store')
			.send({ token });
	});

	app.delete<Org>('/api/v1/orgs/:id/provisioner', async (request, reply) => {
		const { user } = await requireFresh(request);
		await provisioners.remove(user.id, request.params.id);
		return reply.status(204).send();
	});

	const guarded = {
		config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
	};

	app.post('/api/v1/service/setup', guarded, async (request, reply) => {
		await provisioners.setup(setup.parse(request.body));
		return reply.status(204).send();
	});

	app.post('/api/v1/service/session', guarded, async (request, reply) => {
		const { token } = signIn.parse(request.body);
		const session = await provisioners.startSession(token, request.log);
		return reply
			.status(201)
			.header('cache-control', 'no-store')
			.send({ token: session });
	});
}
