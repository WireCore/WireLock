import { aad } from './aad.ts';
import { fromUtf8, random, utf8 } from './bytes.ts';
import { importAesKey, open, seal } from './envelope.ts';
import { checkRecord, hasShape, isOptionalString, isString } from './check.ts';
import { CoreError } from './errors.ts';

interface Base {
	parentId: string | null;
	createdAt: number;
}

export interface BookmarkContent extends Base {
	type: 'bookmark';
	title: string;
	url: string;
	note?: string;
	tags?: string[];
	// Stays beside others with the same address
	keep?: true;
}

export interface NoteContent extends Base {
	type: 'note';
	content: string;
	title?: string;
	tags?: string[];
}

export interface FolderContent extends Base {
	type: 'folder';
	name: string;
}

export interface TagContent extends Base {
	type: 'tag';
	name: string;
	color: string;
}

export type ItemContent =
	BookmarkContent | NoteContent | FolderContent | TagContent;

export interface ItemRecord {
	v: string; // vault id
	k: string; // item key
	d: string; // content
	t?: number; // deletedAt
}

const keyAad = (vaultId: string, itemId: string) =>
	aad('wirelock/item-key/v1', vaultId, 1, itemId);
const contentAad = (itemId: string) => aad('wirelock/item/v1', itemId, 1, 1);

const isTags = (value: unknown) =>
	value === undefined || (Array.isArray(value) && value.every(isString));

// Unknown fields are allowed and kept
export function isContent(value: unknown): value is ItemContent {
	if (!hasShape(value, {})) return false;
	const c = value as Record<string, unknown>;
	if (!(c.parentId === null || isString(c.parentId))) return false;
	if (!Number.isFinite(c.createdAt)) return false;
	switch (c.type) {
		case 'bookmark':
			return (
				isString(c.title) &&
				isString(c.url) &&
				isOptionalString(c.note) &&
				isTags(c.tags) &&
				(c.keep === undefined || c.keep === true)
			);
		case 'note':
			return (
				isString(c.content) &&
				isOptionalString(c.title) &&
				isTags(c.tags)
			);
		case 'folder':
			return isString(c.name);
		case 'tag':
			return isString(c.name) && isString(c.color);
		default:
			return false;
	}
}

export async function sealItem(
	vaultId: string,
	vaultKey: CryptoKey,
	itemId: string,
	content: ItemContent
): Promise<ItemRecord> {
	// A new item key for every save
	const raw = random(32);
	const itemKey = await importAesKey(raw);
	return {
		v: vaultId,
		k: await seal(vaultKey, raw, keyAad(vaultId, itemId)),
		d: await seal(
			itemKey,
			utf8(JSON.stringify(content)),
			contentAad(itemId)
		),
	};
}

export async function openItem(
	itemId: string,
	record: ItemRecord,
	vaultKey: CryptoKey
): Promise<ItemContent> {
	checkRecord(record, {
		v: isString,
		k: isString,
		d: isString,
		t: (t) => t === undefined || Number.isFinite(t),
	});
	const itemKey = await importAesKey(
		await open(vaultKey, record.k, keyAad(record.v, itemId))
	);
	const json = fromUtf8(await open(itemKey, record.d, contentAad(itemId)));
	let content: unknown;
	try {
		content = JSON.parse(json);
	} catch {
		throw new CoreError('format');
	}
	if (!isContent(content)) throw new CoreError('format');
	return content;
}
