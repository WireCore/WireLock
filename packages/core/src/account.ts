import { aad } from './aad.ts';
import {
	fromBase64Url,
	fromUtf8,
	random,
	randomId,
	toBase64Url,
	utf8,
	type Bytes,
} from './bytes.ts';
import {
	asId,
	asVersion,
	checkRecord,
	hasShape,
	isString,
	isVersion,
} from './check.ts';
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
	// Raised by a recovery, which keeps the account id
	keyId: number;
	publicKey: string;
	password: SecretWrap;
	recovery: SecretWrap;
	// The recovery key until the user has acknowledged it
	pending?: string;
}

const isWrap = (value: unknown) =>
	hasShape(value, {
		// The values are checkKdf's business
		kdf: (kdf) => hasShape(kdf, {}),
		salt: isString,
		data: isString,
	});

// Without the wraps: a damaged one must not block the other way in
const checkAccount = (record: AccountRecord, expected: number) =>
	checkRecord(record, {
		keyId: (keyId) => isVersion(keyId) && keyId === expected,
		publicKey: isString,
	});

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

const userKeyAad = (id: string, keyId: number, kind: Kind) =>
	aad('wirelock/user-key/v1', asId(id), asVersion(keyId), kind);
// Bound to the recovery wrap, so that an older one does not pass for the current
const pendingAad = (id: string, keyId: number, salt: string) =>
	aad('wirelock/recovery-pending/v1', asId(id), asVersion(keyId), salt);

async function wrapUserKey(
	id: string,
	keyId: number,
	kind: Kind,
	userKey: UserKey,
	secret: string
): Promise<SecretWrap> {
	const input = normalize(kind, secret);
	if (!input) throw new CoreError('format');
	const salt = random(16);
	const key = await importAesKey(await argon2(input, salt, DEFAULT_KDF));
	const pkcs8 = await privateKeyBytes(userKey);
	return {
		kdf: { ...DEFAULT_KDF },
		salt: toBase64Url(salt),
		data: await seal(key, pkcs8, userKeyAad(id, keyId, kind)),
	};
}

export async function withPassword(
	id: string,
	record: AccountRecord,
	userKey: UserKey,
	password: string,
	keyId = 1
): Promise<AccountRecord> {
	checkAccount(record, keyId);
	return {
		...record,
		password: await wrapUserKey(id, keyId, 'password', userKey, password),
	};
}

export async function withNewRecoveryKey(
	id: string,
	record: AccountRecord,
	userKey: UserKey,
	keyId = 1
): Promise<{ record: AccountRecord; recoveryKey: string }> {
	checkAccount(record, keyId);
	const recoveryKey = generateRecoveryKey();
	const recovery = await wrapUserKey(
		id,
		keyId,
		'recovery',
		userKey,
		recoveryKey
	);
	return {
		record: {
			...record,
			recovery,
			pending: await sealTo(
				userKey,
				userKey.publicKey,
				utf8(recoveryKey),
				pendingAad(id, keyId, recovery.salt)
			),
		},
		recoveryKey,
	};
}

export async function createKeyPair(): Promise<UserKey> {
	const pair = await crypto.subtle.generateKey('X25519', true, [
		'deriveBits',
	]);
	const publicKey = toBase64Url(
		new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
	);
	return { privateKey: pair.privateKey, publicKey };
}

export async function createAccount(
	password: string,
	keyId = 1,
	id = randomId()
): Promise<{
	id: string;
	record: AccountRecord;
	userKey: UserKey;
	recoveryKey: string;
}> {
	const userKey = await createKeyPair();
	const { publicKey } = userKey;
	const wrapped = await wrapUserKey(id, keyId, 'password', userKey, password);
	const { record, recoveryKey } = await withNewRecoveryKey(
		id,
		// withNewRecoveryKey fills in the recovery wrap
		{ keyId, publicKey, password: wrapped, recovery: wrapped },
		userKey,
		keyId
	);
	return { id, record, userKey, recoveryKey };
}

// null means a wrong secret; a broken record throws
export async function openAccount(
	id: string,
	record: AccountRecord,
	kind: Kind,
	secret: string,
	keyId = 1
): Promise<UserKey | null> {
	checkAccount(record, keyId);
	checkRecord(record, { [kind]: isWrap });
	const wrap = kind === 'password' ? record.password : record.recovery;
	checkKdf(wrap.kdf);
	const salt = fromBase64Url(wrap.salt);
	if (salt.length !== 16) throw new CoreError('format');

	const input = normalize(kind, secret);
	// Argon2 takes no empty input, and no wrap was made from one
	if (!input) return null;
	const key = await importAesKey(await argon2(input, salt, wrap.kdf));
	let pkcs8;
	try {
		pkcs8 = await open(key, wrap.data, userKeyAad(id, keyId, kind));
	} catch (error) {
		if (error instanceof CoreError && error.code === 'decrypt') return null;
		throw error;
	}
	return userKeyFrom(pkcs8, record.publicKey);
}

export async function openPending(
	id: string,
	record: AccountRecord,
	userKey: UserKey,
	keyId = 1
): Promise<string | null> {
	checkAccount(record, keyId);
	if (record.pending === undefined) return null;
	checkRecord(record, { pending: isString, recovery: isWrap });
	return fromUtf8(
		await openWith(
			userKey,
			userKey.publicKey,
			record.pending,
			pendingAad(id, keyId, record.recovery.salt)
		)
	);
}

const oldKeyAad = (id: string, keyId: number) =>
	aad('wirelock/old-user-key/v1', asId(id), asVersion(keyId));

// The user key from before a recovery, from the one of today to itself
export const sealOldKey = async (
	id: string,
	keyId: number,
	old: UserKey,
	userKey: UserKey
): Promise<string> =>
	sealTo(
		userKey,
		userKey.publicKey,
		await privateKeyBytes(old),
		oldKeyAad(id, keyId)
	);

export const openOldKey = async (
	id: string,
	keyId: number,
	publicKey: string,
	sealed: string,
	userKey: UserKey
): Promise<UserKey> =>
	userKeyFrom(
		await openWith(
			userKey,
			userKey.publicKey,
			sealed,
			oldKeyAad(id, keyId)
		),
		publicKey
	);

export async function privateKeyBytes(userKey: UserKey): Promise<Bytes> {
	return new Uint8Array(
		await crypto.subtle.exportKey('pkcs8', userKey.privateKey)
	);
}

export async function exportUserKey(userKey: UserKey): Promise<string> {
	return toBase64Url(await privateKeyBytes(userKey));
}

export async function importUserKey(
	privateKey: string,
	publicKey: string
): Promise<UserKey> {
	return userKeyFrom(fromBase64Url(privateKey), publicKey);
}

export async function userKeyFrom(
	pkcs8: Bytes,
	publicKey: string
): Promise<UserKey> {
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
