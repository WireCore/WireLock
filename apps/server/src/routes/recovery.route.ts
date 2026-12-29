import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import prisma from '../database.js';
import { large } from '../lib/body.js';
import {
	accountRecord,
	id,
	publicKey,
	userKeyId,
	vault,
	wrappedKey as wrap,
} from '../lib/format.js';
import { requireFresh, requireSession } from '../lib/fresh.js';
import { limit } from '../lib/limit.js';
import { languageOf } from '../lib/mails.js';
import { requireMember } from '../services/OrgService.js';
import * as recovery from '../services/RecoveryService.js';
import { callerOf, keyId } from './orgKeys.route.js';

const next = z.strictObject({ accountId: id, record: accountRecord });
const restored = z.strictObject({
	keyId: userKeyId,
	vaults: z.array(vault.omit({ name: true })),
	memberships: z.array(z.strictObject({ orgId: z.string(), keyId, wrap })),
});
const approval = z.strictObject({
	userKeyId,
	publicKey,
	membershipKeyId: keyId,
	orgKeyId: keyId,
	wrap,
});

type Params = { Params: { id: string } };

/// The own next account record, and the requests to the holders of an org key.
export function registerRecoveryRoutes(app: FastifyInstance): void {
	const stored = limit(
		app,
		5,
		'1 hour',
		async (request) => (await requireSession(request)).user.id
	);
	/// Each one can send a mail to every manager. By the stored id, see `renewed` in
	/// orgKeys.route.ts.
	const asked = limit(app, 5, '1 hour', async (request) => {
		const { user } = await requireSession(request);
		const { id } = request.params as Params['Params'];
		const member = await requireMember(prisma, user.id, id);
		return `${user.id} ${member.organizationId}`;
	});
	/// Not awaited: the answer does not wait for a mail server.
	const tell = (
		request: FastifyRequest,
		what: 'request' | 'approval',
		memberId: string
	) =>
		void recovery.tell(
			what,
			memberId,
			languageOf(request.headers['accept-language']),
			(error) => request.log.error({ err: error }, 'mail not sent')
		);

	app.put('/api/v1/keys/me/next', async (request, reply) => {
		const caller = callerOf(await requireFresh(request));
		const sent = next.parse(request.body);
		await stored(request, reply);
		await recovery.putNext(caller, sent);
		return reply.status(204).send();
	});

	app.delete('/api/v1/keys/me/next', async (request, reply) => {
		await recovery.removeNext(callerOf(await requireSession(request)));
		return reply.status(204).send();
	});

	app.post('/api/v1/keys/me/restore', large, async (request) => {
		const caller = callerOf(await requireSession(request));
		const sent = restored.parse(request.body);
		return { revision: await recovery.restore(caller, sent) };
	});

	app.post<Params>(
		'/api/v1/orgs/:id/recovery-requests',
		async (request, reply) => {
			const { user } = await requireSession(request);
			await asked(request, reply);
			const { id, memberId, isTold } = await recovery.request(
				user.id,
				request.params.id
			);
			if (isTold) tell(request, 'request', memberId);
			return reply.status(201).send({ id });
		}
	);

	app.get<Params>('/api/v1/orgs/:id/recovery-requests', async (request) => {
		const caller = callerOf(await requireSession(request));
		return recovery.list(caller, request.params.id);
	});

	app.post<Params>(
		'/api/v1/recovery-requests/:id/approve',
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			const sent = approval.parse(request.body);
			const { id } = request.params;
			tell(request, 'approval', await recovery.approve(caller, id, sent));
			return reply.status(204).send();
		}
	);

	app.delete<Params>(
		'/api/v1/recovery-requests/:id',
		async (request, reply) => {
			const caller = callerOf(await requireSession(request));
			await recovery.removeRequest(caller, request.params.id);
			return reply.status(204).send();
		}
	);
}
