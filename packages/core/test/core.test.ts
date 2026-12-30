import { argon2id } from 'hash-wasm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
	copyId,
	createAccount,
	createSharedVault,
	createVault,
	exportUserKey,
	importUserKey,
	isBackupItem,
	movedId,
	normalizeRecoveryKey,
	openAccount,
	openBackup,
	openItem,
	openPending,
	openVault,
	parseBackup,
	proofTag,
	randomId,
	sealBackup,
	sealItem,
	withNewRecoveryKey,
	withPassword,
	withVaultName,
	wrapVaultKey,
	type AccountRecord,
	type BackupContent,
	type BackupFile,
	type ItemContent,
} from '../src/index.ts';
import { aad } from '../src/aad.ts';
import { fromBase64Url, isId, toBase64Url, utf8 } from '../src/bytes.ts';
import {
	importAesKey,
	isEnvelope,
	openWith,
	seal,
	sealTo,
} from '../src/envelope.ts';
import { argon2 } from '../src/kdf.ts';

vi.mock('hash-wasm', { spy: true });

const PASSWORD = 'Grüße, WireLock';
const bookmark: ItemContent = {
	type: 'bookmark',
	parentId: null,
	createdAt: 1,
	title: 'Example',
	url: 'https://example.com/',
};

let account: Awaited<ReturnType<typeof createAccount>>;
let vault: Awaited<ReturnType<typeof createVault>>;

beforeAll(async () => {
	account = await createAccount(PASSWORD.normalize('NFC'));
	vault = await createVault(account.id, account.userKey, 'Private');
});

// Someone who knows the user's public key, but not the private one
async function stranger() {
	const pair = await crypto.subtle.generateKey('X25519', true, [
		'deriveBits',
	]);
	const raw = await crypto.subtle.exportKey('raw', pair.publicKey);
	return {
		privateKey: pair.privateKey,
		publicKey: toBase64Url(new Uint8Array(raw)),
	};
}

const open = (
	kind: 'password' | 'recovery',
	secret: string,
	record = account.record,
	id = account.id
) => openAccount(id, record, kind, secret);

