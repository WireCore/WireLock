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
	OrgDto,
	RefusalCode,
	SealedKeys,
	Shared,
	StoredRecord,
	SyncAnswer,
	TeamDto,
	VaultDto,
} from './types.ts';

// Characters of the content of an entry
export const MAX_CONTENT = 1024 * 1024;
const MAX_PINS = 256 * 1024;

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
// Of an organisation or a team, whose ids have no fixed form
const isName: Check = (value) => isString(value) && value !== '';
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

// Whether the server can take the contents of an entry
export const isIntact = ({ k, d }: StoredRecord): boolean =>
	isSymmetric(k) && isContent(d);

// The private key is 48 bytes, with 16 for the tag
const isWrap = has({
	kdf: passes(checkKdf),
	salt: isBytes(16),
	data: (value) =>
		isShort(value) && isEnvelope(value as string, 'a256gcm', 64),
} satisfies Record<keyof SecretWrap, Check>);

// Key ids and versions
const isNumber: Check = (value) => isCount(value) && value !== 0;
const isPublicKey: Check = isBytes(32);
const isOneOf =
	(...values: string[]): Check =>
	(value) =>
		(values as unknown[]).includes(value);

const isRecord = has({
	// Raised by a recovery
	keyId: isNumber,
	publicKey: isPublicKey,
	password: isWrap,
	recovery: isWrap,
	pending: optional(isToUserKey),
} satisfies Record<keyof AccountRecord, Check>);

export const isKeys = has({
	accountId: isId,
	record: isRecord,
	revision: isCount,
	sealed: optional(
		list(
			has({ keyId: isNumber, record: isRecord } satisfies Record<
				keyof SealedKeys,
				Check
			>)
		)
	),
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
	kv: optional(isNumber),
	editedAt: optional(isCount),
} satisfies Record<keyof ItemDto, Check>);
const isItem: Check = (value) =>
	hasItem(value) &&
	((value as ItemDto).k === null) === ((value as ItemDto).d === null);

const hasShared = has({
	org: isName,
	right: isOneOf('read', 'write', 'manage'),
	via: isOneOf('member', 'team', 'org'),
	team: optional(isName),
	from: isPublicKey,
	version: isNumber,
	stale: isBoolean,
	exposedAt: optional(isCount),
} satisfies Record<keyof Shared, Check>);
const isShared: Check = (value) =>
	hasShared(value) &&
	((value as Shared).via === 'team') ===
		((value as Shared).team !== undefined);

const hasVault = has({
	id: isId,
	key: isToUserKey,
	name: isSymmetric,
	revision: isCount,
	seq: isCount,
	epoch: isId,
	items: list(isItem),
	full: isBoolean,
	shared: optional(isShared),
	sealed: optional(isNumber),
} satisfies Record<keyof VaultDto, Check>);
const isVault: Check = (value) => {
	if (!hasVault(value)) return false;
	const { id, items, shared } = value as VaultDto;
	return items.every(
		({ v, kv }) => v === id && (kv === undefined) === (shared === undefined)
	);
};

const isSent = has({ from: isPublicKey, wrap: isToUserKey });
const publicPart = {
	keyId: isNumber,
	publicKey: isPublicKey,
	stale: isBoolean,
};
const isTeam = has({
	id: isName,
	name: isString,
	members: list(isId),
	key: nullable(has(publicPart)),
	own: nullable(isSent),
	org: nullable(isSent),
} satisfies Record<keyof TeamDto, Check>);
const isOrg = has({
	id: isName,
	name: isString,
	role: isOneOf('owner', 'admin', 'member'),
	// So it is never `org`, which stands for the organisation in the pins
	memberId: isId,
	resting: isBoolean,
	key: optional(
		nullable(
			has({
				...publicPart,
				wrap: isToUserKey,
				from: optional(isPublicKey),
				userKeyId: optional(isNumber),
			})
		)
	),
	nextKeyId: optional(isNumber),
	pinsRevision: optional(isCount),
	pins: optional(
		(value) =>
			isString(value) &&
			(value as string).length <= MAX_PINS &&
			isEnvelope(value as string, 'x25519a-hkdf-a256gcm')
	),
	orgKey: optional(nullable(has({ ...publicPart, own: nullable(isSent) }))),
	adminsSeeAll: optional(isBoolean),
	recovery: optional(isTrue),
	recoverable: optional(isBoolean),
	recoveryRequests: optional(isCount),
	teamsRevision: optional(isString),
	teams: optional(list(isTeam)),
	requests: optional(isCount),
	vouches: optional(isCount),
} satisfies Record<keyof OrgDto, Check>);

const isRecovery = has({
	next: nullable(
		has({ keyId: isNumber, publicKey: isPublicKey, since: isCount })
	),
	requests: list(has({ id: isName, org: isName, since: isCount })),
});

export const isSyncAnswer = has({
	reset: optional(isTrue),
	keys: optional(nullable(isKeys)),
	vaults: list(isVault),
	deletedVaults: list(isId),
	unknownVaults: list(isId),
	lostVaults: optional(list(isId)),
	orgs: optional(list(isOrg)),
	recovery: optional(isRecovery),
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
