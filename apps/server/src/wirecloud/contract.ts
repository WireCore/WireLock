import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { Prisma, type Member } from '../generated/prisma/client.js';
import { record } from '../services/AuditService.js';
import { transaction } from '../services/KeyService.js';
import { cancelEnds, managersGone, setRole } from '../services/OrgService.js';
import { enterTeam, leaveTeam } from '../services/TeamService.js';
import { lockOrg } from './access.js';
import { externalId, settings } from './oidc.js';

type Tx = Prisma.TransactionClient;

export const ROLES = ['owner', 'admin', 'member'] as const;
export const role = z.enum(ROLES);

export const name = z.string().transform((text) => text.trim().slice(0, 255));

/// The plan of a company or a person for WireLock. Without one there are no
/// limits, as on a server that somebody runs for themselves.
export const plan = z
	.object({
		key: externalId,
		limits: z
			.record(z.string(), z.json())
			.nullish()
			.transform((limits) => limits ?? {}),
	})
	.nullish();
type Plan = z.infer<typeof plan>;

/// The claim `wc`, version 1: what the person may do here.
const granted = z.object({
	memberships: z.array(
		z.object({
			company: externalId,
			name,
			tool_role: z.string(),
			teams: z.array(z.object({ id: externalId, name })).default([]),
			plan,
		})
	),
	private_access: z.boolean(),
	private_plan: plan,
	/// Only some of the teams are listed.
	teams_truncated: z.boolean().default(false),
});
const wc = z.object({ ver: z.literal(1), error: z.string().optional() });

export interface Contract {
	memberships: {
		company: string;
		name: string;
		role: z.infer<typeof role>;
		teams: { id: string; name: string }[];
		plan?: Plan;
	}[];
	privateAccess: boolean;
	privatePlan?: Plan;
	teamsTruncated: boolean;
}

export const NO_ACCESS: Contract = {
	memberships: [],
	privateAccess: false,
	teamsTruncated: false,
};

/// Reads `wc`: what is granted, or why nothing is. Throws if it is not a valid
/// contract. A company with a role we do not know is left out.
export function parseContract(
	value: unknown,
	log: FastifyBaseLogger
): Contract | { denied: string } {
	const { error } = wc.parse(value);
	if (error !== undefined) return { denied: error };
	const contract = granted.parse(value);
	const memberships = contract.memberships.flatMap(
		({ tool_role, ...membership }) => {
			const known = role.safeParse(tool_role);
			if (known.success) return [{ ...membership, role: known.data }];
			const { company } = membership;
			log.warn({ code: 'WC-UR', company }, 'unknown role of WireCloud');
			return [];
		}
	);
	if (!memberships.length && !contract.private_access)
		return { denied: 'no_grant' };
	return {
		memberships,
		privateAccess: contract.private_access,
		privatePlan: contract.private_plan,
		teamsTruncated: contract.teams_truncated,
	};
}

type Kind = 'user' | 'company' | 'team';

/// The id here of what has `externalId` at WireCloud, if it is known.
export async function localIdOf(
	tx: Tx,
	kind: Kind,
	externalId: string
): Promise<string | undefined> {
	const issuer = settings().WIRECLOUD_ISSUER;
	const ref = await tx.externalRef.findUnique({
		where: { issuer_kind_externalId: { issuer, kind, externalId } },
	});
	return ref?.localId;
}

/// Like `localIdOf`, with a new id for what is not known yet. Fails with P2002
/// if someone else adds it at the same moment.
export async function ensureLocalId(
	tx: Tx,
	kind: Kind,
	externalId: string
): Promise<string> {
	const known = await localIdOf(tx, kind, externalId);
	if (known) return known;
	const localId = randomUUID();
	const issuer = settings().WIRECLOUD_ISSUER;
	await tx.externalRef.create({
		data: { issuer, kind, externalId, localId },
	});
	return localId;
}

/// Runs `work` again if it fails with P2002: of two that add the same person,
/// company or team at the same moment, one does. It then finds what the other
/// has added.
export async function repeated<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
	for (let left = 3; ; left--) {
		try {
			return await transaction(work);
		} catch (error) {
			const taken =
				error instanceof Prisma.PrismaClientKnownRequestError &&
				error.code === 'P2002';
			if (!taken || left === 0) throw error;
		}
	}
}

/// Puts the member into a team, which is new or gets this name. Returns its id here. A
/// team never changes the company: one that is in another stays as it is. Lock the person
/// and the organisation first.
export async function joinTeam(
	tx: Tx,
	member: Member,
	{ id, name }: { id: string; name: string }
): Promise<string> {
	const { organizationId } = member;
	const teamId = await ensureLocalId(tx, 'team', id);
	const team = await tx.team.findUnique({ where: { id: teamId } });
	if (team && team.organizationId !== organizationId) return teamId;
	const data = { teamId };
	if (!team) {
		await tx.team.create({ data: { id: teamId, organizationId, name } });
		await record(tx, organizationId, null, 'team.create', data);
	} else if (team.name !== name) {
		await tx.team.update({ where: { id: teamId }, data: { name } });
		await record(tx, organizationId, null, 'team.rename', data);
	}
	await enterTeam(tx, member, teamId, null);
	return teamId;
}

