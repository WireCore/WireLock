// The form of what the server sends: it can be anything. As strict as the server
// is with a request, in its `format.ts`
import {
	checkKdf,
	fromBase64Url,
	isEnvelope,
	type AccountRecord,
	type SecretWrap,
} from '@wirelock/core';
import type {
	ChangeResult,
	ItemDto,
	KeysDto,
	RefusalCode,
	SyncAnswer,
	VaultDto,
} from './types.ts';

// Characters of the content of an entry
export const MAX_CONTENT = 1024 * 1024;

type Check = (value: unknown) => boolean;

const has =
	(shape: Record<string, Check>): Check =>
	(value) =>
		typeof value === 'object' &&
		value !== null &&
		Object.entries(shape).every(([name, ok]) =>
			ok(Reflect.get(value, name))
		);
const optional =
	(ok: Check): Check =>
	(value) =>
		value === undefined || ok(value);
const nullable =
	(ok: Check): Check =>
	(value) =>
		value === null || ok(value);
const list =
	(ok: Check): Check =>
	(value) =>
		Array.isArray(value) && value.every(ok);

const isString: Check = (value) => typeof value === 'string';
const isBoolean: Check = (value) => typeof value === 'boolean';
const isTrue: Check = (value) => value === true;
const isCount: Check = (value) =>
	Number.isSafeInteger(value) && (value as number) >= 0;
export const isId: Check = (value) =>
	typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value);

// Whether the core takes it without an error
const passes =
	<T>(check: (value: T) => unknown): Check =>
	(value) => {
		try {
			return check(value as T) !== false;
		} catch {
			return false;
		}
	};
const isBytes = (length: number) =>
	passes((text: string) => fromBase64Url(text).length === length);

const isShort: Check = (value) =>
	typeof value === 'string' && value.length <= 4096;
const isSymmetric: Check = (value) =>
	isShort(value) && isEnvelope(value as string, 'a256gcm');
const isToUserKey: Check = (value) =>
	isShort(value) && isEnvelope(value as string, 'x25519a-hkdf-a256gcm');
const isContent: Check = (value) =>
	typeof value === 'string' &&
	value.length <= MAX_CONTENT &&
	isEnvelope(value, 'a256gcm');

// The private key is 48 bytes, with 16 for the tag
const isWrap = has({
	kdf: passes(checkKdf),
	salt: isBytes(16),
	data: (value) =>
		isShort(value) && isEnvelope(value as string, 'a256gcm', 64),
} satisfies Record<keyof SecretWrap, Check>);

export const isKeys = has({
	accountId: isId,
	record: has({
		keyId: (value) => value === 1,
		publicKey: isBytes(32),
		password: isWrap,
		recovery: isWrap,
		pending: optional(isToUserKey),
	} satisfies Record<keyof AccountRecord, Check>),
	revision: isCount,
} satisfies Record<keyof KeysDto, Check>) as (
	value: unknown
) => value is KeysDto;

const hasItem = has({
	id: isId,
	v: isId,
	k: nullable(isSymmetric),
	d: nullable(isContent),
	t: nullable(Number.isFinite),
	revision: isCount,
} satisfies Record<keyof ItemDto, Check>);
const isItem: Check = (value) =>
	hasItem(value) &&
	((value as ItemDto).k === null) === ((value as ItemDto).d === null);

const hasVault = has({
	id: isId,
	key: isToUserKey,
	name: isSymmetric,
	revision: isCount,
	seq: isCount,
	epoch: isId,
	items: list(isItem),
	full: isBoolean,
} satisfies Record<keyof VaultDto, Check>);
const isVault: Check = (value) =>
	hasVault(value) &&
	(value as VaultDto).items.every(({ v }) => v === (value as VaultDto).id);

export const isSyncAnswer = has({
	reset: optional(isTrue),
	keys: optional(nullable(isKeys)),
	vaults: list(isVault),
	deletedVaults: list(isId),
	unknownVaults: list(isId),
	more: isBoolean,
} satisfies Record<keyof SyncAnswer, Check>) as (
	value: unknown
) => value is SyncAnswer;

const REFUSALS: RefusalCode[] = [
	'S-CF',
	'S-EP',
	'S-KV',
	'S-SL',
	'S-FL',
	'NF',
	'EX',
	'V-IP',
	'A-NATR',
];

const isAccepted = has({
	id: isId,
	ok: isTrue,
	revision: isCount,
	epoch: optional(isId),
});
const isRefused = has({
	id: isString,
	ok: (value) => value === false,
	code: (value) => (REFUSALS as unknown[]).includes(value),
	current: optional(nullable(isItem)),
});

export const isResults = has({
	results: list((value) => isAccepted(value) || isRefused(value)),
}) as (value: unknown) => value is { results: ChangeResult[] };
