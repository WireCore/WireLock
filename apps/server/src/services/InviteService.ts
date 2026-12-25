import { randomBytes } from 'node:crypto';
import prisma from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';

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

const group = (code: string) => code.replace(/(.{4})(?=.)/g, '$1-');

/// What can still be used, for everyone or for one address.
const open = () => ({ usedAt: null, expiresAt: { gt: new Date() } });

/// Also what was used or has expired, so that the admin sees what became of it.
export function list() {
	return prisma.instanceInvite.findMany({
		where: { expiresAt: { gt: new Date(Date.now() - SHOWN_MS) } },
		select: PUBLIC,
		orderBy: { expiresAt: 'asc' },
	});
}

export function create(email?: string) {
	const code = [...randomBytes(12)].map((byte) => ALPHABET[byte & 31]);
	return prisma.instanceInvite.create({
		data: {
			code: group(code.join('')),
			email,
			expiresAt: new Date(Date.now() + TTL_MS),
		},
		select: PUBLIC,
	});
}

/// False if there is no such code to withdraw.
export async function remove(id: string): Promise<boolean> {
	const where = { id, usedAt: null };
	return (await prisma.instanceInvite.deleteMany({ where })).count === 1;
}

/// The invitation that `typed` names, if `email` may use it. Reads what people
/// mistype: lower case, other separators, O for 0, I and L for 1.
export function find(
	tx: Prisma.TransactionClient,
	typed: string,
	email: string
) {
	const code = typed
		.toUpperCase()
		.replace(/[^0-9A-Z]/g, '')
		.replace(/O/g, '0')
		.replace(/[IL]/g, '1');
	return tx.instanceInvite.findFirst({
		where: {
			...open(),
			code: group(code),
			OR: [{ email: null }, { email }],
		},
		select: { id: true },
	});
}

export async function use(
	tx: Prisma.TransactionClient,
	id: string
): Promise<void> {
	const data = { usedAt: new Date() };
	await tx.instanceInvite.update({ where: { id }, data });
}
