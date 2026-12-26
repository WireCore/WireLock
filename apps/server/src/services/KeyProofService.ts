import {
	createHash,
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	hkdfSync,
	randomBytes,
	timingSafeEqual,
	type KeyObject,
} from 'node:crypto';
import type { Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { withKeys } from './KeyService.js';

const CHALLENGE_MS = 2 * 60_000;
/// How long a proof counts for the keys of organisations.
const ORG_PROOF_MS = 10 * 60_000;

const sha256 = (data: Uint8Array) =>
	new Uint8Array(createHash('sha256').update(data).digest());
const failed = () => new ApiError(403, 'K-PF');

/// The answer the holder of the user's private key gives, from the server's
/// side; `proofTag` of the core is the other one. Throws for a public key of
/// low order: Node refuses a shared secret of zeros.
export function proofTag(
	serverPrivate: KeyObject,
	userPublic: Buffer,
	serverPublic: Buffer,
	nonce: Buffer
): Buffer {
	const x = userPublic.toString('base64url');
	const publicKey = createPublicKey({
		key: { kty: 'OKP', crv: 'X25519', x },
		format: 'jwk',
	});
	const shared = diffieHellman({ privateKey: serverPrivate, publicKey });
	const info = Buffer.concat([
		Buffer.from('wirelock/proof/v1'),
		serverPublic,
		userPublic,
	]);
	return Buffer.from(hkdfSync('sha256', shared, nonce, info, 32));
}

/// A challenge that only a holder of the user's private key can answer. The
/// server keeps neither its own private key nor the answer, only its hash.
export function createChallenge(userId: string, sessionId: string) {
	return withKeys(userId, async (tx, keys) => {
		const { privateKey, publicKey } = generateKeyPairSync('x25519');
		const serverPublicKey = publicKey.export({ format: 'jwk' }).x!;
		const nonce = randomBytes(32);
		let tag: Buffer;
		try {
			tag = proofTag(
				privateKey,
				Buffer.from(keys.publicKey, 'base64url'),
				Buffer.from(serverPublicKey, 'base64url'),
				nonce
			);
		} catch {
			throw failed();
		}
		const now = Date.now();
		await tx.keyChallenge.deleteMany({
			where: { sessionId, expiresAt: { lte: new Date(now) } },
		});
		const { id } = await tx.keyChallenge.create({
			data: {
				sessionId,
				tagHash: sha256(tag),
				expiresAt: new Date(now + CHALLENGE_MS),
			},
		});
		return { id, serverPublicKey, nonce: nonce.toString('base64url') };
	});
}

/// Uses the challenge up, whatever the answer, but only for its own session.
export async function verify(
	userId: string,
	sessionId: string,
	id: string,
	tag: string
): Promise<void> {
	const passed = await withKeys(userId, async (tx) => {
		const where = { id, sessionId };
		const challenge = await tx.keyChallenge.findUnique({ where });
		if (!challenge) return false;
		await tx.keyChallenge.delete({ where });
		const hash = sha256(Buffer.from(tag, 'base64url'));
		if (
			challenge.expiresAt.getTime() <= Date.now() ||
			!timingSafeEqual(hash, challenge.tagHash)
		) {
			return false;
		}
		const verifiedAt = new Date();
		await tx.sessionKeyProof.upsert({
			where: { sessionId },
			create: { sessionId, verifiedAt },
			update: { verifiedAt },
		});
		return true;
	});
	// Only now: thrown above, it would bring the challenge back.
	if (!passed) throw failed();
}

/// Runs `work` while the user's keys are locked (`withKeys`), if the session has
/// passed a proof within 10 minutes, else 403 `K-PR`. The proof is not used up;
/// `PUT keys/me` does that, and a reset ends it.
export const withProof = <T>(
	userId: string,
	sessionId: string,
	work: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<T> =>
	withKeys(userId, async (tx) => {
		const verifiedAt = { gt: new Date(Date.now() - ORG_PROOF_MS) };
		const where = { sessionId, verifiedAt };
		if (!(await tx.sessionKeyProof.count({ where })))
			throw new ApiError(403, 'K-PR');
		return work(tx);
	});
