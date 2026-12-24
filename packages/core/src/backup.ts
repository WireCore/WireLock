import { aad } from './aad.ts';
import {
	fromBase64Url,
	fromUtf8,
	isId,
	random,
	toBase64Url,
	utf8,
} from './bytes.ts';
import { checkRecord, hasShape, isString } from './check.ts';
import { importAesKey, open, seal } from './envelope.ts';
import { CoreError } from './errors.ts';
import { isContent, type ItemContent } from './item.ts';
import { argon2, checkKdf, DEFAULT_KDF, type KdfParams } from './kdf.ts';

export interface BackupFile {
	wirelock: 'backup';
	version: 1;
	createdAt: number;
	kdf: KdfParams;
	salt: string;
	data: string;
}

export interface BackupItem {
	id: string;
	content: ItemContent;
	t?: number; // deletedAt
}

export interface BackupContent {
	vaults: { id: string; name: string; items: BackupItem[] }[];
}

// The last time a `Date` can hold
const MAX_TIME = 8.64e15;

const backupAad = (createdAt: number) =>
	aad('wirelock/backup/v1', 1, String(createdAt));

export async function sealBackup(
	password: string,
	content: BackupContent,
	createdAt = Date.now()
): Promise<BackupFile> {
	const input = password.normalize('NFC');
	if (!input) throw new CoreError('format');
	const salt = random(16);
	const key = await importAesKey(await argon2(input, salt, DEFAULT_KDF));
	return {
		wirelock: 'backup',
		version: 1,
		createdAt,
		kdf: { ...DEFAULT_KDF },
		salt: toBase64Url(salt),
		data: await seal(
			key,
			utf8(JSON.stringify(content)),
			backupAad(createdAt)
		),
	};
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new CoreError('format');
	}
}

export function parseBackup(text: string): BackupFile {
	const file = parseJson(text) as BackupFile;
	checkRecord(file, {
		wirelock: (value) => value === 'backup',
		version: (value) => value === 1,
		createdAt: (value) =>
			Number.isInteger(value) &&
			Number(value) >= 0 &&
			Number(value) <= MAX_TIME,
		// The values are checkKdf's business
		kdf: (value) => hasShape(value, {}),
		salt: isString,
		data: isString,
	});
	const { wirelock, version, createdAt, kdf, salt, data } = file;
	if (fromBase64Url(salt).length !== 16) throw new CoreError('format');
	checkKdf(kdf);
	return { wirelock, version, createdAt, kdf, salt, data };
}

// Checks the vaults, not their entries: a caller leaves out single ones which
// are not an `isBackupItem`
export async function openBackup(
	file: BackupFile,
	password: string
): Promise<BackupContent> {
	const input = password.normalize('NFC');
	// Argon2 takes no empty input, and no backup was made from one
	if (!input) throw new CoreError('decrypt');
	const key = await importAesKey(
		await argon2(input, fromBase64Url(file.salt), file.kdf)
	);
	const json = await open(key, file.data, backupAad(file.createdAt)).catch(
		() => {
			// Shortened data may not even be an envelope
			throw new CoreError('decrypt');
		}
	);
	const content = parseJson(fromUtf8(json)) as BackupContent;
	checkRecord(content, { vaults: Array.isArray });
	for (const vault of content.vaults)
		checkRecord(vault, {
			id: isId,
			name: (name) => isString(name) && String(name).trim() !== '',
			items: Array.isArray,
		});
	const ids = new Set(content.vaults.map(({ id }) => id));
	if (ids.size !== content.vaults.length) throw new CoreError('format');
	return content;
}

export const isBackupItem = (value: unknown): value is BackupItem =>
	hasShape(value, {
		id: isId,
		content: isContent,
		t: (t) => t === undefined || Number.isFinite(t),
	});
