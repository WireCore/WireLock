import { aad } from './aad.ts';
import { createKeyPair, privateKeyBytes, userKeyFrom } from './account.ts';
import {
	concat,
	fromBase64Url,
	fromUtf8,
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
import { open, openWith, seal, sealTo, type UserKey } from './envelope.ts';
import { CoreError } from './errors.ts';

// Of a membership, an organisation or a team: X25519 like the user key
export type KeyPair = UserKey;

export interface MembershipRecord {
	keyId: number;
	publicKey: string;
	wrap: string;
}

export interface Grantee {
	type: 'member' | 'org';
	id: string;
}

// Whom a vault is shared with; the org needs no proof
export interface VaultGrantee {
	type: 'member' | 'team';
	id: string;
}

// The public keys a person has seen, by member id, and `org`. `was`: the public keys
// it came from, by a vouch or because the person accepted it; the newest first.
// `confirmed`: the person has compared the key, or one that it came from.
export type Pins = Record<
	string,
	{ keyId: number; publicKey: string; was?: string[]; confirmed?: true }
>;
export const MAX_WAS = 3;

const membershipAad = (userId: string, orgId: string, keyId: number) =>
	aad(
		'wirelock/membership-key/v1',
		asId(userId),
		asId(orgId),
		asVersion(keyId)
	);
const orgKeyAad = (orgId: string, keyId: number, memberId: string) =>
	aad('wirelock/org-key/v1', asId(orgId), asVersion(keyId), asId(memberId));
const teamKeyAad = (teamId: string, keyId: number, grantee: Grantee) => {
	checkRecord(grantee, {
		type: (type) => type === 'member' || type === 'org',
		id: isString,
	});
	return aad(
		'wirelock/team-key/v1',
		asId(teamId),
		asVersion(keyId),
		grantee.type,
		grantee.id
	);
};
const proofAad = (vaultId: string, version: number, grantee: VaultGrantee) => {
	checkRecord(grantee, {
		type: (type) => type === 'member' || type === 'team',
		id: isString,
	});
	return aad(
		'wirelock/grant-proof/v1',
		asId(vaultId),
		asVersion(version),
		grantee.type,
		grantee.id
	);
};
const recoveryAad = (
	orgId: string,
	orgKeyId: number,
	memberId: string,
	membershipKeyId: number
) =>
	aad(
		'wirelock/membership-recovery/v1',
		asId(orgId),
		asVersion(orgKeyId),
		asId(memberId),
		asVersion(membershipKeyId)
	);
const releaseAad = (userId: string, orgId: string, keyId: number) =>
	aad(
		'wirelock/membership-release/v1',
		asId(userId),
		asId(orgId),
		asVersion(keyId)
	);
const vouchAad = (
	orgId: string,
	subject: string,
	keyId: number,
	memberId: string
) =>
	aad(
		'wirelock/key-change/v1',
		asId(orgId),
		asId(subject),
		asVersion(keyId),
		asId(memberId)
	);
const pinsAad = (userId: string, orgId: string) =>
	aad('wirelock/pins/v1', asId(userId), asId(orgId));

const wrapKeyPair = async (
	key: KeyPair,
	sender: KeyPair,
	recipient: string,
	data: Bytes
) => sealTo(sender, recipient, await privateKeyBytes(key), data);

// `publicKey` is the one the caller expects, whoever has sent the wrap
const openKeyPair = async (
	wrap: string,
	recipient: KeyPair,
	sender: string,
	data: Bytes,
	publicKey: string
) => userKeyFrom(await openWith(recipient, sender, wrap, data), publicKey);

function publicKeyBytes(publicKey: string): Bytes {
	const bytes = fromBase64Url(publicKey);
	if (bytes.length !== 32) throw new CoreError('format');
	return bytes;
}

export async function wrapMembershipKey(
	userId: string,
	orgId: string,
	keyId: number,
	key: KeyPair,
	userKey: UserKey
): Promise<MembershipRecord> {
	return {
		keyId,
		publicKey: key.publicKey,
		// From the user to themselves
		wrap: await wrapKeyPair(
			key,
			userKey,
			userKey.publicKey,
			membershipAad(userId, orgId, keyId)
		),
	};
}

export async function createMembershipKey(
	userId: string,
	orgId: string,
	userKey: UserKey,
	keyId = 1
): Promise<{ record: MembershipRecord; key: KeyPair }> {
	const key = await createKeyPair();
	return {
		record: await wrapMembershipKey(userId, orgId, keyId, key, userKey),
		key,
	};
}

export async function openMembershipKey(
	userId: string,
	orgId: string,
	record: MembershipRecord,
	userKey: UserKey
): Promise<KeyPair> {
	checkRecord(record, {
		keyId: isVersion,
		publicKey: isString,
		wrap: isString,
	});
	return openKeyPair(
		record.wrap,
		userKey,
		userKey.publicKey,
		membershipAad(userId, orgId, record.keyId),
		record.publicKey
	);
}

export const createOrgKey = (): Promise<KeyPair> => createKeyPair();

export async function wrapOrgKey(
	orgId: string,
	keyId: number,
	memberId: string,
	orgKey: KeyPair,
	sender: KeyPair,
	recipient: string
): Promise<string> {
	return wrapKeyPair(
		orgKey,
		sender,
		recipient,
		orgKeyAad(orgId, keyId, memberId)
	);
}

export async function openOrgKey(
	orgId: string,
	keyId: number,
	memberId: string,
	wrap: string,
	recipient: KeyPair,
	sender: string,
	publicKey: string
): Promise<KeyPair> {
	return openKeyPair(
		wrap,
		recipient,
		sender,
		orgKeyAad(orgId, keyId, memberId),
		publicKey
	);
}

export const createTeamKey = (): Promise<KeyPair> => createKeyPair();

export async function wrapTeamKey(
	teamId: string,
	keyId: number,
	grantee: Grantee,
	teamKey: KeyPair,
	sender: KeyPair,
	recipient: string
): Promise<string> {
	return wrapKeyPair(
		teamKey,
		sender,
		recipient,
		teamKeyAad(teamId, keyId, grantee)
	);
}

export async function openTeamKey(
	teamId: string,
	keyId: number,
	grantee: Grantee,
	wrap: string,
	recipient: KeyPair,
	sender: string,
	publicKey: string
): Promise<KeyPair> {
	return openKeyPair(
		wrap,
		recipient,
		sender,
		teamKeyAad(teamId, keyId, grantee),
		publicKey
	);
}

// Only who has the key of the vault can say whom it is shared with: a server names them
// in a renewal and could invent some. `publicKey`: the one the vault key is sealed to
export async function proveGrant(
	vaultId: string,
	version: number,
	key: CryptoKey,
	grantee:
		| { type: 'member'; id: string; publicKey: string }
		| { type: 'team'; id: string }
): Promise<string> {
	const data = proofAad(vaultId, version, grantee);
	const named =
		grantee.type === 'member'
			? publicKeyBytes(grantee.publicKey)
			: new Uint8Array();
	return seal(key, named, data);
}

// The public key which the proof names, '' for a team. Throws if it is not one for this
// grantee under this key.
export async function openProof(
	vaultId: string,
	version: number,
	key: CryptoKey,
	grantee: VaultGrantee,
	proof: string
): Promise<string> {
	const named = await open(key, proof, proofAad(vaultId, version, grantee));
	if (named.length !== (grantee.type === 'member' ? 32 : 0))
		throw new CoreError('format');
	return toBase64Url(named);
}

// For the holders of the org key, from the membership key itself
export async function wrapRecovery(
	orgId: string,
	orgKeyId: number,
	memberId: string,
	membershipKeyId: number,
	membershipKey: KeyPair,
	orgPublicKey: string
): Promise<string> {
	return wrapKeyPair(
		membershipKey,
		membershipKey,
		orgPublicKey,
		recoveryAad(orgId, orgKeyId, memberId, membershipKeyId)
	);
}

// `sender` is the pinned public key of the membership
export async function openRecovery(
	orgId: string,
	orgKeyId: number,
	memberId: string,
	membershipKeyId: number,
	wrap: string,
	orgKey: KeyPair,
	sender: string
): Promise<KeyPair> {
	return openKeyPair(
		wrap,
		orgKey,
		sender,
		recoveryAad(orgId, orgKeyId, memberId, membershipKeyId),
		sender
	);
}

// Gives a recovered membership key to the member's new user key; `sender` is
// the org key
export async function releaseMembershipKey(
	userId: string,
	orgId: string,
	keyId: number,
	membershipKey: KeyPair,
	sender: KeyPair,
	newUserKey: string
): Promise<string> {
	return wrapKeyPair(
		membershipKey,
		sender,
		newUserKey,
		releaseAad(userId, orgId, keyId)
	);
}

export async function openReleased(
	userId: string,
	orgId: string,
	keyId: number,
	wrap: string,
	newUserKey: KeyPair,
	orgPublicKey: string,
	publicKey: string
): Promise<KeyPair> {
	return openKeyPair(
		wrap,
		newUserKey,
		orgPublicKey,
		releaseAad(userId, orgId, keyId),
		publicKey
	);
}

// Tells a member the new public key of `subject`, a member id or `org`, so that
// a renewed key does not look like a swapped one. `sender` is the old key of the
// `subject`, which the others have pinned. `keyId` is the new one: a vouch
// counts only if it is higher than the pinned one, which the caller checks
export async function vouch(
	orgId: string,
	subject: string,
	keyId: number,
	publicKey: string,
	sender: KeyPair,
	recipient: { memberId: string; publicKey: string }
): Promise<string> {
	return sealTo(
		sender,
		recipient.publicKey,
		publicKeyBytes(publicKey),
		vouchAad(orgId, subject, keyId, recipient.memberId)
	);
}

export async function openVouch(
	orgId: string,
	subject: string,
	keyId: number,
	wrap: string,
	sender: string,
	recipient: { memberId: string; key: KeyPair }
): Promise<string> {
	const bytes = await openWith(
		recipient.key,
		sender,
		wrap,
		vouchAad(orgId, subject, keyId, recipient.memberId)
	);
	if (bytes.length !== 32) throw new CoreError('format');
	return toBase64Url(bytes);
}

function checkPins(value: unknown): Pins {
	if (!hasShape(value, {}) || Array.isArray(value)) {
		throw new CoreError('format');
	}
	const pins = Object.entries(value as Pins).map(([id, pin]) => {
		checkRecord(pin, { keyId: isVersion, publicKey: isString });
		publicKeyBytes(pin.publicKey);
		if (!id) throw new CoreError('format');
		const { keyId, publicKey, was, confirmed } = pin;
		if (was !== undefined) {
			if (!Array.isArray(was) || was.length > MAX_WAS)
				throw new CoreError('format');
			was.forEach(publicKeyBytes);
		}
		if (confirmed !== undefined && confirmed !== true)
			throw new CoreError('format');
		return [
			id,
			{
				...{ keyId, publicKey, ...(was && { was: [...was] }) },
				...(confirmed && { confirmed }),
			},
		] as const;
	});
	// Without a prototype, so that `constructor` is nobody's id
	return Object.setPrototypeOf(Object.fromEntries(pins), null) as Pins;
}

// From the membership key to itself
export async function sealPins(
	userId: string,
	orgId: string,
	pins: Pins,
	key: KeyPair
): Promise<string> {
	return sealTo(
		key,
		key.publicKey,
		utf8(JSON.stringify(checkPins(pins))),
		pinsAad(userId, orgId)
	);
}

export async function openPins(
	userId: string,
	orgId: string,
	sealed: string,
	key: KeyPair
): Promise<Pins> {
	const json = fromUtf8(
		await openWith(key, key.publicKey, sealed, pinsAad(userId, orgId))
	);
	let pins: unknown;
	try {
		pins = JSON.parse(json);
	} catch {
		throw new CoreError('format');
	}
	return checkPins(pins);
}

// For people to compare: "4C81 F09A …", 8 groups of 4
export async function fingerprint(publicKey: string): Promise<string> {
	const hash = await crypto.subtle.digest(
		'SHA-256',
		concat(aad('wirelock/fingerprint/v1'), publicKeyBytes(publicKey))
	);
	const hex = Array.from(new Uint8Array(hash, 0, 16), (b) =>
		b.toString(16).padStart(2, '0')
	);
	return hex.join('').toUpperCase().match(/.{4}/g)!.join(' ');
}
