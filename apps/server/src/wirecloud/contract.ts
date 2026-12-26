import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { Prisma } from '../generated/prisma/client.js';
import { transaction } from '../services/KeyService.js';
import { removeAccess } from './access.js';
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

/// Adds the person to a team, which is new or gets this name. Returns its id
/// here.
export async function joinTeam(
	tx: Tx,
	userId: string,
	organizationId: string,
	{ id, name }: { id: string; name: string }
): Promise<string> {
	const teamId = await ensureLocalId(tx, 'team', id);
	await tx.team.upsert({
		where: { id: teamId },
		create: { id: teamId, organizationId, name },
		update: { organizationId, name },
	});
	await tx.teamMember.upsert({
		where: { teamId_userId: { teamId, userId } },
		create: { teamId, userId },
		update: {},
	});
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
/// what the contract says, for which WireCloud was asked at `askedAt`. Fails if a
/// company or team in it was deleted since. Lock the person first.
export async function applyContract(
	tx: Tx,
	userId: string,
	contract: Contract,
	askedAt: Date
): Promise<void> {
	const organizationIds: string[] = [];
	// In the order of the ids, so that two sign-ins do not wait for each other.
	const memberships = contract.memberships.toSorted((a, b) =>
		a.company < b.company ? -1 : 1
	);
	for (const membership of memberships) {
		const { company, name, role } = membership;
		const organizationId = await ensureLocalId(tx, 'company', company);
		organizationIds.push(organizationId);
		// Waits for an event that deletes it right now.
		const { deletedAt } = await tx.organization.upsert({
			where: { id: organizationId },
			create: { id: organizationId, name },
			update: { name },
		});
		if (deletedAt && deletedAt >= askedAt)
			throw new Error('company deleted meanwhile');
		await tx.member.upsert({
			where: { organizationId_userId: { organizationId, userId } },
			create: { organizationId, userId, role },
			update: { role },
		});
		await setPlan(tx, `o:${organizationId}`, membership.plan);
		const teamIds: string[] = [];
		const teams = membership.teams.toSorted((a, b) =>
			a.id < b.id ? -1 : 1
		);
		for (const team of teams) {
			teamIds.push(await joinTeam(tx, userId, organizationId, team));
		}
		// After joining, which waits for an event like the company above.
		const deleted = await tx.externalRef.findFirst({
			where: {
				kind: 'team',
				localId: { in: teamIds },
				deletedAt: { gte: askedAt },
			},
		});
		if (deleted) throw new Error('team deleted meanwhile');
		if (!contract.teamsTruncated) {
			await tx.teamMember.deleteMany({
				where: {
					userId,
					teamId: { notIn: teamIds },
					team: { organizationId },
				},
			});
		}
	}

	// WireCloud leaves a suspended company out; its members stay.
	const others = await tx.member.findMany({
		where: { userId, organizationId: { notIn: organizationIds } },
	});
	const ids = others.map(({ organizationId }) => organizationId);
	const suspended = await tx.suspension.findMany({
		where: { ownerKey: { in: ids.map((id) => `o:${id}`) } },
	});
	const kept = new Set(suspended.map(({ ownerKey }) => ownerKey.slice(2)));
	await removeAccess(
		tx,
		[userId],
		ids.filter((id) => !kept.has(id))
	);

	await setPlan(tx, `u:${userId}`, contract.privatePlan);
	const { privateAccess } = contract;
	if (privateAccess) {
		const ownerKey = `u:${userId}`;
		await tx.suspension.deleteMany({ where: { ownerKey } });
	}
	await tx.user.update({ where: { id: userId }, data: { privateAccess } });
}
