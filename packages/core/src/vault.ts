import { aad } from './aad.ts';
import { fromUtf8, random, randomId, utf8, type Bytes } from './bytes.ts';
import {
	importAesKey,
	open,
	openWith,
	seal,
	sealTo,
	type UserKey,
} from './envelope.ts';
import { asId, asVersion, checkRecord, isString, isVersion } from './check.ts';
import { CoreError } from './errors.ts';

export interface VaultRecord {
	account: string;
	key: string;
	name: string;
}

const checkVault = (record: VaultRecord) =>
	checkRecord(record, { account: isString, key: isString, name: isString });

// A vault key for someone else, or for a team or an organisation
export interface Grant {
	// The public key of the sender: only one which the caller trusts
	from: string;
	key: string;
	version: number;
}

const keyAad = (id: string, version: number) =>
	aad('wirelock/vault-key/v1', asId(id), asVersion(version));
const nameAad = (id: string, version: number) =>
	aad('wirelock/vault-name/v1', asId(id), asVersion(version));

export async function sealVaultName(
	vaultId: string,
	version: number,
	key: CryptoKey,
	name: string
): Promise<string> {
	return seal(key, utf8(name), nameAad(vaultId, version));
}

export async function openVaultName(
	vaultId: string,
	version: number,
	key: CryptoKey,
	sealed: string
): Promise<string> {
	return fromUtf8(await open(key, sealed, nameAad(vaultId, version)));
}

export async function wrapVaultKey(
	vaultId: string,
	version: number,
	raw: Bytes,
	sender: UserKey,
	recipient: string
): Promise<string> {
	// It would open for nobody
	if (raw.length !== 32) throw new CoreError('format');
	return sealTo(sender, recipient, raw, keyAad(vaultId, version));
}

export async function openVaultKey(
	vaultId: string,
	grant: Grant,
	recipient: UserKey
): Promise<{ key: CryptoKey; raw: Bytes }> {
	checkRecord(grant, { from: isString, key: isString, version: isVersion });
	const raw = await openWith(
		recipient,
		grant.from,
		grant.key,
		keyAad(vaultId, grant.version)
	);
	return { key: await importAesKey(raw), raw };
}

// Version 1 of its key; `name` is sealed, `raw` is for wrapVaultKey
export async function createSharedVault(
	name: string,
	id = randomId()
): Promise<{ id: string; key: CryptoKey; raw: Bytes; name: string }> {
	const raw = random(32);
	const key = await importAesKey(raw);
	return { id, key, raw, name: await sealVaultName(id, 1, key, name) };
}

export async function createVault(
	accountId: string,
	userKey: UserKey,
	name: string,
	id = randomId()
): Promise<{ id: string; record: VaultRecord; key: CryptoKey }> {
	const vault = await createSharedVault(name, id);
	const record = {
		account: accountId,
		// From the user to themselves
		key: await wrapVaultKey(id, 1, vault.raw, userKey, userKey.publicKey),
		name: vault.name,
	};
	return { id, record, key: vault.key };
}

export async function openVault(
	id: string,
	record: VaultRecord,
	userKey: UserKey
): Promise<{ name: string; key: CryptoKey }> {
	checkVault(record);
	const { key } = await openVaultKey(
		id,
		// A vault from anyone else does not open
		{ from: userKey.publicKey, key: record.key, version: 1 },
		userKey
	);
	return { name: await openVaultName(id, 1, key, record.name), key };
}

export async function withVaultName(
	id: string,
	record: VaultRecord,
	key: CryptoKey,
	name: string
): Promise<VaultRecord> {
	checkVault(record);
	return { ...record, name: await sealVaultName(id, 1, key, name) };
}
