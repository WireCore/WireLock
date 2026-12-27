import { randomBytes } from 'node:crypto';
import prisma from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

const TTL_MS = 14 * 86_400_000;
/// How long the list still shows a code which has expired.
const SHOWN_MS = 30 * 86_400_000;
/// Crockford's Base32: no I, L, O and U.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const PUBLIC = {
	id: true,
	code: true,
	email: true,
	expiresAt: true,
	usedAt: true,
} as const;
const OF_ORG = { ...PUBLIC, role: true, teamId: true } as const;

const group = (code: string) => code.replace(/(.{4})(?=.)/g, '$1-');

/// What can still be used, for everyone or for one address.
const open = () => ({ usedAt: null, expiresAt: { gt: new Date() } });

/// Also what was used or has expired, so that one sees what became of it.
const shown = () => ({
	expiresAt: { gt: new Date(Date.now() - SHOWN_MS) },
});

const fresh = () => ({
	code: group(
		[...randomBytes(12)].map((byte) => ALPHABET[byte & 31]).join('')
	),
	expiresAt: new Date(Date.now() + TTL_MS),
});

/// Those of the server, without the ones of organisations.
export function list() {
	return prisma.instanceInvite.findMany({
		where: { ...shown(), organizationId: null },
		select: PUBLIC,
		orderBy: { expiresAt: 'asc' },
	});
}

export async function listOf(organizationId: string) {
	const found = await prisma.instanceInvite.findMany({
		where: { ...shown(), organizationId },
		select: OF_ORG,
		orderBy: { expiresAt: 'asc' },
	});
	return found.map(ofOrg);
}

/// `teamId` only if there is one
const ofOrg = <T extends { teamId: string | null }>({
	teamId,
	...invite
}: T) => ({ ...invite, ...(teamId && { teamId }) });

export function create(email?: string) {
	return prisma.instanceInvite.create({
		data: { ...fresh(), email },
		select: PUBLIC,
	});
}

export async function createOf(
	tx: Tx,
	data: {
		organizationId: string;
		email: string;
		role: string;
		teamId?: string;
	}
) {
	return ofOrg(
		await tx.instanceInvite.create({
			data: { ...fresh(), ...data },
			select: OF_ORG,
		})
	);
}

/// The team that an invitation leads to, null without one or after its deletion.
export async function teamOf(tx: Tx, id: string): Promise<string | null> {
	const where = { id };
	return (await tx.instanceInvite.findUniqueOrThrow({ where })).teamId;
}

/// Of this organisation, null for those of the server. False if it has no such
/// code to withdraw.
export async function remove(
	tx: Tx,
	organizationId: string | null,
	id: string
): Promise<boolean> {
	const where = { id, organizationId, usedAt: null };
	return (await tx.instanceInvite.deleteMany({ where })).count === 1;
}

/// The code that `typed` means. Reads what people mistype: lower case, other
/// separators, O for 0, I and L for 1.
const codeOf = (typed: string) =>
	group(
		typed
			.toUpperCase()
			.replace(/[^0-9A-Z]/g, '')
			.replace(/O/g, '0')
			.replace(/[IL]/g, '1')
	);

/// The invitation that `typed` names, if `email` may register with it.
export function find(tx: Tx, typed: string, email: string) {
	return tx.instanceInvite.findFirst({
		where: {
			...open(),
			code: codeOf(typed),
			OR: [{ email: null }, { email }],
		},
		select: { id: true, organizationId: true },
	});
}

/// The invitation to an organisation that `typed` names, with `email` only if it
/// is for that address.
export async function findOf(tx: Tx, typed: string, email?: string) {
	const invite = await tx.instanceInvite.findFirst({
		where: {
			...open(),
			code: codeOf(typed),
			organizationId: { not: null },
			email,
		},
		select: {
			...{ id: true, role: true, team: { select: { name: true } } },
			organization: { include: { orgKey: true } },
		},
	});
	if (!invite?.organization || !invite.role) return null;
	const { id, role, team, organization } = invite;
	return { id, role, team, organization };
}

export async function use(tx: Tx, id: string): Promise<void> {
	const data = { usedAt: new Date() };
	await tx.instanceInvite.update({ where: { id }, data });
}

/// Uses up an invitation to an organisation. False if it was used or withdrawn
/// meanwhile.
export async function useOf(tx: Tx, id: string): Promise<boolean> {
	const { count } = await tx.instanceInvite.updateMany({
		where: { ...open(), id },
		data: { usedAt: new Date() },
	});
	return count === 1;
}

export const countOpen = (tx: Tx, organizationId: string) =>
	tx.instanceInvite.count({ where: { ...open(), organizationId } });

/// Withdraws the open invitations of an organisation, all or those of one address.
/// Returns their ids. Lock the organisation first.
export async function removeOpen(
	tx: Tx,
	organizationId: string,
	email?: string
): Promise<string[]> {
	const found = await tx.instanceInvite.findMany({
		where: { ...open(), organizationId, email },
		select: { id: true },
	});
	const ids = found.map(({ id }) => id);
	await tx.instanceInvite.deleteMany({ where: { id: { in: ids } } });
	return ids;
}
