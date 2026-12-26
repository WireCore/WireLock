import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import prisma from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';
import { inTurn } from '../services/KeyService.js';
import { accessTaken, endSessions, lockUser, removeAccess } from './access.js';
import {
	joinTeam,
	localIdOf,
	name,
	plan,
	repeated,
	role,
	setPlan,
} from './contract.js';
import { externalId, settings } from './oidc.js';

type Tx = Prisma.TransactionClient;

const KEEP_MS = 90 * 24 * 60 * 60_000;
/// How many people one statement changes.
const CHUNK = 1000;

const about = <const T extends string[], F extends z.ZodRawShape>(
	types: T,
	fields: F
) =>
	z.object({
		id: externalId,
		sequence: z.int().nonnegative(),
		type: z.literal(types),
		...fields,
	});
const company = externalId;
const account = externalId;
const team = externalId;

/// What WireCloud reports, by its own ids.
const event = z.discriminatedUnion('type', [
	about(['membership.revoked'], { company, account }),
	about(['membership.role_changed'], { company, account, role }),
	about(['org.deleted'], { company }),
	about(['org.suspended', 'org.resumed'], {
		company: company.optional(),
		account: account.optional(),
	}).refine((e) => (e.company === undefined) !== (e.account === undefined)),
	about(['account.suspended', 'account.deleted'], { account }),
	about(['team.deleted'], { company, team }),
	about(['team.member_added'], { company, account, team, team_name: name }),
	about(['team.member_removed'], { company, account, team }),
	about(['membership.snapshot'], {
		memberships: z.array(z.object({ company, account, role })),
		companies: z.array(z.object({ company, plan })).default([]),
		private_accounts: z.array(account).default([]),
	}),
]);
type Event = z.infer<typeof event>;
type Snapshot = Extract<Event, { type: 'membership.snapshot' }>;

/// Applies the events in this order, each as a whole or not at all. If one
/// fails, those before it stay, and WireCloud sends all of them again. Events
/// take access, never data: keys, vaults and entries are not touched.
/// `rejected`: not a valid event, `ignored`: applied before or out of date.
export function applyEvents(events: unknown[]) {
	// WireCloud repeats a request that takes long: it waits without a connection.
	return inTurn('events', async () => {
		const result = { applied: 0, ignored: 0, rejected: 0 };
		for (const value of events) {
			const { data } = event.safeParse(value);
			if (!data) result.rejected++;
			else if (await applyOnce(data)) result.applied++;
			else result.ignored++;
		}
		return result;
	});
}

/// False if the event was applied before, or a later one of the same company or
/// person.
const applyOnce = (event: Event) =>
	repeated(async (tx) => {
		// Also with several servers one after the other
		await tx.$queryRaw`
			SELECT \`key\` FROM InstanceSetting
			WHERE \`key\` = 'events-lock' FOR UPDATE`;
		const { id: eventId, sequence } = event;
		const issuer = settings().WIRECLOUD_TOOL_ISSUER;
		const scopeKey = scopeOf(event);
		const seen =
			(await tx.contractEvent.findUnique({
				where: { issuer_eventId: { issuer, eventId } },
			})) ??
			(await tx.contractEvent.findFirst({
				where: { issuer, scopeKey, sequence: { gt: sequence } },
			}));
		if (seen) return false;
		await tx.contractEvent.create({
			data: { issuer, eventId, scopeKey, sequence },
		});
		await apply(tx, event);
		return true;
	});

/// Whom it is about.
const ownerOf = (
	event: Event
): { type: string; company?: string; account?: string } => event;

function scopeOf(event: Event): string {
	const { company, account } = ownerOf(event);
	if (company) return `company:${company}`;
	return account ? `account:${account}` : 'snapshot';
}

/// What WireCloud names and this server does not know yet stays unknown.
async function apply(tx: Tx, event: Event): Promise<void> {
	if (event.type === 'membership.snapshot') return applySnapshot(tx, event);
	const { company, account } = ownerOf(event);
	const organizationId = company && (await localIdOf(tx, 'company', company));
	const userId = account && (await localIdOf(tx, 'user', account));
	if (userId) await lockUser(tx, userId);

	switch (event.type) {
		case 'membership.revoked':
			if (!organizationId || !userId) return;
			await removeAccess(tx, [userId], [organizationId]);
			return accessTaken(tx, [userId]);
		case 'membership.role_changed':
			if (!organizationId || !userId) return;
			await tx.member.updateMany({
				where: { organizationId, userId },
				data: { role: event.role },
			});
			return;
		case 'org.deleted': {
			if (!organizationId) return;
			const members = await tx.member.findMany({
				where: { organizationId },
			});
			for (const userIds of chunks(members.map((m) => m.userId))) {
				await lockUser(tx, ...userIds);
				await removeAccess(tx, userIds, [organizationId]);
				await accessTaken(tx, userIds);
			}
			return;
		}
		case 'org.suspended':
		case 'org.resumed': {
			const suspended = event.type === 'org.suspended';
			const ownerKey = organizationId
				? `o:${organizationId}`
				: userId && `u:${userId}`;
			if (!ownerKey) return;
			await tx.suspension.deleteMany({ where: { ownerKey } });
			if (suspended) await tx.suspension.create({ data: { ownerKey } });
			// The members of a company stay: WireCloud revokes them one by one.
			if (!userId) return;
			await tx.user.updateMany({
				where: { id: userId },
				data: { privateAccess: !suspended },
			});
			if (suspended) await accessTaken(tx, [userId]);
			return;
		}
		case 'account.suspended':
		case 'account.deleted':
			if (!userId) return;
			await tx.teamMember.deleteMany({ where: { userId } });
			await tx.member.deleteMany({ where: { userId } });
			await tx.user.updateMany({
				where: { id: userId },
				data: { privateAccess: false },
			});
			return endSessions(tx, userId);
		case 'team.deleted': {
			const id = await localIdOf(tx, 'team', event.team);
			if (!organizationId || !id) return;
			const members = await tx.teamMember.findMany({
				where: { teamId: id },
			});
			for (const userIds of chunks(members.map((m) => m.userId))) {
				await lockUser(tx, ...userIds);
			}
			// With its members
			await tx.team.deleteMany({ where: { id, organizationId } });
			return;
		}
		case 'team.member_added': {
			if (!organizationId || !userId) return;
			// A new membership comes with the next sign-in.
			const member = await tx.member.findUnique({
				where: { organizationId_userId: { organizationId, userId } },
			});
			if (!member) return;
			const { team: id, team_name: name } = event;
			await joinTeam(tx, userId, organizationId, { id, name });
			return;
		}
		case 'team.member_removed': {
			const teamId = await localIdOf(tx, 'team', event.team);
			if (!organizationId || !userId || !teamId) return;
			await tx.teamMember.deleteMany({
				where: { teamId, userId, team: { organizationId } },
			});
			return;
		}
	}
}

