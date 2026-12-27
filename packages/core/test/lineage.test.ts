import { beforeAll, describe, expect, it } from 'vitest';
import {
	MAX_LINEAGE,
	createOrgKey,
	createSharedVault,
	hashVaultKey,
	openAnchors,
	openLineage,
	sealAnchors,
	sealLineage,
	sealVaultName,
	type Anchors,
	type KeyPair,
	type Lineage,
} from '../src/index.ts';
import { aad } from '../src/aad.ts';
import { utf8 } from '../src/bytes.ts';
import { seal, sealTo } from '../src/envelope.ts';

const VAULT = 'vault-1';
const core = (code: string) => ({ name: 'CoreError', code });
const HASH = 'A'.repeat(43);
const OTHER = 'A'.repeat(42) + 'E';

let key: CryptoKey;
let me: KeyPair;
beforeAll(async () => {
	({ key } = await createSharedVault('x'));
	me = await createOrgKey();
});

describe('the hash of a vault key', () => {
	it('is another one for each vault, version and key', async () => {
		const raw = new Uint8Array(32);
		const all = await Promise.all([
			hashVaultKey(VAULT, 1, raw),
			hashVaultKey('vault-2', 1, raw),
			hashVaultKey(VAULT, 2, raw),
			hashVaultKey(VAULT, 1, new Uint8Array(32).fill(1)),
		]);
		expect(new Set(all).size).toBe(4);
		expect(await hashVaultKey(VAULT, 1, raw)).toBe(all[0]);
		await expect(
			hashVaultKey(VAULT, 1, new Uint8Array(31))
		).rejects.toMatchObject(core('format'));
	});
});

describe('the lineage', () => {
	it('opens for no other vault, version or key', async () => {
		const sealed = await sealLineage(VAULT, 3, key, { 1: HASH, 2: OTHER });
		expect(await openLineage(VAULT, 3, key, sealed)).toEqual({
			...{ 1: HASH, 2: OTHER },
		});
		const { key: other } = await createSharedVault('x');
		const name = await sealVaultName(VAULT, 3, key, '{}');
		for (const call of [
			() => openLineage('vault-2', 3, key, sealed),
			() => openLineage(VAULT, 4, key, sealed),
			() => openLineage(VAULT, 3, other, sealed),
			() => openLineage(VAULT, 3, key, name),
		])
			await expect(call()).rejects.toMatchObject(core('decrypt'));
	});

	it('keeps the newest, within what the server takes', async () => {
		const first = 4_294_967_000;
		const all: Lineage = {};
		for (let n = 0; n < MAX_LINEAGE + 6; n++)
			Reflect.set(all, first + n, HASH);
		const version = first + MAX_LINEAGE + 6;
		const sealed = await sealLineage(VAULT, version, key, all);
		expect(sealed.length).toBeLessThanOrEqual(5120);
		const versions = Object.keys(
			await openLineage(VAULT, version, key, sealed)
		).map(Number);
		expect(versions).toHaveLength(MAX_LINEAGE);
		expect(Math.min(...versions)).toBe(first + 6);
	});

	it('is refused in another form', async () => {
		const wrong = [
			...[null, [], 'x', { 1: 'short' }, { 1: 5 }, { x: HASH }],
			...[{ 0: HASH }, { '01': HASH }, { 3: HASH }, { 4: HASH }],
			{ 4294967296: HASH },
			Object.fromEntries(
				Array.from({ length: MAX_LINEAGE + 1 }, (_, n) => [n + 1, HASH])
			),
		];
		for (const value of wrong) {
			// All versions below, but for the few which test just that
			const version = Object.keys(value ?? {}).length > 1 ? 100 : 3;
			const sealed = await seal(
				key,
				utf8(JSON.stringify(value)),
				aad('wirelock/vault-lineage/v1', VAULT, version)
			);
			await expect(
				openLineage(VAULT, version, key, sealed),
				JSON.stringify(value)
			).rejects.toMatchObject(core('format'));
		}
		await expect(
			sealLineage(VAULT, 3, key, { 3: HASH })
		).rejects.toMatchObject(core('format'));
	});
});

describe('the anchors', () => {
	const anchors: Anchors = {
		[VAULT]: { version: 2, hash: OTHER, lineage: { 1: HASH } },
	};

	it('open for the same person, organisation and key only', async () => {
		const sealed = await sealAnchors('user', 'org', anchors, me);
		expect(await openAnchors('user', 'org', sealed, me)).toEqual(anchors);
		const other = await createOrgKey();
		for (const call of [
			() => openAnchors('other', 'org', sealed, me),
			() => openAnchors('user', 'other', sealed, me),
			() => openAnchors('user', 'org', sealed, other),
		])
			await expect(call()).rejects.toMatchObject(core('decrypt'));
	});

	it('keep the name of a vault, if there is one', async () => {
		const named = { [VAULT]: { ...anchors[VAULT]!, name: 'Team' } };
		const sealed = await sealAnchors('user', 'org', named, me);
		expect(await openAnchors('user', 'org', sealed, me)).toEqual(named);
	});

	it('keep who has lost the access, if there is somebody', async () => {
		const withdrawn = ['member:a', 'team:b'];
		const list = { [VAULT]: { ...anchors[VAULT]!, withdrawn } };
		const sealed = await sealAnchors('user', 'org', list, me);
		expect(await openAnchors('user', 'org', sealed, me)).toEqual(list);
	});

	it('are refused in another form', async () => {
		const good = anchors[VAULT]!;
		for (const value of [
			...[null, [], { [VAULT]: null }],
			{ [VAULT]: { ...good, version: 0 } },
			{ [VAULT]: { ...good, hash: 'x' } },
			{ [VAULT]: { ...good, name: 1 } },
			{ [VAULT]: { ...good, withdrawn: 'member:a' } },
			{ [VAULT]: { ...good, withdrawn: [1] } },
			{ [VAULT]: { ...good, lineage: { 2: HASH } } },
		]) {
			const sealed = await sealTo(
				...([me, me.publicKey, utf8(JSON.stringify(value))] as const),
				aad('wirelock/vault-anchors/v1', 'user', 'org')
			);
			await expect(
				openAnchors('user', 'org', sealed, me)
			).rejects.toMatchObject(core('format'));
		}
	});
});
