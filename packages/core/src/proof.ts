import { concat, fromBase64Url, toBase64Url, utf8 } from './bytes.ts';
import { hkdf, x25519, type UserKey } from './envelope.ts';
import { CoreError } from './errors.ts';

// The answer to a server's challenge: only a holder of the private key, or the
// server which made the challenge, can compute it
export async function proofTag(
	userKey: UserKey,
	serverPublicKey: string,
	nonce: string
): Promise<string> {
	const epk = fromBase64Url(serverPublicKey);
	const salt = fromBase64Url(nonce);
	if (salt.length !== 32) throw new CoreError('format');
	const shared = await x25519(userKey.privateKey, epk);
	const info = concat(
		utf8('wirelock/proof/v1'),
		epk,
		fromBase64Url(userKey.publicKey)
	);
	return toBase64Url(await hkdf(shared, salt, info));
}
