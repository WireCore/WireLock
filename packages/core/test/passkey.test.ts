import { describe, expect, it } from 'vitest';
import {
	PRF_SALT,
	importUserKey,
	openWithPasskey,
	wrapForPasskey,
} from '../src/index.ts';
import { createKeyPair } from '../src/account.ts';
import { fromBase64Url, random, toBase64Url, utf8 } from '../src/bytes.ts';
import vectors from './vectors/vectors.json' with { type: 'json' };

describe('the passkey of a device', () => {
	it('opens the user key again, and only with the same values', async () => {
		const [userKey, other] = [await createKeyPair(), await createKeyPair()];
		const { publicKey } = userKey;
		const prf = random(32);
		const data = await wrapForPasskey('account', 1, 'cred', userKey, prf);

		const opened = await openWithPasskey(
			...(['account', 1, 'cred', data, publicKey, prf] as const)
		);
		expect(opened.publicKey).toBe(publicKey);

		// Each one starts when it is awaited: else its rejection is unhandled meanwhile
		for (const call of [
			() => openWithPasskey('other', 1, 'cred', data, publicKey, prf),
			() => openWithPasskey('account', 2, 'cred', data, publicKey, prf),
			() => openWithPasskey('account', 1, 'other', data, publicKey, prf),
			() =>
				openWithPasskey(
					'account',
					1,
					'cred',
					data,
					publicKey,
					random(32)
				),
		])
			await expect(call()).rejects.toMatchObject({ code: 'decrypt' });
		await expect(
			openWithPasskey('account', 1, 'cred', data, other.publicKey, prf)
		).rejects.toMatchObject({ code: 'key' });
	});

	it.each([0, 31, 33])('takes no value of %i bytes', async (length) => {
		const userKey = await createKeyPair();
		const { publicKey } = userKey;
		const prf = random(length);
		const { data } = vectors.passkey;
		await expect(
			wrapForPasskey('account', 1, 'cred', userKey, prf)
		).rejects.toMatchObject({ code: 'format' });
		await expect(
			openWithPasskey('account', 1, 'cred', data, publicKey, prf)
		).rejects.toMatchObject({ code: 'format' });
	});

	it('opens the vector', async () => {
		const { account, passkey } = vectors;
		const { keyId, publicKey } = account.record;
		const opened = await openWithPasskey(
			account.id,
			keyId,
			passkey.credentialId,
			passkey.data,
			publicKey,
			fromBase64Url(passkey.prf)
		);
		expect(opened.publicKey).toBe(publicKey);
		// The private key is the one of the account
		await importUserKey(account.privateKey, opened.publicKey);
	});

	it('asks the authenticator with the fixed salt', async () => {
		const hash = await crypto.subtle.digest(
			'SHA-256',
			utf8('wirelock/passkey-prf/v1')
		);
		expect(PRF_SALT).toEqual(new Uint8Array(hash));
		expect(toBase64Url(PRF_SALT)).toBe(vectors.passkey.salt);
	});
});
