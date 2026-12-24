import { aad } from './aad.ts';
import {
	fromBase64Url,
	fromUtf8,
	random,
	randomId,
	toBase64Url,
	utf8,
} from './bytes.ts';
import {
	importAesKey,
	open,
	openWith,
	seal,
	sealTo,
	type UserKey,
} from './envelope.ts';
import { CoreError } from './errors.ts';
import { argon2, checkKdf, DEFAULT_KDF, type KdfParams } from './kdf.ts';

type Kind = 'password' | 'recovery';

export interface SecretWrap {
	kdf: KdfParams;
	salt: string;
	data: string;
}

export interface AccountRecord {
	keyId: 1;
	publicKey: string;
	password: SecretWrap;
	recovery: SecretWrap;
	// The recovery key until the user has acknowledged it
	pending?: string;
}

// Crockford Base32
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// 160 random bits, e.g. "ABCD-EFGH-…" (8 groups of 4)
function generateRecoveryKey(): string {
	const chars = Array.from(random(32), (b) => ALPHABET.charAt(b & 31));
	return chars.join('').match(/.{4}/g)!.join('-');
}

export function normalizeRecoveryKey(input: string): string {
	return input
		.toUpperCase()
		.replace(/[^0-9A-Z]/g, '')
		.replace(/[IL]/g, '1')
		.replaceAll('O', '0');
}

const normalize = (kind: Kind, secret: string) =>
	kind === 'password'
		? secret.normalize('NFC')
		: normalizeRecoveryKey(secret);

const userKeyAad = (id: string, kind: Kind) =>
	aad('wirelock/user-key/v1', id, 1, kind);
const pendingAad = (id: string) => aad('wirelock/recovery-pending/v1', id, 1);

async function wrapUserKey(
	id: string,
	kind: Kind,
	userKey: UserKey,
	secret: string
): Promise<SecretWrap> {
	const salt = random(16);
	const key = await importAesKey(
		await argon2(normalize(kind, secret), salt, DEFAULT_KDF)
	);
	const pkcs8 = fromBase64Url(await exportUserKey(userKey));
	return {
		kdf: { ...DEFAULT_KDF },
		salt: toBase64Url(salt),
		data: await seal(key, pkcs8, userKeyAad(id, kind)),
	};
}

export async function withPassword(
	id: string,
	record: AccountRecord,
	userKey: UserKey,
	password: string
): Promise<AccountRecord> {
	return {
		...record,
		password: await wrapUserKey(id, 'password', userKey, password),
	};
}

export async function withNewRecoveryKey(
	id: string,
	record: AccountRecord,
	userKey: UserKey
): Promise<{ record: AccountRecord; recoveryKey: string }> {
	const recoveryKey = generateRecoveryKey();
	return {
		record: {
			...record,
			recovery: await wrapUserKey(id, 'recovery', userKey, recoveryKey),
			pending: await sealTo(
				userKey.publicKey,
				utf8(recoveryKey),
				pendingAad(id)
			),
		},
		recoveryKey,
	};
}

export async function createAccount(password: string): Promise<{
	id: string;
	record: AccountRecord;
	userKey: UserKey;
	recoveryKey: string;
}> {
	const pair = await crypto.subtle.generateKey('X25519', true, [
		'deriveBits',
	]);
	const publicKey = toBase64Url(
		new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
	);
	const userKey = { privateKey: pair.privateKey, publicKey };
	const id = randomId();
	const wrapped = await wrapUserKey(id, 'password', userKey, password);
	const { record, recoveryKey } = await withNewRecoveryKey(
		id,
		// withNewRecoveryKey fills in the recovery wrap
		{ keyId: 1, publicKey, password: wrapped, recovery: wrapped },
		userKey
	);
	return { id, record, userKey, recoveryKey };
}

// null means a wrong secret; a broken record throws
export async function openAccount(
	id: string,
	record: AccountRecord,
	kind: Kind,
	secret: string
): Promise<UserKey | null> {
	const wrap = kind === 'password' ? record.password : record.recovery;
	if (record.keyId !== 1 || !wrap?.kdf) throw new CoreError('format');
	checkKdf(wrap.kdf);
	const salt = fromBase64Url(wrap.salt);
	if (salt.length !== 16) throw new CoreError('format');

	const input = normalize(kind, secret);
	// Argon2 takes no empty input, and no wrap was made from one
	if (!input) return null;
	const key = await importAesKey(await argon2(input, salt, wrap.kdf));
	let pkcs8;
	try {
		pkcs8 = await open(key, wrap.data, userKeyAad(id, kind));
	} catch (error) {
		if (error instanceof CoreError && error.code === 'decrypt') return null;
		throw error;
	}
	return importUserKey(toBase64Url(pkcs8), record.publicKey);
}

export async function openPending(
	id: string,
	record: AccountRecord,
	userKey: UserKey
): Promise<string | null> {
	if (record.pending === undefined) return null;
	return fromUtf8(await openWith(userKey, record.pending, pendingAad(id)));
}

export async function exportUserKey(userKey: UserKey): Promise<string> {
	const pkcs8 = await crypto.subtle.exportKey('pkcs8', userKey.privateKey);
	return toBase64Url(new Uint8Array(pkcs8));
}

export async function importUserKey(
	privateKey: string,
	publicKey: string
): Promise<UserKey> {
	const pkcs8 = fromBase64Url(privateKey);
	let key: CryptoKey;
	let own: string | undefined;
	try {
		key = await crypto.subtle.importKey('pkcs8', pkcs8, 'X25519', true, [
			'deriveBits',
		]);
		// The JWK of a private key carries its public key
		own = (await crypto.subtle.exportKey('jwk', key)).x;
	} catch {
		throw new CoreError('key');
	}
	// The stored public key is not authenticated: another one would receive
	// every new vault key
	if (own !== publicKey) throw new CoreError('key');
	return { privateKey: key, publicKey };
}
