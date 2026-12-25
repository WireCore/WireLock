// The form of what the server sends: it can be anything
import type {
	ChangeResult,
	ItemDto,
	KeysDto,
	RefusalCode,
	SyncAnswer,
	VaultDto,
} from './types.ts';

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

const isWrap = has({
	kdf: has({
		m: Number.isInteger,
		t: Number.isInteger,
		p: Number.isInteger,
	}),
	salt: isString,
	data: isString,
});

const isKeys = has({
	accountId: isId,
	record: has({
		keyId: (value) => value === 1,
		publicKey: isString,
		password: isWrap,
		recovery: isWrap,
		pending: optional(isString),
	}),
	revision: isCount,
} satisfies Record<keyof KeysDto, Check>);

const hasItem = has({
	id: isId,
	v: isId,
	k: nullable(isString),
	d: nullable(isString),
	t: nullable(Number.isFinite),
	revision: isCount,
} satisfies Record<keyof ItemDto, Check>);
const isItem: Check = (value) =>
	hasItem(value) &&
	((value as ItemDto).k === null) === ((value as ItemDto).d === null);

const hasVault = has({
	id: isId,
	key: isString,
	name: isString,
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

const REFUSALS: RefusalCode[] = ['S-CF', 'S-EP', 'S-FL', 'NF', 'EX', 'V-IP'];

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
