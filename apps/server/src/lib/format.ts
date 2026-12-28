import {
	createPublicKey,
	diffieHellman,
	generateKeyPairSync,
	randomBytes,
} from 'node:crypto';
import { z } from 'zod';

// The forms of docs/format.md, as far as they show without a key. The server
// cannot import `@wirelock/core`, which is TypeScript source outside its build;
// `test/keys.test.ts` compares the KDF bounds with those of the core.

export const id = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

/// Of a team made here, or by WireCloud.
export const teamId = z.union([id, z.uuid()]);

/// A new `Vault.epoch`.
export const newEpoch = () => randomBytes(16).toString('base64url');

/// How many bytes `text` is as base64url, -1 for any but their only spelling.
function byteLength(text: string): number {
	const value = Buffer.from(text, 'base64url');
	return value.toString('base64url') === text ? value.length : -1;
}

/// Exactly `length` bytes as base64url.
export const bytes = (length: number) =>
	z.string().refine((text) => byteLength(text) === length);

// Keys and names are short: at most a few hundred characters.
const MAX_ENVELOPE = 4096;

const NONCE = 12;
const TAG = 16;

/// `wl1.<algorithm>.<parts>`, read like `parse` in the core's `envelope.ts`:
/// `lengths` in bytes, and the ciphertext at the end has at least its tag.
const envelope = (algorithm: string, lengths: number[], max = MAX_ENVELOPE) =>
	z
		.string()
		.max(max)
		.refine((text) => {
			const [version, name, ...parts] = text.split('.');
			const ciphertext = parts.pop() ?? '';
			return (
				version === 'wl1' &&
				name === algorithm &&
				parts.map(byteLength).join() === lengths.join() &&
				byteLength(ciphertext) >= TAG
			);
		});
const symmetric = envelope('a256gcm', [NONCE]);
const toUserKey = envelope('x25519a-hkdf-a256gcm', [32, NONCE]);

/// Holds exactly an X25519 private key as pkcs8, encrypted.
const holdsPrivateKey = (text: string) =>
	byteLength(text.split('.').at(-1)!) === 48 + TAG;

const { privateKey } = generateKeyPairSync('x25519');
/// An exchange with a point of low order, in any spelling, is always zero, which OpenSSL
/// refuses: nobody could seal anything to such a key.
function isUsable(publicKey: string): boolean {
	const key = { kty: 'OKP', crv: 'X25519', x: publicKey };
	try {
		diffieHellman({
			privateKey,
			publicKey: createPublicKey({ key, format: 'jwk' }),
		});
		return true;
	} catch {
		return false;
	}
}
/// Every public key which is stored comes through here.
export const publicKey = bytes(32).refine(isUsable);
/// Of who has sealed something: the services compare it with the stored key.
export const sender = bytes(32);
/// The key of a vault of an organisation: 32 bytes, sealed to a public key.
export const vaultKey = toUserKey.refine(
	(text) => byteLength(text.split('.').at(-1)!) === 32 + TAG
);
/// Of a grant, under the vault key: a public key for a member, nothing for a team.
const holds = (length: number) =>
	symmetric.refine(
		(text) => byteLength(text.split('.').at(-1)!) === length + TAG
	);
export const memberProof = holds(32);
export const teamProof = holds(0);
/// 64 hashes by version, as JSON
export const lineage = envelope('a256gcm', [NONCE], 5120);
export const sealedName = symmetric;
export const itemKey = symmetric;
/// The private key of a membership or an organisation, sealed to a public key.
export const wrappedKey = toUserKey.refine(holdsPrivateKey);
/// A new public key, sealed to a membership key: 32 bytes like the key of a vault.
export const vouch = vaultKey;
/// The public keys a member has seen, sealed to the own membership key.
export const pins = envelope('x25519a-hkdf-a256gcm', [32, NONCE], 256 * 1024);

/// The user key under the master password or the recovery key.
export const wrap = z.strictObject({
	kdf: z.strictObject({
		m: z.int().min(19456).max(262144),
		t: z.int().min(2).max(10),
		p: z.int().min(1).max(8),
	}),
	salt: bytes(16),
	data: symmetric.refine(holdsPrivateKey),
});

/// Of a user key. Raised by a recovery only, and stored, so that it has to fit.
export const userKeyId = z.int32().positive();

export const accountRecord = z.strictObject({
	keyId: userKeyId,
	publicKey,
	password: wrap,
	recovery: wrap,
	pending: toUserKey.optional(),
});
export type AccountRecord = z.infer<typeof accountRecord>;

export const vault = z.strictObject({ id, key: toUserKey, name: symmetric });

const revision = z.int().nonnegative();

/// One change of `POST /api/v1/changes`; revision 0 is something new. `key` of a
/// vault only for a private one, with the `keyId` of the user key it is sealed to; missing:
/// 1.
export const change = z.discriminatedUnion('kind', [
	vault.partial({ key: true }).extend({
		kind: z.literal('vault'),
		revision,
		keyId: userKeyId.optional(),
	}),
	z.strictObject({
		kind: z.literal('item'),
		id,
		revision,
		v: id,
		k: itemKey,
		d: envelope('a256gcm', [NONCE], 1024 * 1024),
		t: z.number().nullable(),
		// Of the vault key, only for a vault of an organisation
		kv: z.int().positive().optional(),
	}),
	z.strictObject({ kind: z.literal('deleteItem'), id, revision }),
	z.strictObject({
		kind: z.literal('deleteVault'),
		id,
		revision,
		seq: z.int().nonnegative(),
	}),
]);
export type Change = z.infer<typeof change>;
