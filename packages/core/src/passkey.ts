import { aad } from './aad.ts';
import { privateKeyBytes, userKeyFrom } from './account.ts';
import { fromBase64Url, utf8, type Bytes } from './bytes.ts';
import { asId, asVersion } from './check.ts';
import { hkdf, importAesKey, open, seal, type UserKey } from './envelope.ts';
import { CoreError } from './errors.ts';

// SHA-256 of "wirelock/passkey-prf/v1"
export const PRF_SALT: Bytes = fromBase64Url(
	'ELIH-FEhwbAUXiOJ26Kg81JmZf_rECJSZ2lmS8cczhQ'
);

// `prf`: what the authenticator returns for the salt
async function keyFrom(prf: Bytes): Promise<CryptoKey> {
	if (prf.length !== 32) throw new CoreError('format');
	return importAesKey(
		await hkdf(prf, new Uint8Array(), utf8('wirelock/passkey/v1'))
	);
}

const passkeyAad = (accountId: string, keyId: number, credentialId: string) =>
	aad(
		'wirelock/user-key/v1',
		asId(accountId),
		asVersion(keyId),
		'passkey',
		asId(credentialId)
	);

export const wrapForPasskey = async (
	accountId: string,
	keyId: number,
	credentialId: string,
	userKey: UserKey,
	prf: Bytes
): Promise<string> =>
	seal(
		await keyFrom(prf),
		await privateKeyBytes(userKey),
		passkeyAad(accountId, keyId, credentialId)
	);

// `publicKey` comes from the account, not from the record of the passkey
export const openWithPasskey = async (
	accountId: string,
	keyId: number,
	credentialId: string,
	data: string,
	publicKey: string,
	prf: Bytes
): Promise<UserKey> =>
	userKeyFrom(
		await open(
			await keyFrom(prf),
			data,
			passkeyAad(accountId, keyId, credentialId)
		),
		publicKey
	);
