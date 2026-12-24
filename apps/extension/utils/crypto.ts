async function deriveKey(
	password: string,
	salt: Uint8Array<ArrayBuffer>
): Promise<CryptoKey> {
	const keyMaterial = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(password),
		'PBKDF2',
		false,
		['deriveKey']
	);
	return crypto.subtle.deriveKey(
		{ name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' },
		keyMaterial,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	);
}

export async function encrypt(
	plaintext: string,
	password: string
): Promise<string> {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const key = await deriveKey(password, salt);

	const ciphertext = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv },
		key,
		new TextEncoder().encode(plaintext)
	);

	const combined = new Uint8Array(16 + 12 + ciphertext.byteLength);
	combined.set(salt, 0);
	combined.set(iv, 16);
	combined.set(new Uint8Array(ciphertext), 28);

	return btoa(String.fromCharCode(...combined));
}

export async function decrypt(
	encryptedBase64: string,
	password: string
): Promise<string> {
	const combined = Uint8Array.from(atob(encryptedBase64), (c) =>
		c.charCodeAt(0)
	);

	const salt = combined.slice(0, 16);
	const iv = combined.slice(16, 28);
	const ciphertext = combined.slice(28);

	const key = await deriveKey(password, salt);

	const decrypted = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv },
		key,
		ciphertext
	);

	return new TextDecoder().decode(decrypted);
}

function toBase64(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes));
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

// Random vault key (256 bit), Base64-encoded for wrapping with encrypt()
export function generateVaultKey(): string {
	return toBase64(crypto.getRandomValues(new Uint8Array(32)));
}

// Extractable so that the vault key can be wrapped again with a new
// password or recovery key
export function importVaultKey(vaultKeyBase64: string): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		'raw',
		fromBase64(vaultKeyBase64),
		{ name: 'AES-GCM' },
		true,
		['encrypt', 'decrypt']
	);
}

export async function exportVaultKey(key: CryptoKey): Promise<string> {
	return toBase64(new Uint8Array(await crypto.subtle.exportKey('raw', key)));
}

export async function encryptWithKey(
	plaintext: string,
	key: CryptoKey
): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));

	const ciphertext = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv },
		key,
		new TextEncoder().encode(plaintext)
	);

	const combined = new Uint8Array(12 + ciphertext.byteLength);
	combined.set(iv, 0);
	combined.set(new Uint8Array(ciphertext), 12);

	return toBase64(combined);
}

export async function decryptWithKey(
	encryptedBase64: string,
	key: CryptoKey
): Promise<string> {
	const combined = fromBase64(encryptedBase64);
	const iv = combined.slice(0, 12);
	const ciphertext = combined.slice(12);

	const decrypted = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv },
		key,
		ciphertext
	);

	return new TextDecoder().decode(decrypted);
}

const BASE32_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// 160 random bits as Crockford Base32, e.g. "ABCD-EFGH-…" (8 blocks of 4)
export function generateRecoveryKey(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(20));
	let bits = 0;
	let value = 0;
	let out = '';
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	return out.match(/.{4}/g)!.join('-');
}

// Tolerant input: ignore case, spaces and hyphens
export function normalizeRecoveryKey(input: string): string {
	return input.toUpperCase().replace(/[^0-9A-Z]/g, '');
}
