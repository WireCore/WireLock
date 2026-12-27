import type { Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import type { MemberWithKeys } from './access.js';

// What every renewal of a key checks, see docs/protocol.md, "Renewing keys".

type Tx = Prisma.TransactionClient;

/// 409 `R-SET` unless `sent` has exactly those of `current`, each once. `parts`: what
/// makes one of them, with the id of the key it is for.
export function requireSet<T>(
	sent: T[],
	current: T[],
	parts: (one: T) => (string | number)[]
): void {
	const nameOf = (one: T) => JSON.stringify(parts(one));
	const names = new Set(sent.map(nameOf));
	const isSame =
		sent.length === current.length &&
		names.size === sent.length &&
		current.every((one) => names.has(nameOf(one)));
	if (!isSame) throw new ApiError(409, 'R-SET');
}

/// 409 `R-ORD` if one of these keys has to be renewed before something is wrapped for it.
export function requireRenewed(
	...keys: ({ stale: boolean } | null | undefined)[]
): void {
	if (keys.some((key) => key?.stale)) throw new ApiError(409, 'R-ORD');
}

/// 400 `V-IP` if a new key is the one it replaces, which others may have.
export function requireNew(
	publicKey: string,
	old: { publicKey: string } | null
): void {
	if (publicKey === old?.publicKey) throw new ApiError(400, 'V-IP');
}

/// The other members with a key, also while the membership rests: who gets a vouch.
export const othersOf = (tx: Tx, { id, organizationId }: MemberWithKeys) =>
	tx.membershipKey.findMany({
		where: { member: { organizationId, id: { not: id } } },
		select: { memberId: true, keyId: true, publicKey: true },
	});

/// A new public key for one of the other members, by their membership key `keyId`.
export interface SentVouch {
	memberId: string;
	keyId: number;
	wrap: string;
}

/// Keeps the vouches for a new key of `subject`, for exactly those of `othersOf`. `from`:
/// the old public key of `subject`, which they have pinned and which has sealed them.
export async function storeVouches(
	tx: Tx,
	member: MemberWithKeys,
	sent: SentVouch[],
	key: { subject: string; keyId: number; from: string }
): Promise<void> {
	const others = await othersOf(tx, member);
	requireSet<Omit<SentVouch, 'wrap'>>(sent, others, (one) => [
		one.memberId,
		one.keyId,
	]);
	await tx.keyVouch.createMany({
		data: sent.map(({ memberId, wrap }) => ({
			...key,
			organizationId: member.organizationId,
			recipientId: memberId,
			wrap,
		})),
	});
}
