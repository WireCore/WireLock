import { aad } from './aad.ts';
import {
	fromBase64Url,
	random,
	toBase64Url,
	utf8,
	type Bytes,
} from './bytes.ts';
import { asId } from './check.ts';
import { hkdf, openWith, sealTo } from './envelope.ts';
import { CoreError } from './errors.ts';
import type { KeyPair } from './org.ts';

// How an organisation and its provisioner get to know each other: docs/format.md,
// "The access of a provisioner"

export interface Access {
	orgId: string;
	memberId: string;
	// Of the server, for the setup only
	token: string;
	// Only of the person who carries the access over: the server never gets it
	secret: string;
	// Of the public key of the organisation: `hashOrgKey`
	orgKeyHash: string;
}

const VERSION = 'wlp1';

function bytes32(text: string): Bytes {
	const bytes = fromBase64Url(text);
	if (bytes.length !== 32) throw new CoreError('format');
	return bytes;
}

const sha256 = async (data: Bytes) =>
	new Uint8Array(await crypto.subtle.digest('SHA-256', data));

export const hashOrgKey = async (
	orgId: string,
	publicKey: string
): Promise<string> =>
	toBase64Url(
		await sha256(
			aad(
				'wirelock/provisioner-org-key/v1',
				asId(orgId),
				bytes32(publicKey)
			)
		)
	);

// Against a text which was not copied as a whole; it proves nothing
const checkOf = async (text: string) =>
	toBase64Url((await sha256(utf8(text))).slice(0, 6));

const isGood = ({ orgId, memberId, ...rest }: Access) =>
	[orgId, memberId].every((id) => /^[\w-]{1,64}$/.test(id)) &&
	Object.values(rest).every((value) => bytes32(value));

export async function createAccess(
	{ orgId, memberId, token }: Pick<Access, 'orgId' | 'memberId' | 'token'>,
	orgPublicKey: string
): Promise<{ text: string; secret: string }> {
	const secret = toBase64Url(random(32));
	const orgKeyHash = await hashOrgKey(orgId, orgPublicKey);
	if (!isGood({ orgId, memberId, token, secret, orgKeyHash }))
		throw new CoreError('format');
	const text = [VERSION, orgId, memberId, token, secret, orgKeyHash].join(
		'.'
	);
	return { text: `${text}.${await checkOf(text)}`, secret };
}

export async function readAccess(text: string): Promise<Access> {
	const parts = text.trim().split('.');
	const [version, orgId = '', memberId = '', ...rest] = parts;
	const [token = '', secret = '', orgKeyHash = '', check] = rest;
	const access = { orgId, memberId, token, secret, orgKeyHash };
	if (
		version !== VERSION ||
		parts.length !== 7 ||
		!isGood(access) ||
		check !== (await checkOf(parts.slice(0, -1).join('.')))
	)
		throw new CoreError('format');
	return access;
}

// That whoever has this public key has also got the secret: so no server can put a key
// of its own in its place
export const provisionerTag = async (
	secret: string,
	orgId: string,
	memberId: string,
	publicKey: string
): Promise<string> =>
	toBase64Url(
		await hkdf(
			bytes32(secret),
			new Uint8Array(),
			aad(
				'wirelock/provisioner/v1',
				asId(orgId),
				asId(memberId),
				bytes32(publicKey)
			)
		)
	);

const secretAad = (orgId: string, memberId: string) =>
	aad('wirelock/provisioner-secret/v1', asId(orgId), asId(memberId));

// The secret, from the user key to itself, until the provisioner has used it
export const sealAccess = (
	orgId: string,
	memberId: string,
	secret: string,
	key: KeyPair
): Promise<string> =>
	sealTo(key, key.publicKey, bytes32(secret), secretAad(orgId, memberId));

export const openAccess = async (
	orgId: string,
	memberId: string,
	sealed: string,
	key: KeyPair
): Promise<string> =>
	toBase64Url(
		await openWith(key, key.publicKey, sealed, secretAad(orgId, memberId))
	);