describe('account', () => {
	it('creates ids, a recovery key and default KDF values', () => {
		expect(account.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
		expect(randomId()).not.toBe(randomId());
		const groups = account.recoveryKey.split('-');
		expect(groups).toHaveLength(8);
		for (const group of groups) {
			expect(group).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}$/);
		}
		expect(account.record.password.kdf).toEqual({ m: 65536, t: 3, p: 1 });
		expect(account.record.recovery.kdf).toEqual({ m: 65536, t: 3, p: 1 });
	});

	it('gives a copy always the same id, a copy of it another one', () => {
		const id = toBase64Url(new Uint8Array(16).fill(255));
		const copies = [1, 2, 3].map((n) => copyId(id, n));
		expect(copyId(id, 0)).toBe(id);
		expect([1, 2, 3].map((n) => copyId(id, n))).toEqual(copies);
		const all = [id, ...copies, ...copies.map((copy) => copyId(copy, 1))];
		expect(new Set(all).size).toBe(7);
		expect(all.every(isId)).toBe(true);
	});

	it('gives a move the same id again, and another one in each vault', async () => {
		const [entry, other, a, b] = [1, 2, 3, 4].map((n) =>
			toBase64Url(new Uint8Array(16).fill(n))
		) as [string, string, string, string];
		const all = await Promise.all([
			movedId(entry, a),
			movedId(entry, b),
			movedId(other, a),
			movedId(a, entry),
		]);
		expect(await movedId(entry, a)).toBe(all[0]);
		expect(new Set([...all, entry, copyId(entry, 1)]).size).toBe(6);
		expect(all.every(isId)).toBe(true);
	});

	it('opens with the password in NFC and NFD', async () => {
		for (const form of ['NFC', 'NFD']) {
			const opened = await open('password', PASSWORD.normalize(form));
			expect(opened?.publicKey).toBe(account.userKey.publicKey);
		}
	});

	it('accepts a recovery key in lower case, with spaces, O for 0 and I or L for 1', async () => {
		expect(normalizeRecoveryKey(' ab-iL o1\n')).toBe('AB11' + '01');
		const typed = account.recoveryKey
			.toLowerCase()
			.replaceAll('-', ' ')
			.replaceAll('0', 'o')
			.replace('1', 'i')
			.replace('1', 'l');
		expect(await open('recovery', typed)).not.toBeNull();
	});

	it('returns null for a wrong password and a wrong recovery key', async () => {
		expect(await open('password', 'wrong')).toBeNull();
		expect(await open('password', '')).toBeNull();
		expect(await open('recovery', '0000-0000')).toBeNull();
		expect(await open('recovery', ' - ')).toBeNull();
	});

	it('changes the password and the recovery key', async () => {
		const { id, userKey } = account;
		const changed = await withPassword(id, account.record, userKey, 'new');
		expect(await open('password', 'new', changed)).not.toBeNull();
		expect(await open('password', PASSWORD, changed)).toBeNull();

		const renewed = await withNewRecoveryKey(id, changed, userKey);
		expect(
			await open('recovery', renewed.recoveryKey, renewed.record)
		).not.toBeNull();
		expect(
			await open('recovery', account.recoveryKey, renewed.record)
		).toBeNull();
		expect(await openPending(id, renewed.record, userKey)).toBe(
			renewed.recoveryKey
		);
	});

	it('keeps the recovery key pending until it is removed', async () => {
		const { id, record, userKey, recoveryKey } = account;
		expect(await openPending(id, record, userKey)).toBe(recoveryKey);
		const { pending, ...acknowledged } = record;
		expect(pending).toBeDefined();
		expect(await openPending(id, acknowledged, userKey)).toBeNull();
	});

	it('restores the user key from its export', async () => {
		const restored = await importUserKey(
			await exportUserKey(account.userKey),
			account.userKey.publicKey
		);
		const { name } = await openVault(vault.id, vault.record, restored);
		expect(name).toBe('Private');
	});

	it('rejects a public key which does not belong to the private one', async () => {
		const other = await crypto.subtle.generateKey('X25519', true, [
			'deriveBits',
		]);
		const publicKey = toBase64Url(
			new Uint8Array(
				await crypto.subtle.exportKey('raw', other.publicKey)
			)
		);
		await expect(
			importUserKey(await exportUserKey(account.userKey), publicKey)
		).rejects.toMatchObject({ code: 'key' });
		await expect(
			open('password', PASSWORD, { ...account.record, publicKey })
		).rejects.toMatchObject({ code: 'key' });
	});

	it.each([
		{ m: 4194304 },
		{ m: 19455 },
		{ m: 262145 },
		{ t: 1 },
		{ t: 11 },
		{ p: 9 },
		{ p: 0 },
		{ m: 65536.5 },
		{ m: '65536' as unknown as number },
	])(
		'rejects KDF values outside the bounds before deriving: %o',
		async (bad) => {
			const { password } = account.record;
			const record = {
				...account.record,
				password: { ...password, kdf: { ...password.kdf, ...bad } },
			};
			vi.mocked(argon2id).mockClear();
			await expect(
				open('password', PASSWORD, record)
			).rejects.toMatchObject({ code: 'kdf' });
			expect(argon2id).not.toHaveBeenCalled();
		}
	);

	it('rejects a malformed record', async () => {
		const { record } = account;
		for (const bad of [
			{ ...record, keyId: 2 },
			{ ...record, password: undefined },
			{ ...record, password: { ...record.password, salt: 'AAAA' } },
			{ ...record, password: { ...record.password, data: 'x' } },
		]) {
			await expect(
				open('password', PASSWORD, bad as never)
			).rejects.toMatchObject({ code: 'format' });
		}
	});
});

