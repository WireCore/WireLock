import { aad } from './aad.ts';
import {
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
import { open, openWith, seal, sealTo } from './envelope.ts';
import { CoreError } from './errors.ts';
import type { KeyPair } from './org.ts';

// Which key of a shared vault came from which: docs/format.md, "Lineage of a vault key"

// The hashes of earlier keys, by version
export type Lineage = Record<string, string>;
export const MAX_LINEAGE = 64;

// The last key of a vault that a device has accepted
export interface Anchor {
	version: number;
	hash: string;
	lineage: Lineage;
	// Of the vault, as last read. Only to show it: it decides nothing.
	name?: string;
	// From whom this device has taken the vault away, as `member:<id>` or `team:<id>`
	withdrawn?: string[];
}
// By vault
export type Anchors = Record<string, Anchor>;

const lineageAad = (vaultId: string, version: number) =>
	aad('wirelock/vault-lineage/v1', asId(vaultId), asVersion(version));
const anchorsAad = (userId: string, orgId: string) =>
	aad('wirelock/vault-anchors/v1', asId(userId), asId(orgId));

export async function hashVaultKey(
	vaultId: string,
	version: number,
	raw: Bytes
): Promise<string> {
	if (raw.length !== 32) throw new CoreError('format');
	const data = aad(
		'wirelock/vault-key-hash/v1',
		asId(vaultId),
		asVersion(version),
		raw
	);
	return toBase64Url(
		new Uint8Array(await crypto.subtle.digest('SHA-256', data))
	);
}

const isObject = (value: unknown) =>
	hasShape(value, {}) && !Array.isArray(value);
const isHash = (value: unknown) =>
	isString(value) && fromBase64Url(value as string).length === 32;

// Of the key `version`, so all before it. The newest ones, if there are too many.
function checkLineage(value: Lineage, version: number): Lineage {
	if (!isObject(value)) throw new CoreError('format');
	const list = Object.entries(value);
	const isGood = ([before, hash]: [string, string]) =>
		String(Number(before)) === before &&
		isVersion(Number(before)) &&
		Number(before) < version &&
		isHash(hash);
	if (!list.every(isGood)) throw new CoreError('format');
	return Object.fromEntries(
		list.sort(([a], [b]) => Number(b) - Number(a)).slice(0, MAX_LINEAGE)
	);
}

function parse<T>(bytes: Bytes): T {
	try {
		return JSON.parse(fromUtf8(bytes)) as T;
	} catch {
		throw new CoreError('format');
	}
}

export async function sealLineage(
	vaultId: string,
	version: number,
	key: CryptoKey,
	lineage: Lineage
): Promise<string> {
	const json = JSON.stringify(checkLineage(lineage, version));
	return seal(key, utf8(json), lineageAad(vaultId, version));
}

export async function openLineage(
	vaultId: string,
	version: number,
	key: CryptoKey,
	sealed: string
): Promise<Lineage> {
	const lineage = parse<Lineage>(
		await open(key, sealed, lineageAad(vaultId, version))
	);
	const checked = checkLineage(lineage, version);
	if (Object.keys(lineage).length > MAX_LINEAGE)
		throw new CoreError('format');
	return checked;
}

function checkAnchors(value: Anchors): Anchors {
	if (!isObject(value)) throw new CoreError('format');
	const anchors = Object.entries(value).map(([id, anchor]) => {
		checkRecord(anchor, { version: isVersion, hash: isHash });
		const { version, hash, name, withdrawn } = anchor;
		if (name !== undefined && !isString(name))
			throw new CoreError('format');
		if (
			withdrawn !== undefined &&
			!(Array.isArray(withdrawn) && withdrawn.every(isString))
		)
			throw new CoreError('format');
		const lineage = checkLineage(anchor.lineage, version);
		const more = {
			...(name !== undefined && { name }),
			...(withdrawn && { withdrawn }),
		};
		return [id, { version, hash, lineage, ...more }] as const;
	});
	// As with the pins
	return Object.setPrototypeOf(Object.fromEntries(anchors), null) as Anchors;
}

// From the membership key to itself
export async function sealAnchors(
	userId: string,
	orgId: string,
	anchors: Anchors,
	key: KeyPair
): Promise<string> {
	return sealTo(
		key,
		key.publicKey,
		utf8(JSON.stringify(checkAnchors(anchors))),
		anchorsAad(userId, orgId)
	);
}

export async function openAnchors(
	userId: string,
	orgId: string,
	sealed: string,
	key: KeyPair
): Promise<Anchors> {
	return checkAnchors(
		parse(
			await openWith(
				...([key, key.publicKey, sealed] as const),
				anchorsAad(userId, orgId)
			)
		)
	);
}
