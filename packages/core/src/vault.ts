import { aad } from './aad.ts';
import { fromUtf8, random, randomId, utf8 } from './bytes.ts';
import {
	importAesKey,
	open,
	openWith,
	seal,
	sealTo,
	type UserKey,
} from './envelope.ts';
import { checkRecord, isString } from './check.ts';

export interface VaultRecord {
	account: string;
	key: string;
	name: string;
}

const checkVault = (record: VaultRecord) =>
	checkRecord(record, { account: isString, key: isString, name: isString });

const keyAad = (id: string) => aad('wirelock/vault-key/v1', id, 1);
const nameAad = (id: string) => aad('wirelock/vault-name/v1', id, 1);

export async function createVault(
	accountId: string,
	userKey: UserKey,
	name: string
): Promise<{ id: string; record: VaultRecord; key: CryptoKey }> {
	const id = randomId();
	const raw = random(32);
	const key = await importAesKey(raw);
	const record = {
		account: accountId,
		// From the user to themselves
		key: await sealTo(userKey, userKey.publicKey, raw, keyAad(id)),
		name: await seal(key, utf8(name), nameAad(id)),
	};
	return { id, record, key };
}

export async function openVault(
	id: string,
	record: VaultRecord,
	userKey: UserKey
): Promise<{ name: string; key: CryptoKey }> {
	checkVault(record);
	const key = await importAesKey(
		// A vault from anyone else does not open
		await openWith(userKey, userKey.publicKey, record.key, keyAad(id))
	);
	const name = fromUtf8(await open(key, record.name, nameAad(id)));
	return { name, key };
}

export async function withVaultName(
	id: string,
	record: VaultRecord,
	key: CryptoKey,
	name: string
): Promise<VaultRecord> {
	checkVault(record);
	return { ...record, name: await seal(key, utf8(name), nameAad(id)) };
}