describe('envelopes', () => {
	const b64 = (length: number) => toBase64Url(new Uint8Array(length));
	const sym = ['wl1', 'a256gcm', b64(12), b64(48)];
	const asym = ['wl1', 'x25519a-hkdf-a256gcm', b64(32), b64(12), b64(48)];
	const swap = (parts: string[], index: number, value: string) =>
		parts.map((p, i) => (i === index ? value : p)).join('.');

	it.each([
		['version', swap(sym, 0, 'wl2')],
		['algorithm', swap(sym, 1, 'xc20p')],
		['missing part', sym.slice(0, 3).join('.')],
		['extra part', [...sym, 'AA'].join('.')],
		['padding', swap(sym, 3, `${b64(16)}==`)],
		['nonce length', swap(sym, 2, b64(24))],
		['short ciphertext', swap(sym, 3, b64(15))],
		['not a string', undefined as unknown as string],
	])('rejects malformed envelopes: %s', async (_, name) => {
		await expect(
			openVault(vault.id, { ...vault.record, name }, account.userKey)
		).rejects.toMatchObject({ code: 'format' });
		expect(isEnvelope(name, 'a256gcm')).toBe(false);
	});

	it.each([
		['algorithm', swap(asym, 1, 'a256gcm')],
		['epk length', swap(asym, 2, b64(31))],
		['nonce length', swap(asym, 3, b64(11))],
		['without sender', swap(asym, 1, 'x25519-hkdf-a256gcm')],
	])('rejects malformed wraps: %s', async (_, envelope) => {
		expect(isEnvelope(envelope, 'x25519a-hkdf-a256gcm')).toBe(false);
		await expect(
			openWith(
				account.userKey,
				account.userKey.publicKey,
				envelope,
				new Uint8Array()
			)
		).rejects.toMatchObject({ code: 'format' });
	});

	it('knows a well formed one without a key', () => {
		expect(isEnvelope(sym.join('.'), 'a256gcm')).toBe(true);
		expect(isEnvelope(sym.join('.'), 'a256gcm', 48)).toBe(true);
		expect(isEnvelope(sym.join('.'), 'a256gcm', 64)).toBe(false);
		expect(isEnvelope(asym.join('.'), 'x25519a-hkdf-a256gcm')).toBe(true);
	});

	it('rejects an all-zero shared secret in either half', async () => {
		const { userKey } = account;
		for (const [envelope, sender] of [
			// X25519 with the ephemeral key, then with the sender
			[asym.join('.'), userKey.publicKey],
			[swap(asym, 2, userKey.publicKey), b64(32)],
		] as const) {
			await expect(
				openWith(userKey, sender, envelope, new Uint8Array())
			).rejects.toMatchObject({ code: 'key' });
		}
	});

	it('rejects non-canonical base64url', () => {
		expect(fromBase64Url('AA')).toEqual(new Uint8Array(1));
		expect(() => fromBase64Url('AB')).toThrow('format');
	});
});

describe('proof of possession', () => {
	const b64 = (length: number) => toBase64Url(new Uint8Array(length));

	it.each([
		['a public key of low order', b64(32), b64(32), 'key'],
		['a short public key', b64(31), b64(32), 'key'],
		[
			'a short nonce',
			toBase64Url(new Uint8Array(32).fill(9, 0, 1)),
			b64(31),
			'format',
		],
	])('answers no challenge with %s', async (_, epk, nonce, code) => {
		await expect(
			proofTag(account.userKey, epk, nonce)
		).rejects.toMatchObject({ code });
	});
});

describe('sender', () => {
	const decrypt = { code: 'decrypt' };

	it.each([
		['a new', () => randomId()],
		['an existing', () => vault.id],
	])('rejects a foreign vault key under %s vault id', async (_, id) => {
		// Whole in itself: only its sender is wrong
		const evil = await createSharedVault('Evil', id());
		const key = await wrapVaultKey(
			evil.id,
			1,
			evil.raw,
			await stranger(),
			account.userKey.publicKey
		);
		await expect(
			openVault(
				evil.id,
				{ account: account.id, key, name: evil.name },
				account.userKey
			)
		).rejects.toMatchObject(decrypt);
	});

	it('rejects a pending recovery key from a foreign sender', async () => {
		const { id, record, userKey } = account;
		const pending = await sealTo(
			await stranger(),
			userKey.publicKey,
			utf8(account.recoveryKey),
			aad('wirelock/recovery-pending/v1', id, 1, record.recovery.salt)
		);
		await expect(
			openPending(id, { ...record, pending }, userKey)
		).rejects.toMatchObject(decrypt);
	});

	it('rejects an older pending beside a newer recovery wrap', async () => {
		const { id, record, userKey } = account;
		const renewed = await withNewRecoveryKey(id, record, userKey);
		await expect(
			openPending(
				id,
				{ ...renewed.record, pending: record.pending },
				userKey
			)
		).rejects.toMatchObject(decrypt);
	});
});