function chunks(userIds: string[]): string[][] {
	const sorted = userIds.toSorted();
	return Array.from({ length: Math.ceil(sorted.length / CHUNK) }, (_, i) =>
		sorted.slice(i * CHUNK, (i + 1) * CHUNK)
	);
}

/// All memberships in the companies it names, as they should be. A membership
/// that is not listed ends, a missing one comes with the next sign-in. Companies
/// it does not name stay as they are. Locks only people for whom something
/// changes.
async function applySnapshot(tx: Tx, event: Snapshot): Promise<void> {
	const refs = await tx.externalRef.findMany({
		where: { issuer: settings().WIRECLOUD_ISSUER, kind: { not: 'team' } },
	});
	const idsOf = (kind: string) =>
		new Map(
			refs
				.filter((ref) => ref.kind === kind)
				.map((ref) => [ref.externalId, ref.localId])
		);
	const userIds = idsOf('user');
	const organizationIds = idsOf('company');

	/// The roles by person, for each company it names.
	const wanted = new Map<string | undefined, Map<string | undefined, string>>(
		[...event.companies, ...event.memberships].map(({ company }) => [
			organizationIds.get(company),
			new Map(),
		])
	);
	for (const { company, account, role } of event.memberships) {
		wanted
			.get(organizationIds.get(company))!
			.set(userIds.get(account), role);
	}
	const changes = (await tx.member.findMany()).flatMap((member) => {
		const { organizationId, userId } = member;
		const roles = wanted.get(organizationId);
		const role = roles?.get(userId);
		if (!roles || role === member.role) return [];
		return [{ organizationId, userId, role }];
	});
	const listed = new Set(event.private_accounts.map((a) => userIds.get(a)));
	const privately = new Set(
		(
			await tx.user.findMany({
				where: { privateAccess: false },
				select: { id: true },
			})
		)
			.map(({ id }) => id)
			.filter((id) => listed.has(id))
	);

	const people = new Set([...changes.map((c) => c.userId), ...privately]);
	for (const chunk of chunks([...people])) {
		await lockUser(tx, ...chunk);
		// First: who has it keeps the sessions without a company.
		await tx.user.updateMany({
			where: { id: { in: chunk.filter((id) => privately.has(id)) } },
			data: { privateAccess: true },
		});
		const inChunk = new Set(chunk);
		const here = changes.filter((c) => inChunk.has(c.userId));
		const keyOf = (c: (typeof here)[number]) =>
			`${c.organizationId} ${c.role}`;
		for (const key of new Set(here.map(keyOf))) {
			const group = here.filter((c) => keyOf(c) === key);
			const { organizationId, role } = group[0]!;
			const ids = group.map((c) => c.userId);
			if (role === undefined) {
				await removeAccess(tx, ids, [organizationId]);
			} else {
				await tx.member.updateMany({
					where: { organizationId, userId: { in: ids } },
					data: { role },
				});
			}
		}
		await accessTaken(
			tx,
			here.filter((c) => c.role === undefined).map((c) => c.userId)
		);
	}

	// Companies after the people and in the order of a sign-in
	const owners = event.companies
		.toSorted((a, b) => (a.company < b.company ? -1 : 1))
		.flatMap(({ company, plan }) => {
			const id = organizationIds.get(company);
			return id ? [{ ownerKey: `o:${id}`, plan }] : [];
		});
	const ownerKey = { in: owners.map((owner) => owner.ownerKey) };
	await tx.suspension.deleteMany({ where: { ownerKey } });
	const plans = new Map(
		(await tx.planLimit.findMany({ where: { ownerKey } })).map((row) => [
			row.ownerKey,
			{ key: row.planKey, limits: row.limits },
		])
	);
	for (const { ownerKey, plan } of owners) {
		if (!isDeepStrictEqual(plans.get(ownerKey), plan ?? undefined))
			await setPlan(tx, ownerKey, plan);
	}
}

/// Deletes events older than 90 days, but of each company and person the latest
/// one stays: with it, older ones are still recognised.
export const clearEvents = () =>
	prisma.$executeRaw`
		DELETE e FROM ContractEvent e
		JOIN (
			SELECT issuer, scopeKey, MAX(sequence) AS latest
			FROM ContractEvent GROUP BY issuer, scopeKey
		) l ON l.issuer = e.issuer AND l.scopeKey = e.scopeKey
		WHERE e.sequence < l.latest
		AND e.createdAt < ${new Date(Date.now() - KEEP_MS)}`;
