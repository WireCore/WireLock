import { argon2id } from 'hash-wasm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
	createAccount,
	createVault,
	exportUserKey,
	importUserKey,
	normalizeRecoveryKey,
	openAccount,
	openItem,
	openPending,
	openVault,
	randomId,
	sealItem,
	withNewRecoveryKey,
	withPassword,
	withVaultName,
	type ItemContent,
} from '../src/index.ts';
import { toBase64Url } from '../src/bytes.ts';
import { openWith } from '../src/envelope.ts';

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
		{ t: 11 },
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
	const asym = ['wl1', 'x25519-hkdf-a256gcm', b64(32), b64(12), b64(48)];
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
	});

	it.each([
		['algorithm', swap(asym, 1, 'a256gcm')],
		['epk length', swap(asym, 2, b64(31))],
		['nonce length', swap(asym, 3, b64(11))],
	])('rejects malformed wraps: %s', async (_, envelope) => {
		await expect(
			openWith(account.userKey, envelope, new Uint8Array())
		).rejects.toMatchObject({ code: 'format' });
	});

	it('rejects an all-zero shared secret', async () => {
		await expect(
			openWith(account.userKey, asym.join('.'), new Uint8Array())
		).rejects.toMatchObject({ code: 'key' });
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
		{ type: 'note', parentId: null, createdAt: 1 },
		{ type: 'folder', parentId: null, createdAt: 1 },
		{ type: 'tag', parentId: null, createdAt: 1, name: 'x' },
	])('rejects content of an unknown type or shape: %o', async (content) => {
		await expect(roundTrip(content)).rejects.toMatchObject({
			code: 'format',
		});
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