describe('untrusted input', () => {
	const format = { code: 'format' };
	const broken = (record: object) => [
		null,
		undefined,
		'record',
		5,
		...Object.keys(record).map((field) => ({ ...record, [field]: 5 })),
	];

	it('rejects a broken account record', async () => {
		const { id, record, userKey } = account;
		const { password } = record;
		for (const bad of [
			null,
			undefined,
			'record',
			5,
			{ ...record, keyId: 5 },
			{ ...record, publicKey: 5 },
		] as unknown as AccountRecord[]) {
			for (const call of [
				() => openAccount(id, bad, 'password', PASSWORD),
				() => withPassword(id, bad, userKey, 'new'),
				() => withNewRecoveryKey(id, bad, userKey),
				() => openPending(id, bad, userKey),
			]) {
				await expect(call()).rejects.toMatchObject(format);
			}
		}
		for (const wrap of [
			null,
			5,
			{ ...password, salt: 5 },
			{ ...password, data: null },
			{ ...password, kdf: 'x' },
		] as never[]) {
			await expect(
				open('password', PASSWORD, { ...record, password: wrap })
			).rejects.toMatchObject(format);
			await expect(
				open('recovery', PASSWORD, { ...record, recovery: wrap })
			).rejects.toMatchObject(format);
		}
		await expect(
			openPending(id, { ...record, pending: 5 as never }, userKey)
		).rejects.toMatchObject(format);
	});

	it.each([undefined, 5, { kdf: 'x' }])(
		'a damaged field does not block the other way in: %o',
		async (damaged) => {
			const { id, record, recoveryKey } = account;
			const bad = damaged as never;

			const noPassword = { ...record, password: bad, pending: bad };
			const recovered = await open('recovery', recoveryKey, noPassword);
			const reset = await withPassword(id, noPassword, recovered!, 'new');
			expect(await open('password', 'new', reset)).not.toBeNull();

			const noRecovery = { ...record, recovery: bad, pending: bad };
			const opened = await open('password', PASSWORD, noRecovery);
			const renewed = await withNewRecoveryKey(id, noRecovery, opened!);
			expect(
				await open('recovery', renewed.recoveryKey, renewed.record)
			).not.toBeNull();
		}
	);

	it('rejects a broken vault or item record', async () => {
		for (const bad of broken(vault.record)) {
			const record = bad as never;
			await expect(
				openVault(vault.id, record, account.userKey)
			).rejects.toMatchObject(format);
			await expect(
				withVaultName(vault.id, record, vault.key, 'x')
			).rejects.toMatchObject(format);
		}
		const item = await sealItem(vault.id, vault.key, 'i', bookmark);
		for (const bad of [...broken(item), { ...item, t: 'x' }]) {
			await expect(
				openItem('i', bad as never, vault.key)
			).rejects.toMatchObject(format);
		}
	});

	it('rejects an empty password', async () => {
		const { id, record, userKey } = account;
		await expect(createAccount('')).rejects.toMatchObject(format);
		await expect(
			withPassword(id, record, userKey, '')
		).rejects.toMatchObject(format);
	});

	it('tells a failing Argon2 from bad KDF values', async () => {
		vi.mocked(argon2id).mockRejectedValueOnce(new RangeError('memory'));
		await expect(open('password', PASSWORD)).rejects.toMatchObject({
			code: 'memory',
		});
	});

	it('rejects a createdAt which is not finite', async () => {
		const stringify = vi
			.spyOn(JSON, 'stringify')
			.mockReturnValueOnce(
				'{"type":"folder","parentId":null,"createdAt":1e999,"name":"x"}'
			);
		const item = await sealItem(vault.id, vault.key, 'i', bookmark);
		stringify.mockRestore();
		await expect(openItem('i', item, vault.key)).rejects.toMatchObject(
			format
		);
	});
});

