import {
	concat,
	fromBase64Url,
	random,
	toBase64Url,
	utf8,
	type Bytes,
} from './bytes.ts';
import { CoreError } from './errors.ts';

const SYMMETRIC = 'a256gcm';
const TO_PUBLIC_KEY = 'x25519a-hkdf-a256gcm';
const WRAP_INFO = 'wirelock/wrap/v1';

export interface UserKey {
	privateKey: CryptoKey;
	publicKey: string;
}

export async function importAesKey(raw: Bytes): Promise<CryptoKey> {
	// WebCrypto would take 16 bytes for AES-128 too
	if (raw.length !== 32) throw new CoreError('format');
	return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
		'encrypt',
		'decrypt',
	]);
}

// `lengths` of the parts after the algorithm; the last one is a minimum
function parse(
	envelope: string,
	algorithm: string,
	lengths: number[]
): Bytes[] {
	const [version, name, ...parts] =
		typeof envelope === 'string' ? envelope.split('.') : [];
	if (
		version !== 'wl1' ||
		name !== algorithm ||
		parts.length !== lengths.length
	) {
		throw new CoreError('format');
	}
	return parts.map((part, i) => {
		const bytes = fromBase64Url(part);
		const length = lengths.at(i)!;
		const last = i === lengths.length - 1;
		if (last ? bytes.length < length : bytes.length !== length) {
			throw new CoreError('format');
		}
		return bytes;
	});
}

// What shows without a key. `length` of the ciphertext, with its tag
export function isEnvelope(
	value: string,
	algorithm: typeof SYMMETRIC | typeof TO_PUBLIC_KEY,
	length?: number
): boolean {
	const lengths = algorithm === SYMMETRIC ? [12, 16] : [32, 12, 16];
	try {
		const ciphertext = parse(value, algorithm, lengths).at(-1)!;
		return length === undefined || ciphertext.length === length;
	} catch {
		return false;
	}
}

export async function seal(
	key: CryptoKey,
	plaintext: Bytes,
	aad: Bytes
): Promise<string> {
	const iv = random(12);
	const ciphertext = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: aad },
		key,
		plaintext
	);
	return `wl1.${SYMMETRIC}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ciphertext))}`;
}

async function decrypt(
	key: CryptoKey,
	iv: Bytes,
	ciphertext: Bytes,
	aad: Bytes
): Promise<Bytes> {
	try {
		return new Uint8Array(
			await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv, additionalData: aad },
				key,
				ciphertext
			)
		);
	} catch {
		throw new CoreError('decrypt');
	}
}

export async function open(
	key: CryptoKey,
	envelope: string,
	aad: Bytes
): Promise<Bytes> {
	const [iv, ciphertext] = parse(envelope, SYMMETRIC, [12, 16]);
	return decrypt(key, iv!, ciphertext!, aad);
}

export async function x25519(
	privateKey: CryptoKey,
	publicKey: Bytes
): Promise<Bytes> {
	let shared: Bytes;
	try {
		const peer = await crypto.subtle.importKey(
			'raw',
			publicKey,
			'X25519',
			false,
			[]
		);
		shared = new Uint8Array(
			await crypto.subtle.deriveBits(
				{ name: 'X25519', public: peer },
				privateKey,
				256
			)
		);
	} catch {
		throw new CoreError('key');
	}
	// WebCrypto rejects this itself; the format requires it
	if (shared.every((b) => b === 0)) throw new CoreError('key');
	return shared;
}

// The points of low order: an exchange with one is always zero, so nothing can be sealed
// to it. 0, 1, p - 1, two of order 8, and p and p + 1 as other spellings of 0 and 1.
const LOW_ORDER = new Set([
	'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
	'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
	'7P_______________________________________38',
	'4Ot6fDtBuK4WVuP68Z_EatoJjeucMrH9hmIFFl9JuAA',
	'X5yVvKNQjCSx0LFVnIPvWwREXMRYHI6G2CJO3dCfEVc',
	'7f_______________________________________38',
	'7v_______________________________________38',
]);

export function isUsable(publicKey: string): boolean {
	const raw = fromBase64Url(publicKey);
	if (raw.length !== 32) throw new CoreError('format');
	// X25519 ignores the highest bit
	raw[31]! &= 127;
	return !LOW_ORDER.has(toBase64Url(raw));
}

// 32 bytes of HKDF-SHA256
export async function hkdf(
	ikm: Bytes,
	salt: Bytes,
	info: Bytes
): Promise<Bytes> {
	const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, [
		'deriveBits',
	]);
	const bits = await crypto.subtle.deriveBits(
		{ name: 'HKDF', hash: 'SHA-256', salt, info },
		key,
		256
	);
	return new Uint8Array(bits);
}

// The AES key of an envelope to a public key, from either side
async function wrapKey(
	shared: Bytes[],
	epk: Bytes,
	sender: Bytes,
	recipient: Bytes
): Promise<CryptoKey> {
	const info = concat(utf8(WRAP_INFO), epk, sender, recipient);
	return importAesKey(await hkdf(concat(...shared), new Uint8Array(), info));
}

// Apart from the recipient, only the sender can make such an envelope
export async function sealTo(
	sender: UserKey,
	recipientPublicKey: string,
	plaintext: Bytes,
	aad: Bytes
): Promise<string> {
	const recipient = fromBase64Url(recipientPublicKey);
	const eph = await crypto.subtle.generateKey('X25519', false, [
		'deriveBits',
	]);
	const epk = new Uint8Array(
		await crypto.subtle.exportKey('raw', eph.publicKey)
	);
	const key = await wrapKey(
		[
			await x25519(eph.privateKey, recipient),
			await x25519(sender.privateKey, recipient),
		],
		epk,
		fromBase64Url(sender.publicKey),
		recipient
	);
	const [, , iv, ciphertext] = (await seal(key, plaintext, aad)).split('.');
	return `wl1.${TO_PUBLIC_KEY}.${toBase64Url(epk)}.${iv}.${ciphertext}`;
}

// The expected sender comes from the caller, never from the record
export async function openWith(
	userKey: UserKey,
	senderPublicKey: string,
	envelope: string,
	aad: Bytes
): Promise<Bytes> {
	const [epk, iv, ciphertext] = parse(envelope, TO_PUBLIC_KEY, [32, 12, 16]);
	const sender = fromBase64Url(senderPublicKey);
	const key = await wrapKey(
		[
			await x25519(userKey.privateKey, epk!),
			await x25519(userKey.privateKey, sender),
		],
		epk!,
		sender,
		fromBase64Url(userKey.publicKey)
	);
	return decrypt(key, iv!, ciphertext!, aad);
}
