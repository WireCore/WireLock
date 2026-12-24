import { describe, expect, it } from 'vitest';
import {
	importUserKey,
	openAccount,
	openBackup,
	openItem,
	openPending,
	openVault,
	parseBackup,
	proofTag,
} from '../src/index.ts';
import { fromBase64Url, fromUtf8, toBase64Url } from '../src/bytes.ts';
import { importAesKey, open, openWith } from '../src/envelope.ts';
import { argon2 } from '../src/kdf.ts';
import vectors from './vectors/vectors.json' with { type: 'json' };

const { account, vault, items, backup, kdf, symmetric, asymmetric, proof } =
	vectors;
const userKey = () =>
	importUserKey(account.privateKey, account.record.publicKey);

describe('vectors', () => {
	it('derives the Argon2id key', async () => {
		const key = await argon2(
			kdf.password,
			fromBase64Url(kdf.salt),
			kdf.params
		);
		expect(toBase64Url(key)).toBe(kdf.key);
	});

	it('opens the symmetric envelope', async () => {
		const key = await importAesKey(fromBase64Url(symmetric.key));
		const plaintext = await open(
			key,
			symmetric.envelope,
			fromBase64Url(symmetric.aad)
		);
		expect(fromUtf8(plaintext)).toBe(symmetric.plaintext);
	});

	it('opens the envelope from another sender', async () => {
		const plaintext = await openWith(
			await importUserKey(asymmetric.privateKey, asymmetric.publicKey),
			asymmetric.senderPublicKey,
			asymmetric.envelope,
			fromBase64Url(asymmetric.aad)
		);
		expect(fromUtf8(plaintext)).toBe(asymmetric.plaintext);
	});

	it.each(['password', 'recovery'] as const)(
		'opens the account with the %s',
		async (kind) => {
			const secret =
				kind === 'password' ? account.password : account.recoveryKey;
			const opened = await openAccount(
				account.id,
				account.record as never,
				kind,
				secret
			);
			expect(opened?.publicKey).toBe(account.record.publicKey);
		}
	);

	it('opens the pending recovery key, the vault and every item', async () => {
		const user = await userKey();
		expect(
			await openPending(account.id, account.record as never, user)
		).toBe(account.recoveryKey);
		const { name, key } = await openVault(vault.id, vault.record, user);
		expect(name).toBe(vault.name);
		expect(items.map((i) => i.content.type)).toEqual([
			'folder',
			'bookmark',
			'note',
			'tag',
		]);
		for (const item of items) {
			expect(await openItem(item.id, item.record, key)).toEqual(
				item.content
			);
		}
	});

	it('opens the backup', async () => {
		const file = parseBackup(JSON.stringify(backup.file));
		expect(file).toEqual(backup.file);
		expect(await openBackup(file, backup.password)).toEqual(backup.content);
	});

	it('answers the proof of possession', async () => {
		const tag = await proofTag(
			await userKey(),
			proof.serverPublicKey,
			proof.nonce
		);
		expect(tag).toBe(proof.tag);
	});
});