describe('vaults and items', () => {
	const decrypt = { code: 'decrypt' };

	it('renames a vault', async () => {
		const record = await withVaultName(
			vault.id,
			vault.record,
			vault.key,
			'Work'
		);
		const opened = await openVault(vault.id, record, account.userKey);
		expect(opened.name).toBe('Work');
	});

	it('rejects a wrap moved to another account, kind, vault or item', async () => {
		const { record } = account;
		const other = randomId();
		// user-key: another account, another kind
		expect(await open('password', PASSWORD, record, other)).toBeNull();
		expect(
			await open('recovery', PASSWORD, {
				...record,
				recovery: record.password,
			})
		).toBeNull();
		// recovery-pending
		await expect(
			openPending(other, record, account.userKey)
		).rejects.toMatchObject(decrypt);
		// vault-key, vault-name
		await expect(
			openVault(other, vault.record, account.userKey)
		).rejects.toMatchObject(decrypt);
		const second = await createVault(account.id, account.userKey, 'Two');
		await expect(
			openVault(
				vault.id,
				{ ...vault.record, name: second.record.name },
				account.userKey
			)
		).rejects.toMatchObject(decrypt);
		// item-key, item
		const itemId = randomId();
		const item = await sealItem(vault.id, vault.key, itemId, bookmark);
		await expect(openItem(other, item, vault.key)).rejects.toMatchObject(
			decrypt
		);
		await expect(
			openItem(itemId, { ...item, v: second.id }, vault.key)
		).rejects.toMatchObject(decrypt);
		const twin = await sealItem(vault.id, vault.key, other, bookmark);
		await expect(
			openItem(itemId, { ...item, d: twin.d }, vault.key)
		).rejects.toMatchObject(decrypt);
	});

	const roundTrip = async (content: unknown) => {
		const id = randomId();
		const record = await sealItem(
			vault.id,
			vault.key,
			id,
			content as ItemContent
		);
		return openItem(id, record, vault.key);
	};

	it.each([
		null,
		'bookmark',
		{ ...bookmark, type: 'x' },
		{ ...bookmark, url: undefined },
		{ ...bookmark, parentId: 5 },
		{ ...bookmark, createdAt: '1' },
		{ ...bookmark, tags: [1] },
		{ ...bookmark, keep: false },
		{ ...bookmark, keep: 1 },
		{ type: 'note', parentId: null, createdAt: 1 },
		{ type: 'folder', parentId: null, createdAt: 1 },
		{ type: 'tag', parentId: null, createdAt: 1, name: 'x' },
	])('rejects content of an unknown type or shape: %o', async (content) => {
		await expect(roundTrip(content)).rejects.toMatchObject({
			code: 'format',
		});
	});

	it('opens a bookmark which is kept beside another one', async () => {
		const content = { ...bookmark, keep: true };
		expect(await roundTrip(content)).toEqual(content);
	});

	it('keeps unknown fields of known content', async () => {
		const content = { ...bookmark, later: { a: 1 } };
		expect(await roundTrip(content)).toEqual(content);
	});

	it('uses a new item key and nonce for every save', async () => {
		const id = randomId();
		const a = await sealItem(vault.id, vault.key, id, bookmark);
		const b = await sealItem(vault.id, vault.key, id, bookmark);
		for (const field of ['k', 'd'] as const) {
			expect(a[field].split('.')[2]).not.toBe(b[field].split('.')[2]);
		}
		// The old item key does not open the new content
		await expect(
			openItem(id, { ...a, d: b.d }, vault.key)
		).rejects.toMatchObject(decrypt);
	});
});

