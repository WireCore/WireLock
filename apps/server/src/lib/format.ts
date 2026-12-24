import { randomBytes } from 'node:crypto';
import { z } from 'zod';

// The forms of docs/format.md, as far as they show without a key. The server
// cannot import `@wirelock/core`, which is TypeScript source outside its build;
// `test/keys.test.ts` compares the KDF bounds with those of the core.

export const id = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

/// A new `Vault.epoch`.
export const newEpoch = () => randomBytes(16).toString('base64url');

/// Exactly `length` bytes as base64url, in the only spelling of them.
export const bytes = (length: number) =>
	z.string().refine((text) => {
		const value = Buffer.from(text, 'base64url');
		return value.length === length && value.toString('base64url') === text;
	});

// Keys and names are short: at most a few hundred characters.
const MAX_ENVELOPE = 4096;
const symmetric = z
	.string()
	.max(MAX_ENVELOPE)
	.regex(/^wl1\.a256gcm\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/);
const toUserKey = z
	.string()
	.max(MAX_ENVELOPE)
	.regex(
		/^wl1\.x25519a-hkdf-a256gcm\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/
	);

/// The user key under the master password or the recovery key.
export const wrap = z.strictObject({
	kdf: z.strictObject({
		m: z.int().min(19456).max(262144),
		t: z.int().min(2).max(10),
		p: z.int().min(1).max(8),
	}),
	salt: bytes(16),
	data: symmetric,
});

export const accountRecord = z.strictObject({
	keyId: z.literal(1),
	publicKey: bytes(32),
	password: wrap,
	recovery: wrap,
	pending: toUserKey.optional(),
});
export type AccountRecord = z.infer<typeof accountRecord>;

export const vault = z.strictObject({ id, key: toUserKey, name: symmetric });