/// Stores the plan of `ownerKey` (see `Suspension`), or that there is none.
export async function setPlan(
	tx: Tx,
	ownerKey: string,
	plan: Plan
): Promise<void> {
	if (!plan) {
		await tx.planLimit.deleteMany({ where: { ownerKey } });
		return;
	}
	const data = {
		planKey: plan.key,
		limits: plan.limits as Prisma.InputJsonObject,
	};
	await tx.planLimit.upsert({
		where: { ownerKey },
		create: { ownerKey, ...data },
		update: data,
	});
}

/// Makes companies, role, teams, private access and plans of this one person
/// what the contract says, for which WireCloud was asked at `askedAt` and which it issued
/// at `issuedAt`, by its own clock. A membership that it does not name rests with all its
/// keys: only an event ends it. Fails if a company or team in it was deleted since. Lock
/// the person first.
export async function applyContract(
	tx: Tx,
	userId: string,
	contract: Contract,
	askedAt: Date,
	issuedAt = askedAt
): Promise<void> {
	// In the order of the ids, so that two sign-ins do not wait for each other.
	const sorted = contract.memberships.toSorted((a, b) =>
		a.company < b.company ? -1 : 1
	);
	const named = new Map<string, Contract['memberships'][number]>();
	for (const membership of sorted)
		named.set(
			await ensureLocalId(tx, 'company', membership.company),
			membership
		);
	const own = await tx.member.findMany({ where: { userId } });
	const organizationIds = [...named.keys()];
	await lockOrg(
		tx,
		...organizationIds,
		...own.map((member) => member.organizationId)
	);
	const { teamsTruncated } = contract;
	for (const [organizationId, membership] of named)
		await applyMembership(tx, userId, organizationId, {
			...membership,
			teamsTruncated,
			askedAt,
			issuedAt,
		});
	const where = {
		...{ userId, restingAt: null },
		organizationId: { notIn: organizationIds },
	};
	for (const member of await tx.member.findMany({ where }))
		await managersGone(tx, [member], null);
	await tx.member.updateMany({ where, data: { restingAt: new Date() } });

	await setPlan(tx, `u:${userId}`, contract.privatePlan);
	const { privateAccess } = contract;
	if (privateAccess) {
		const ownerKey = `u:${userId}`;
		await tx.suspension.deleteMany({ where: { ownerKey } });
	}
	await tx.user.update({ where: { id: userId }, data: { privateAccess } });
}

async function applyMembership(
	tx: Tx,
	userId: string,
	organizationId: string,
	{
		name,
		role,
		plan,
		teams,
		teamsTruncated,
		askedAt,
		issuedAt,
	}: Contract['memberships'][number] & {
		teamsTruncated: boolean;
		askedAt: Date;
		issuedAt: Date;
	}
): Promise<void> {
	const { deletedAt } = await tx.organization.upsert({
		where: { id: organizationId },
		create: { id: organizationId, name },
		update: { name },
	});
	if (deletedAt && deletedAt >= askedAt)
		throw new Error('company deleted meanwhile');
	const where = { organizationId_userId: { organizationId, userId } };
	let member = await tx.member.findUnique({ where });
	if (!member) {
		const confirmedAt = issuedAt;
		const data = { organizationId, userId, role, confirmedAt };
		member = await tx.member.create({ data });
		const joined = { memberId: member.id, userId, role };
		await record(tx, organizationId, null, 'member.join', joined);
	} else {
		const data = { restingAt: null, confirmedAt: issuedAt };
		await tx.member.update({ where, data });
		await cancelEnds(tx, organizationId, [userId]);
		if (member.role !== role) await setRole(tx, member, role, null, false);
	}
	await setPlan(tx, `o:${organizationId}`, plan);

	const teamIds: string[] = [];
	for (const team of teams) teamIds.push(await joinTeam(tx, member, team));
	const deleted = await tx.externalRef.findFirst({
		where: {
			kind: 'team',
			localId: { in: teamIds },
			deletedAt: { gte: askedAt },
		},
	});
	if (deleted) throw new Error('team deleted meanwhile');
	if (teamsTruncated) return;
	const others = await tx.teamMember.findMany({
		where: { userId, teamId: { notIn: teamIds }, team: { organizationId } },
	});
	for (const { teamId } of others)
		await leaveTeam(tx, member, teamId, null, false);
}
