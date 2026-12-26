import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import prisma from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';
import { record } from '../services/AuditService.js';
import { inTurn } from '../services/KeyService.js';
import { endMembers, setRole } from '../services/OrgService.js';
import { dropTeam, leaveTeam } from '../services/TeamService.js';
import { accessTaken, endSessions, lockOrg, lockUser } from './access.js';
import {
	applyContract,
	joinTeam,
	localIdOf,
	name,
	NO_ACCESS,
	plan,
	repeated,
	role,
	setPlan,
} from './contract.js';
import { externalId, settings } from './oidc.js';

type Tx = Prisma.TransactionClient;

/// The events of WireCloud that this server understands.
export const EVENTS = [
	'membership.revoked',
	'membership.role_changed',
	'team.deleted',
	'account.suspended',
	'account.deleted',
	'org.deleted',
	'membership.snapshot',
	'team.member_added',
	'team.member_removed',
	'org.suspended',
	'org.resumed',
];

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
/// take access and what others have wrapped for it, never data: the keys of the person,
/// vaults and entries stay.
/// `rejected`: not a valid event, `ignored`: applied before or out of date.
/// WireCloud does not look at these numbers, so the log tells of them.
export function applyEvents(events: unknown[], log: FastifyBaseLogger) {
	// WireCloud repeats a request that takes long: it waits without a connection.
	return inTurn('events', async () => {
		const result = { applied: 0, ignored: 0, rejected: 0 };
		for (const value of events) {
			const { data, error } = event.safeParse(value, {
				reportInput: true,
			});
			if (!data) {
				result.rejected++;
				warnOfInvalid(value, error, log);
				continue;
			}
			const outcome = await applyOnce(data);
			if (outcome === 'applied') result.applied++;
			else result.ignored++;
			if (outcome === 'late') {
				const { type } = data;
				log.warn({ code: 'WC-SQ', type }, 'event out of date');
			}
		}
		return result;
	});
}

/// Nothing of the event itself, except for a type we know.
function warnOfInvalid(
	value: unknown,
	{ issues }: z.ZodError,
	log: FastifyBaseLogger
): void {
	const given = (value as { type?: unknown } | null)?.type;
	const type = EVENTS.find((known) => known === given);
	const unknownRole = issues.some(
		({ path, input }) => path.at(-1) === 'role' && typeof input === 'string'
	);
	if (type && unknownRole)
		log.warn({ code: 'WC-UR', type }, 'unknown role of WireCloud');
	else log.warn({ code: 'WC-EV', type }, 'event not understood');
}

