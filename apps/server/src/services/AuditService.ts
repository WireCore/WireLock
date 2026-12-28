import prisma from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';

const KEEP_MS = 90 * 24 * 60 * 60_000;
const PAGE = 100;

/// What the log of an organisation tells of. docs/protocol.md has the `data` of
/// each: only ids, roles and rights, never a name, an address or a code.
export const ACTIONS = [
	'org.create',
	'org.rename',
	'org.delete',
	'org.suspend',
	'org.resume',
	'invite.create',
	'invite.delete',
	'member.join',
	'member.role',
	'member.leave',
	'member.remove',
	'member.key',
	'member.renew',
	'orgkey.create',
	'orgkey.renew',
	'orgkey.give',
	'orgkey.lose',
	'policy.change',
	'provisioner.create',
	'provisioner.setup',
	'provisioner.remove',
	'recovery.request',
	'recovery.withdraw',
	'recovery.deny',
	'recovery.approve',
	'team.create',
	'team.rename',
	'team.delete',
	'team.add',
	'team.remove',
	'teamkey.create',
	'teamkey.renew',
	'teamkey.give',
	'teamkey.lose',
	'teamkey.unopened',
	'vault.create',
	'vault.rename',
	'vault.renew',
	'vault.cleared',
	'vault.delete',
	'grant.give',
	'grant.change',
	'grant.withdraw',
	'grant.unopened',
	'entry.create',
	'entry.change',
	'entry.trash',
	'entry.restore',
	'entry.delete',
] as const;
export type Action = (typeof ACTIONS)[number];

type Data = Record<string, string | number | boolean>;
export interface AuditEntry {
	organizationId: string;
	actorId: string | null;
	action: Action;
	data: Data;
}

/// Adds an event, or one for each of a list of `data`, with `tx`, the transaction
/// of the change it tells of, so that all is stored or nothing. `actorId` is the
/// `User.id`, null for the server.
export async function record(
	tx: Prisma.TransactionClient,
	organizationId: string,
	actorId: string | null,
	action: Action,
	data: Data | Data[] = {}
): Promise<void> {
	const events = [data].flat();
	await recordAll(
		tx,
		events.map((data) => ({ organizationId, actorId, action, data }))
	);
}

/// Different events with one statement, in this order.
export async function recordAll(
	tx: Prisma.TransactionClient,
	events: AuditEntry[]
): Promise<void> {
	await tx.auditEvent.createMany({ data: events });
}

/// One page, the newest first; `before` is the last id of the page before it.
export async function list(
	organizationId: string,
	{
		before,
		actor,
		action,
	}: { before?: number; actor?: string; action?: Action }
) {
	const events = await prisma.auditEvent.findMany({
		where: {
			organizationId,
			id: { lt: before },
			actorId: actor,
			action,
		},
		select: { id: true, at: true, actorId: true, action: true, data: true },
		orderBy: { id: 'desc' },
		take: PAGE,
	});
	// JSON has no BigInt.
	return events.map((event) => ({ ...event, id: Number(event.id) }));
}

export const clearAudit = () =>
	prisma.auditEvent.deleteMany({
		where: { at: { lt: new Date(Date.now() - KEEP_MS) } },
	});