describe('backup', () => {
	const content = (): BackupContent => ({
		vaults: [
			{
				id: randomId(),
				name: 'Private',
				items: [
					{ id: randomId(), content: bookmark },
					{ id: randomId(), content: bookmark, t: 5 },
				],
			},
			{ id: randomId(), name: 'Empty', items: [] },
		],
	});
	const text = (file: object) => JSON.stringify(file);

	// A file whose content is not what `sealBackup` would take
	async function sealed(plaintext: string): Promise<BackupFile> {
		const salt = new Uint8Array(16);
		// The least which is allowed, as this derives often
		const kdf = { m: 19456, t: 2, p: 1 };
		const key = await importAesKey(
			await argon2(PASSWORD.normalize('NFC'), salt, kdf)
		);
		return {
			wirelock: 'backup',
			version: 1,
			createdAt: 7,
			kdf,
			salt: toBase64Url(salt),
			data: await seal(
				key,
				utf8(plaintext),
				aad('wirelock/backup/v1', 1, '7')
			),
		};
	}

	it('opens with its password in NFC and NFD, after one derivation each', async () => {
		const saved = content();
		const file = await sealBackup(PASSWORD.normalize('NFD'), saved, 42);
		expect(file).toMatchObject({
			wirelock: 'backup',
			version: 1,
			createdAt: 42,
			kdf: { m: 65536, t: 3, p: 1 },
		});
		expect(Object.keys(file)).toHaveLength(6);
		expect(text(file)).not.toContain('Private');
		const parsed = parseBackup(text(file));
		for (const form of ['NFC', 'NFD']) {
			vi.mocked(argon2id).mockClear();
			expect(await openBackup(parsed, PASSWORD.normalize(form))).toEqual(
				saved
			);
			expect(argon2id).toHaveBeenCalledOnce();
		}
	});

	it('uses a new salt for every backup and the time of now', async () => {
		const before = Date.now();
		const [a, b] = [
			await sealBackup(PASSWORD, { vaults: [] }),
			await sealBackup(PASSWORD, { vaults: [] }),
		];
		expect(a.salt).not.toBe(b.salt);
		expect(a.createdAt).toBeGreaterThanOrEqual(before);
		expect(await openBackup(a, PASSWORD)).toEqual({ vaults: [] });
	});

	it('does not open changed or with another password', async () => {
		const file = await sealBackup(PASSWORD, content());
		const { data, createdAt } = file;
		for (const [changed, password] of [
			[file, 'wrong'],
			[file, ''],
			[{ ...file, createdAt: createdAt + 1 }, PASSWORD],
			[{ ...file, salt: toBase64Url(new Uint8Array(16)) }, PASSWORD],
			...[1, 2, 3, 4, data.length].map(
				(n) => [{ ...file, data: data.slice(0, -n) }, PASSWORD] as const
			),
		] as const)
			await expect(openBackup(changed, password)).rejects.toMatchObject({
				code: 'decrypt',
				message: 'decrypt',
			});
	});

	it('refuses KDF values out of bounds without deriving', async () => {
		const file = await sealBackup(PASSWORD, { vaults: [] });
		vi.mocked(argon2id).mockClear();
		for (const kdf of [
			{ m: 4 * 1024 * 1024, t: 3, p: 1 },
			{ m: 65536, t: 1000, p: 1 },
			{ m: 65536, t: 3, p: 0 },
			{ m: 1024, t: 3, p: 1 },
			{ m: '65536', t: 3, p: 1 },
			{},
		]) {
			const bad = { ...file, kdf: kdf as never };
			expect(() => parseBackup(text(bad))).toThrow(
				expect.objectContaining({ code: 'kdf' })
			);
			await expect(openBackup(bad, PASSWORD)).rejects.toMatchObject({
				code: 'kdf',
			});
		}
		expect(argon2id).not.toHaveBeenCalled();
	});

	it('refuses what is no backup of this version', async () => {
		const file = await sealBackup(PASSWORD, { vaults: [] });
		for (const bad of [
			'',
			'{',
			'null',
			'[]',
			'5',
			text({ ...file, wirelock: undefined }),
			text({ ...file, wirelock: 'other' }),
			text({ ...file, version: 2 }),
			text({ ...file, kdf: null }),
			text({ ...file, salt: 5 }),
			text({ ...file, salt: 'AAAA' }),
			text({ ...file, data: undefined }),
			...['1', -1, 1.5, 1e300, null].map((createdAt) =>
				text({ ...file, createdAt })
			),
		])
			expect(() => parseBackup(bad)).toThrow(
				expect.objectContaining({ code: 'format' })
			);
	});

	it('takes nothing over but the known fields of the file', async () => {
		const file = await sealBackup(PASSWORD, { vaults: [] });
		expect(parseBackup(text({ ...file, more: 1 }))).toEqual(file);
	});

	it('refuses content of another form', async () => {
		const id = randomId();
		const vault = { id, name: 'x', items: [] };
		for (const bad of [
			'no json',
			'null',
			'[]',
			'{}',
			...[
				5,
				[null],
				[{ ...vault, id: 'short' }],
				[{ ...vault, id: 5 }],
				[{ ...vault, name: 5 }],
				[{ ...vault, name: ' ' }],
				[{ ...vault, items: {} }],
				[vault, vault],
			].map((vaults) => text({ vaults })),
		])
			await expect(
				openBackup(await sealed(bad), PASSWORD)
			).rejects.toMatchObject({ code: 'format' });
	});

	it('tells entries which are none', () => {
		const item = { id: randomId(), content: bookmark };
		expect(isBackupItem(item)).toBe(true);
		expect(isBackupItem({ ...item, t: 1.5 })).toBe(true);
		expect(isBackupItem({ ...item, t: 8.64e15 })).toBe(true);
		for (const bad of [
			null,
			5,
			{},
			{ ...item, id: 'a' },
			{ ...item, id: `${randomId()}A` },
			// Not what 16 bytes end with
			{ ...item, id: `${'A'.repeat(21)}B` },
			{ ...item, id: '__proto__' },
			{ ...item, content: null },
			{ ...item, content: { ...bookmark, type: 'other' } },
			{ ...item, content: { ...bookmark, title: 5 } },
			{ ...item, t: '5' },
			{ ...item, t: null },
			{ ...item, t: Infinity },
			// No date
			{ ...item, t: 8.64e15 + 1 },
			{ ...item, t: -1e300 },
		])
			expect(isBackupItem(bad)).toBe(false);
	});
});

it('creates a vault with a given id', async () => {
	const id = randomId();
	const { userKey } = account;
	const made = await createVault(account.id, userKey, 'Back', id);
	expect(made.id).toBe(id);
	expect((await openVault(id, made.record, userKey)).name).toBe('Back');
});