/// `seen`: applied before, `late`: a later one of the same company or person was.
const applyOnce = (event: Event) =>
	repeated(async (tx): Promise<'applied' | 'seen' | 'late'> => {
		// Also with several servers one after the other
		await tx.$queryRaw`
			SELECT \`key\` FROM InstanceSetting
			WHERE \`key\` = 'events-lock' FOR UPDATE`;
		const { id: eventId, sequence } = event;
		const issuer = settings().WIRECLOUD_TOOL_ISSUER;
		const scopeKey = scopeOf(event);
		const seen = await tx.contractEvent.findUnique({
			where: { issuer_eventId: { issuer, eventId } },
		});
		if (seen) return 'seen';
		const later = await tx.contractEvent.findFirst({
			where: { issuer, scopeKey, sequence: { gt: sequence } },
		});
		if (later) return 'late';
		await tx.contractEvent.create({
			data: { issuer, eventId, scopeKey, sequence },
		});
		await apply(tx, event);
		return 'applied';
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

/// What WireCloud names and this server does not know yet stays unknown. Locks the
/// people, then the companies, as everything does that changes keys and access. Nothing
/// is refused because of keys that get lost: they are stale then.
async function apply(tx: Tx, event: Event): Promise<void> {
	if (event.type === 'membership.snapshot') return applySnapshot(tx, event);
	const { company, account } = ownerOf(event);
	const organizationId = company && (await localIdOf(tx, 'company', company));
	const userId = account && (await localIdOf(tx, 'user', account));
	if (userId) await lockUser(tx, userId);
	const memberHere = async () => {
		if (!organizationId || !userId) return null;
		await lockOrg(tx, organizationId);
		return tx.member.findUnique({
			where: { organizationId_userId: { organizationId, userId } },
		});
	};

	switch (event.type) {
		case 'membership.revoked': {
			if (!organizationId || !userId) return;
			const member = await memberHere();
			if (member) await endMembers(tx, [member], null, false);
			return accessTaken(tx, [userId]);
		}
		case 'membership.role_changed': {
			const member = await memberHere();
			if (!member || member.role === event.role) return;
			await setRole(tx, member, event.role, null, false);
			return accessTaken(tx, [member.userId]);
		}
		case 'org.deleted': {
			if (!organizationId) return;
			const where = { organizationId };
			const lockAll = async () => {
				const members = await tx.member.findMany({ where });
				await lockUsers(
					tx,
					members.map((m) => m.userId)
				);
				return members;
			};
			await lockAll();
			// Waits for sign-ins that name it; later ones see the mark.
			await lockOrg(tx, organizationId);
			// Who came in meanwhile, too. Only here people are locked after the company.
			for (const some of chunks(await lockAll())) {
				await endMembers(tx, some, null, false);
				await accessTaken(
					tx,
					some.map((m) => m.userId)
				);
			}
			await tx.organization.updateMany({
				where: { id: organizationId },
				data: { deletedAt: new Date() },
			});
			return;
		}
		case 'org.suspended':
		case 'org.resumed': {
			const suspended = event.type === 'org.suspended';
			// The members of a company stay: WireCloud revokes them one by one.
			if (organizationId) {
				await lockOrg(tx, organizationId);
				return setSuspended(tx, organizationId, suspended);
			}
			if (!userId) return;
			const ownerKey = `u:${userId}`;
			await tx.suspension.deleteMany({ where: { ownerKey } });
			if (suspended) await tx.suspension.create({ data: { ownerKey } });
			await tx.user.updateMany({
				where: { id: userId },
				data: { privateAccess: !suspended },
			});
			if (suspended) await accessTaken(tx, [userId]);
			return;
		}
		case 'account.suspended':
			if (!userId) return;
			// Like a sign-in that is refused: the memberships rest until the next one.
			await applyContract(tx, userId, NO_ACCESS, new Date());
			return endSessions(tx, userId);
		case 'account.deleted': {
			if (!userId) return;
			const members = await tx.member.findMany({ where: { userId } });
			await lockOrg(tx, ...members.map((m) => m.organizationId));
			for (const member of members)
				await endMembers(tx, [member], null, false);
			await tx.user.updateMany({
				where: { id: userId },
				data: { privateAccess: false },
			});
			return endSessions(tx, userId);
		}
		case 'team.deleted': {
			const id = await localIdOf(tx, 'team', event.team);
			if (!organizationId || !id) return;
			const members = await tx.teamMember.findMany({
				where: { teamId: id, team: { organizationId } },
			});
			const userIds = members.map((m) => m.userId);
			await lockUsers(tx, userIds);
			// Waits for sign-ins that name it; later ones see the mark.
			await lockOrg(tx, organizationId);
			const team = { id, organizationId };
			if (!(await tx.team.count({ where: team }))) return;
			await dropTeam(tx, team, null);
			// If it comes back it is another one: no wrap of this one fits.
			await tx.externalRef.updateMany({
				where: { kind: 'team', localId: id },
				data: { deletedAt: new Date(), localId: randomUUID() },
			});
			for (const some of chunks(userIds)) await accessTaken(tx, some);
			return;
		}
		case 'team.member_added': {
			// A new membership comes with the next sign-in.
			const member = await memberHere();
			if (!member) return;
			const { team: id, team_name: name } = event;
			await joinTeam(tx, member, { id, name });
			return;
		}
		case 'team.member_removed': {
			const member = await memberHere();
			const teamId = await localIdOf(tx, 'team', event.team);
			if (!member || !teamId) return;
			if (await leaveTeam(tx, member, teamId, null, false))
				await accessTaken(tx, [member.userId]);
			return;
		}
	}
}

const chunks = <T>(all: T[]): T[][] =>
	Array.from({ length: Math.ceil(all.length / CHUNK) }, (_, i) =>
		all.slice(i * CHUNK, (i + 1) * CHUNK)
	);

/// Any number of people, always in the same order.
async function lockUsers(tx: Tx, userIds: string[]): Promise<void> {
	for (const some of chunks(userIds.toSorted())) await lockUser(tx, ...some);
}

/// Lock the organisation first.
async function setSuspended(
	tx: Tx,
	organizationId: string,
	suspended: boolean
): Promise<void> {
	const ownerKey = `o:${organizationId}`;
	const { count } = await tx.suspension.deleteMany({ where: { ownerKey } });
	if (suspended) await tx.suspension.create({ data: { ownerKey } });
	if (suspended === count > 0) return;
	const action = suspended ? 'org.suspend' : 'org.resume';
	await record(tx, organizationId, null, action);
}

/// All memberships in the companies it names, as they should be. A membership
/// that is not listed ends, a missing one comes with the next sign-in. One that rests
/// goes on resting. Companies it does not name stay as they are. Locks only people and
/// companies for whom something changes.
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
	const changesNow = async () =>
		(await tx.member.findMany()).flatMap((member) => {
			const roles = wanted.get(member.organizationId);
			const role = roles?.get(member.userId);
			return !roles || role === member.role ? [] : [{ member, role }];
		});
	const planned = await changesNow();

	const owners = event.companies.flatMap(({ company, plan }) => {
		const id = organizationIds.get(company);
		return id ? [{ id, ownerKey: `o:${id}`, plan }] : [];
	});
	const ownerKey = { in: owners.map((owner) => owner.ownerKey) };
	const suspended = new Set(
		(await tx.suspension.findMany({ where: { ownerKey } })).map(
			(row) => row.ownerKey
		)
	);
	const plans = new Map(
		(await tx.planLimit.findMany({ where: { ownerKey } })).map((row) => [
			row.ownerKey,
			{ key: row.planKey, limits: row.limits },
		])
	);
	const resumed = owners.filter((owner) => suspended.has(owner.ownerKey));
	const replanned = owners.filter(
		({ ownerKey, plan }) =>
			!isDeepStrictEqual(plans.get(ownerKey), plan ?? undefined)
	);

	const people = new Set(planned.map(({ member }) => member.userId));
	const orgs = new Set([
		...planned.map(({ member }) => member.organizationId),
		...[...resumed, ...replanned].map(({ id }) => id),
	]);
	await lockUsers(tx, [...people]);
	for (const some of chunks([...orgs].toSorted())) await lockOrg(tx, ...some);

	// Again under the locks: keys, roles and memberships may be others by now.
	const changes = (await changesNow()).filter(
		({ member }) =>
			people.has(member.userId) && orgs.has(member.organizationId)
	);
	for (const id of orgs) {
		const here = changes.filter((c) => c.member.organizationId === id);
		const gone = here.filter(({ role }) => role === undefined);
		for (const some of chunks(gone.map(({ member }) => member)))
			await endMembers(tx, some, null, false);
		for (const { member, role } of here)
			if (role !== undefined)
				await setRole(tx, member, role, null, false);
	}
	// Only spared: the list does not regard bans and subscriptions.
	const spared = new Set(event.private_accounts.map((a) => userIds.get(a)));
	for (const some of chunks([...people])) await accessTaken(tx, some, spared);

	for (const { id } of resumed) await setSuspended(tx, id, false);
	for (const { ownerKey, plan } of replanned)
		await setPlan(tx, ownerKey, plan);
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
