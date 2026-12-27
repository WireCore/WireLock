import { createPrivateKey } from 'node:crypto';
import { importUserKey, proofTag } from '@wirelock/core';
import { beforeEach, describe, expect, it } from 'vitest';
import {
	importAesKey,
	openWith,
	open,
} from '../../../packages/core/src/envelope.ts';
import { checkKdf } from '../../../packages/core/src/kdf.ts';
import vectors from '../../../packages/core/test/vectors/vectors.json' with { type: 'json' };
import prisma from '../src/database.js';
import { accountRecord, vault, wrap } from '../src/lib/format.js';
import * as proofs from '../src/services/KeyProofService.js';
import { ageSessions, bearerOf, signIn, signUp } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { inject } from './helpers/http.js';

type Headers = Record<string, string>;

const { record } = vectors.account;
const ACCOUNT = vectors.account.id;
const VAULT = {
	id: vectors.vault.id,
	key: vectors.vault.record.key,
	name: vectors.vault.record.name,
};
const KEYS = { accountId: ACCOUNT, record, vaults: [VAULT] };
/// Ids that differ from the ones above.
const id = (char: string) => char.repeat(21) + 'A';
/// A password wrap that differs from the stored one.
const NEW = { ...record.password, salt: record.recovery.salt };
const MINUTE = 60_000;

let me: Headers;
beforeEach(async () => {
	await resetDb();
	me = bearerOf(await signUp());
});

const call = (
	method: 'GET' | 'POST' | 'PUT' | 'DELETE',
	path = '',
	payload?: object,
	headers = me
) => inject({ method, url: `/api/v1/keys/me${path}`, payload, headers });

const post = (payload: object = KEYS, headers = me) =>
	call('POST', '', payload, headers);
const put = (payload: object, headers = me) =>
	call('PUT', '', payload, headers);
const get = async (headers = me) =>
	(await call('GET', '', undefined, headers)).json<{
		accountId: string;
		record: typeof record;
		revision: number;
	}>();

async function expectCode(
	response: ReturnType<typeof call>,
	status: number,
	code: string
) {
	const res = await response;
	expect([res.statusCode, res.json()]).toEqual([status, { code }]);
}

interface Challenge {
	id: string;
	serverPublicKey: string;
	nonce: string;
}

/// A new challenge with the right answer to it.
async function answered(headers = me) {
	const res = await call('POST', '/proof/challenge', undefined, headers);
	expect(res.statusCode).toBe(201);
	const challenge = res.json<Challenge>();
	const userKey = await importUserKey(
		vectors.account.privateKey,
		record.publicKey
	);
	const { serverPublicKey, nonce } = challenge;
	const tag = await proofTag(userKey, serverPublicKey, nonce);
	return { challenge, answer: { id: challenge.id, tag } };
}

/// Above the clock, so that every change adds 1.
const FIRST = 2_000_000_000;
const setRevision = (revision = FIRST) =>
	prisma.userKeys.updateMany({ data: { revision } });

/// Since 2026-01-01
const seconds = () => Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 1000);

const answer = (payload: object, headers = me) =>
	call('POST', '/proof', payload, headers);

async function prove(headers = me) {
	const res = await answer((await answered(headers)).answer, headers);
	expect(res.statusCode).toBe(204);
}

const count = async () => ({
	keys: await prisma.userKeys.count(),
	vaults: await prisma.vault.count(),
	items: await prisma.item.count(),
	challenges: await prisma.keyChallenge.count(),
	proofs: await prisma.sessionKeyProof.count(),
});

it('needs a session everywhere', async () => {
	for (const [method, path] of [
		['GET', ''],
		['POST', ''],
		['PUT', ''],
		['DELETE', ''],
		['PUT', '/pending'],
		['POST', '/proof/challenge'],
		['POST', '/proof'],
	] as const) {
		const payload = method === 'PUT' ? {} : undefined;
		await expectCode(call(method, path, payload, {}), 401, 'A-UA');
	}
});

describe('POST keys/me', () => {
	it('creates the keys and the vault, without a fresh session', async () => {
		await expectCode(call('GET'), 404, 'K-NF');
		await ageSessions(60);
		const res = await post();
		const { revision } = await get();
		expect([res.statusCode, res.json()]).toEqual([201, { revision }]);
		expect(await get()).toEqual({
			accountId: ACCOUNT,
			record,
			revision: expect.any(Number) as number,
		});
		expect(await prisma.vault.findMany()).toEqual([
			{
				...VAULT,
				userId: expect.any(String) as string,
				organizationId: null,
				userKeyId: 1,
				keyVersion: 1,
				keyStale: false,
				exposedAt: null,
				lineage: null,
				revision: (await get()).revision,
				seq: 1,
				epoch: expect.stringMatching(/^[\w-]{22}$/) as string,
			},
		]);
	});

	it('gives every vault an epoch of its own', async () => {
		const vaults = [VAULT, { ...VAULT, id: id('b') }];
		expect((await post({ ...KEYS, vaults })).statusCode).toBe(201);
		const stored = await prisma.vault.findMany();
		expect(new Set(stored.map(({ epoch }) => epoch)).size).toBe(2);
	});

	it('starts at the seconds since 2026, above any earlier life', async () => {
		const before = seconds();
		await post();
		const { revision } = await get();
		expect(revision).toBeGreaterThanOrEqual(before);
		expect(revision).toBeLessThanOrEqual(seconds());
	});

	it('leaves out a pending recovery key that is not there', async () => {
		const { pending, ...rest } = record;
		expect(pending).toBeDefined();
		await post({ ...KEYS, record: rest });
		expect((await get()).record).toEqual(rest);
	});

	it('refuses a second time and changes nothing', async () => {
		await post();
		const other = {
			accountId: id('b'),
			record: { ...record, password: NEW },
			vaults: [{ ...VAULT, id: id('b') }],
		};
		await expectCode(post(other), 409, 'K-EX');
		expect(await get()).toMatchObject({ accountId: ACCOUNT, record });
		expect(await prisma.vault.count()).toBe(1);
	});

	it('creates one account of several at the same time', async () => {
		const all = await Promise.all(
			['b', 'c', 'd', 'e'].map((char) =>
				post({
					...KEYS,
					accountId: id(char),
					vaults: [{ ...VAULT, id: id(char) }],
				})
			)
		);
		expect(all.map((res) => res.statusCode).sort()).toEqual([
			201, 409, 409, 409,
		]);
		const { accountId } = await get();
		expect((await prisma.vault.findMany()).map((v) => v.id)).toEqual([
			accountId,
		]);
	});

	it("creates nothing beside another user's vault id and does not name it", async () => {
		await post();
		const other = bearerOf(await signUp('b@example.com'));
		const vaults = [{ ...VAULT, id: id('b') }, VAULT];
		const taken = await post({ ...KEYS, vaults }, other);
		const twice = await post(
			{ ...KEYS, vaults: [vaults[0], vaults[0]] },
			other
		);
		expect(taken.statusCode).toBe(400);
		expect(taken.json()).toEqual({ code: 'V-IP' });
		expect([twice.statusCode, twice.body]).toEqual([400, taken.body]);
		expect(await count()).toMatchObject({ keys: 1, vaults: 1 });
		await expectCode(call('GET', '', undefined, other), 404, 'K-NF');
		// Who has keys learns nothing about the vault either
		await post({ ...KEYS, vaults: [vaults[0]] }, other);
		await expectCode(post(KEYS, other), 409, 'K-EX');
	});

	it.each([
		['a short account id', { ...KEYS, accountId: 'a' }],
		['no vault', { ...KEYS, vaults: [] }],
		['201 vaults', { ...KEYS, vaults: Array(201).fill(VAULT) }],
		['another field', { ...KEYS, password: 'x' }],
		['a plain vault name', { ...KEYS, vaults: [{ ...VAULT, name: 'Me' }] }],
		[
			'a key which is not for the user key',
			{ ...KEYS, vaults: [{ ...VAULT, key: VAULT.name }] },
		],
		['a huge name', { ...KEYS, vaults: [{ ...VAULT, name: long() }] }],
		...Object.entries({
			// The database has no place for it
			keyId: 2 ** 31,
			publicKey: 'AAAA',
			password: { ...record.password, salt: 'AAAA' },
			recovery: { ...record.recovery, data: 'secret' },
			pending: vectors.account.recoveryKey,
			title: 'x',
		}).map(([field, value]) => [
			`a record with a wrong ${field}`,
			{ ...KEYS, record: { ...record, [field]: value } },
		]),
	] as [string, object][])('refuses %s', async (_, payload) => {
		await expectCode(post(payload), 400, 'V-IP');
		expect(await count()).toMatchObject({ keys: 0, vaults: 0 });
	});
});

function long() {
	return VAULT.name + 'A'.repeat(70_000);
}

it('takes the KDF values that the core takes', () => {
	const { kdf } = record.password;
	for (const bad of [
		{},
		{ m: 19455 },
		{ m: 19456 },
		{ m: 262144 },
		{ m: 262145 },
		{ m: 65536.5 },
		{ m: '65536' as unknown as number },
		{ t: 1 },
		{ t: 2 },
		{ t: 10 },
		{ t: 11 },
		{ p: 0 },
		{ p: 1 },
		{ p: 8 },
		{ p: 9 },
	]) {
		const params = { ...kdf, ...bad };
		let fits = true;
		try {
			checkKdf(params);
		} catch {
			fits = false;
		}
		const { success } = wrap.safeParse({ ...record.password, kdf: params });
		expect(success, JSON.stringify(bad)).toBe(fits);
	}
});

describe('envelopes', () => {
	const IV = 'A'.repeat(16);
	const TAG = 'A'.repeat(22);
	const sym = `wl1.a256gcm.${IV}.${TAG}`;
	const pub = `wl1.x25519a-hkdf-a256gcm.${record.publicKey}.${IV}.${TAG}`;
	/// Whether the core gets as far as decrypting
	const readable = (opening: Promise<unknown>) =>
		opening.then(
			() => true,
			(error: Error) => error.message !== 'format'
		);

	it('are read as strictly as the core reads them', async () => {
		const key = await importAesKey(new Uint8Array(32));
		const userKey = await importUserKey(
			vectors.account.privateKey,
			record.publicKey
		);
		const none = new Uint8Array();
		let good = 0;
		for (const text of [sym, pub]) {
			for (const variant of [
				text,
				`${text}AA`,
				`${text}A`,
				`${text}AAA`,
				// Unused bits that are not zero
				`${text.slice(0, -1)}B`,
				text.slice(0, -1),
				text.slice(0, -2),
				`${text}==`,
				`${text}.`,
				`${text}.${TAG}`,
				`${text} `,
				`${text}\n`,
				` ${text}`,
				text.replace('wl1', 'wl2'),
				text.replace('a256gcm', 'A256GCM'),
				text.replace(IV, 'A'.repeat(15)),
				text.replace(IV, 'A'.repeat(18)),
				text.replace(IV, ''),
				text.replace(IV, `${'A'.repeat(15)}+`),
				text.replace(IV, `${'A'.repeat(15)}/`),
				text.replace(IV, `${'A'.repeat(15)}_`),
				text.replace(IV, `${'A'.repeat(15)}é`),
				text.replace(record.publicKey, record.publicKey.slice(1)),
				text.replace(record.publicKey, `${record.publicKey}A`),
				text.replace(record.publicKey, 'B'.repeat(43)),
				'',
				'...',
			]) {
				const asName = await readable(open(key, variant, none));
				const asKey = await readable(
					openWith(userKey, record.publicKey, variant, none)
				);
				const { name, key: vaultKey } = vault.shape;
				expect(
					[
						name.safeParse(variant).success,
						vaultKey.safeParse(variant).success,
						accountRecord.shape.pending.safeParse(variant).success,
					],
					variant
				).toEqual([asName, asKey, asKey]);
				if (asName || asKey) good++;
			}
		}
		expect(good).toBeGreaterThan(4);
	});

	it('hold exactly a private key in a wrap', () => {
		const fits = (length: number) =>
			wrap.safeParse({
				...record.password,
				data: `wl1.a256gcm.${IV}.${Buffer.alloc(length).toString('base64url')}`,
			}).success;
		expect([63, 64, 65, 16].map(fits)).toEqual([false, true, false, false]);
		expect(wrap.safeParse(record.recovery).success).toBe(true);
	});
});

describe('proof of possession', () => {
	beforeEach(async () => {
		await post();
	});

	it('computes the tag of the test vector', () => {
		const { serverPrivateKey, serverPublicKey, nonce, tag } = vectors.proof;
		const bytes = (text: string) => Buffer.from(text, 'base64url');
		const privateKey = createPrivateKey({
			key: bytes(serverPrivateKey),
			format: 'der',
			type: 'pkcs8',
		});
		expect(
			proofs
				.proofTag(
					privateKey,
					bytes(record.publicKey),
					bytes(serverPublicKey),
					bytes(nonce)
				)
				.toString('base64url')
		).toBe(tag);
	});

	it('stores only the hash of the tag', async () => {
		const { challenge, answer: right } = await answered();
		expect(Object.keys(challenge).sort()).toEqual([
			'id',
			'nonce',
			'serverPublicKey',
		]);
		const stored = await prisma.keyChallenge.findFirstOrThrow();
		const hash = await crypto.subtle.digest(
			'SHA-256',
			Buffer.from(right.tag, 'base64url')
		);
		expect(Buffer.from(stored.tagHash)).toEqual(Buffer.from(hash));
		expect(Object.keys(stored).sort()).toEqual([
			'expiresAt',
			'id',
			'keyId',
			'sessionId',
			'tagHash',
		]);
	});

	it('accepts the right answer once', async () => {
		const { answer: right } = await answered();
		const all = await Promise.all([answer(right), answer(right)]);
		expect(all.map((res) => res.statusCode).sort()).toEqual([204, 403]);
		await expectCode(answer(right), 403, 'K-PF');
	});

	it('uses the challenge up with a wrong answer', async () => {
		const { answer: right } = await answered();
		const tag = (await answered()).answer.tag;
		await expectCode(answer({ ...right, tag }), 403, 'K-PF');
		await expectCode(answer(right), 403, 'K-PF');
		expect((await count()).proofs).toBe(0);
	});

	it('leaves the challenge alone when another session tries it', async () => {
		const { answer: right } = await answered();
		await expectCode(answer(right, bearerOf(await signIn())), 403, 'K-PF');
		expect((await answer(right)).statusCode).toBe(204);
	});

	it('expires after 2 minutes', async () => {
		const { answer: right } = await answered();
		const { expiresAt } = await prisma.keyChallenge.findFirstOrThrow();
		const left = expiresAt.getTime() - Date.now();
		expect(left).toBeGreaterThan(1.9 * MINUTE);
		expect(left).toBeLessThanOrEqual(2 * MINUTE);
		const past = { expiresAt: new Date(Date.now() - 1) };
		await prisma.keyChallenge.updateMany({ data: past });
		await expectCode(answer(right), 403, 'K-PF');
		// The next challenge clears what has expired
		await answered();
		await prisma.keyChallenge.updateMany({ data: past });
		await answered();
		expect((await count()).challenges).toBe(1);
	});

	it.each([
		['u = 0', '00'.repeat(32)],
		['u = 1', '01' + '00'.repeat(31)],
		[
			'order 8',
			'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
		],
	])('refuses a public key of low order: %s', async (_, hex) => {
		await prisma.userKeys.updateMany({
			data: { publicKey: Buffer.from(hex, 'hex').toString('base64url') },
		});
		await expectCode(call('POST', '/proof/challenge'), 403, 'K-PF');
		expect((await count()).challenges).toBe(0);
	});

	it('needs keys', async () => {
		await call('DELETE');
		await expectCode(call('POST', '/proof/challenge'), 404, 'K-NF');
	});

	it('refuses an answer of another form', async () => {
		const { answer: right } = await answered();
		for (const bad of [
			{ ...right, tag: 'AAAA' },
			{ ...right, id: 1 },
			{ ...right, more: 1 },
		]) {
			await expectCode(answer(bad), 400, 'V-IP');
		}
		expect((await answer(right)).statusCode).toBe(204);
	});
});

describe('PUT keys/me', () => {
	const change = { password: NEW };
	beforeEach(async () => {
		await post();
		await setRevision();
	});

	it('changes only the parts it names', async () => {
		await prove();
		const res = await put({ revision: FIRST, change });
		expect([res.statusCode, res.json()]).toEqual([
			200,
			{ revision: FIRST + 1 },
		]);
		expect(await get()).toEqual({
			accountId: ACCOUNT,
			record: { ...record, password: NEW },
			revision: FIRST + 1,
		});
		await prove();
		const recovery = record.password;
		await put({
			revision: FIRST + 1,
			change: { password: record.password, recovery },
		});
		// The old pending key belongs to the old recovery wrap
		const { pending, ...rest } = record;
		expect((await get()).record).toEqual({ ...rest, recovery });
		await prove();
		await put({
			revision: FIRST + 2,
			change: { recovery: record.recovery, pending },
		});
		expect(await get()).toMatchObject({ record, revision: FIRST + 3 });
	});

	it('continues at the clock, above what devices saw before a restore', async () => {
		const before = seconds();
		await setRevision(5);
		await prove();
		const { revision } = (await put({ revision: 5, change })).json<{
			revision: number;
		}>();
		expect(revision).toBeGreaterThanOrEqual(before);
		expect(revision).toBeLessThanOrEqual(seconds());
		expect((await get()).revision).toBe(revision);
		const pending = { revision, pending: null };
		const cleared = await call('PUT', '/pending', pending);
		expect(cleared.json<{ revision: number }>().revision).toBeGreaterThan(
			revision
		);
	});

	it('needs a fresh session', async () => {
		await prove();
		await ageSessions(10);
		await expectCode(put({ revision: FIRST, change }), 403, 'A-RA');
	});

	it('needs a proof of its own session', async () => {
		await expectCode(put({ revision: FIRST, change }), 403, 'K-PR');
		await prove(bearerOf(await signIn()));
		await expectCode(put({ revision: FIRST, change }), 403, 'K-PR');
		expect((await get()).revision).toBe(FIRST);
	});

	it('takes a proof for 2 minutes', async () => {
		const age = (ms: number) =>
			prisma.sessionKeyProof.updateMany({
				data: { verifiedAt: new Date(Date.now() - ms) },
			});
		await prove();
		await age(2 * MINUTE);
		await expectCode(put({ revision: FIRST, change }), 403, 'K-PR');
		// A new one replaces it
		await prove();
		await age(1.9 * MINUTE);
		expect((await put({ revision: FIRST, change })).statusCode).toBe(200);
	});

	it('uses the proof up with the change, not with a refusal', async () => {
		await prove();
		await expectCode(put({ revision: FIRST + 1, change }), 409, 'S-CF');
		await expectCode(put({ revision: FIRST, change: {} }), 400, 'V-IP');
		expect((await put({ revision: FIRST, change })).statusCode).toBe(200);
		await expectCode(put({ revision: FIRST + 1, change }), 403, 'K-PR');
		expect((await get()).revision).toBe(FIRST + 1);
	});

	it('lets one of several changes at the same time through', async () => {
		const devices = [me];
		for (let i = 0; i < 3; i++) devices.push(bearerOf(await signIn()));
		for (const device of devices) await prove(device);
		const all = await Promise.all(
			devices.map((device) => put({ revision: FIRST, change }, device))
		);
		expect(all.map((res) => res.statusCode).sort()).toEqual([
			200, 409, 409, 409,
		]);
		expect((await get()).revision).toBe(FIRST + 1);
		expect((await count()).proofs).toBe(3);
	});

	it('uses one proof for one of two changes at the same time', async () => {
		await prove();
		const all = await Promise.all([
			put({ revision: FIRST, change }),
			put({ revision: FIRST, change }),
		]);
		expect(all.map((res) => res.statusCode).sort()).toEqual([200, 403]);
	});

	it.each([
		['the public key', { ...change, publicKey: record.publicKey }],
		['the account id', { ...change, accountId: ACCOUNT }],
		['the key id', { ...change, keyId: 1 }],
		['only the pending key', { pending: record.pending }],
		['pending without recovery', { ...change, pending: record.pending }],
		[
			'too much memory',
			{ password: { ...NEW, kdf: { m: 262145, t: 3, p: 1 } } },
		],
		['no KDF', { password: { salt: NEW.salt, data: NEW.data } }],
	])('does not accept %s', async (_, bad) => {
		await prove();
		await expectCode(put({ revision: FIRST, change: bad }), 400, 'V-IP');
		await expectCode(
			put({ revision: FIRST, change, accountId: id('b') }),
			400,
			'V-IP'
		);
		expect(await get()).toEqual({
			accountId: ACCOUNT,
			record,
			revision: FIRST,
		});
	});
});

describe('PUT keys/me/pending', () => {
	const clear = (payload: object = { revision: FIRST, pending: null }) =>
		call('PUT', '/pending', payload);

	it('only clears the pending key, without a fresh session or a proof', async () => {
		await expectCode(clear(), 404, 'K-NF');
		await post();
		await setRevision();
		await ageSessions(60);
		await expectCode(
			clear({ revision: FIRST + 1, pending: null }),
			409,
			'S-CF'
		);
		for (const bad of [
			{ revision: FIRST, pending: record.pending },
			{ revision: FIRST },
			{ revision: FIRST, pending: null, password: NEW },
		]) {
			await expectCode(clear(bad), 400, 'V-IP');
		}
		expect(await get()).toMatchObject({ record, revision: FIRST });
		const res = await clear();
		expect([res.statusCode, res.json()]).toEqual([
			200,
			{ revision: FIRST + 1 },
		]);
		const { pending, ...rest } = record;
		expect(pending).toBeDefined();
		expect((await get()).record).toEqual(rest);
	});
});

describe('DELETE keys/me', () => {
	beforeEach(async () => {
		await post();
	});

	it('needs a fresh session', async () => {
		await ageSessions(10);
		await expectCode(call('DELETE'), 403, 'A-RA');
		expect((await count()).keys).toBe(1);
	});

	it('removes everything of this account only and remembers it', async () => {
		const other = bearerOf(await signUp('b@example.com'));
		const vaults = [{ ...VAULT, id: id('b') }];
		await post({ ...KEYS, vaults }, other);
		const { userId } = await prisma.vault.findUniqueOrThrow({
			where: { id: VAULT.id },
		});
		await prisma.vault.create({
			data: { id: id('c'), userId, epoch: id('c') },
		});
		for (const vaultId of [VAULT.id, id('b')]) {
			await prisma.item.create({
				data: { id: vaultId, vaultId, seq: 1 },
			});
		}
		for (const headers of [me, bearerOf(await signIn()), other]) {
			await prove(headers);
			await answered(headers);
		}
		expect(await count()).toEqual({
			keys: 2,
			vaults: 3,
			items: 2,
			challenges: 3,
			proofs: 3,
		});

		const res = await call('DELETE');
		expect([res.statusCode, res.body]).toEqual([204, '']);
		expect(await count()).toEqual({
			keys: 1,
			vaults: 1,
			items: 1,
			challenges: 1,
			proofs: 1,
		});
		expect((await get(other)).accountId).toBe(ACCOUNT);
		expect(await prisma.resetAccount.findMany()).toEqual([
			{ userId, accountId: ACCOUNT },
		]);
		await expectCode(call('GET'), 404, 'K-NF');
		await expectCode(call('DELETE'), 404, 'K-NF');
	});

	it('removes nothing if anything has changed since the client looked', async () => {
		const { userId, seq, epoch } = await prisma.vault.findUniqueOrThrow({
			where: { id: VAULT.id },
		});
		const { revision } = await get();
		const vaults = { [VAULT.id]: { seq, epoch } };
		const remove = (body: object) => call('DELETE', '', body);
		await expectCode(remove({ revision }), 400, 'V-IP');
		for (const seen of [
			{ revision: revision - 1, vaults },
			{ revision, vaults: {} },
			{ revision, vaults: { [VAULT.id]: { seq: seq - 1, epoch } } },
			{ revision, vaults: { [VAULT.id]: { seq, epoch: id('x') } } },
			{ revision, vaults: { ...vaults, [id('b')]: { seq, epoch } } },
		])
			await expectCode(remove(seen), 409, 'S-CF');
		expect(await count()).toMatchObject({ keys: 1, vaults: 1 });
		expect(await prisma.resetAccount.count()).toBe(0);

		// One which is deleted is none
		await prisma.vault.create({
			data: { id: id('c'), userId, epoch: id('c') },
		});
		expect((await remove({ revision, vaults })).statusCode).toBe(204);
		expect(await count()).toMatchObject({ keys: 0, vaults: 0 });
		await expectCode(remove({ revision, vaults }), 404, 'K-NF');
	});

	it('allows new keys afterwards', async () => {
		await call('DELETE');
		expect((await post({ ...KEYS, accountId: id('b') })).statusCode).toBe(
			201
		);
		expect(await prisma.resetAccount.count()).toBe(1);
		await call('DELETE');
		expect(await prisma.resetAccount.count()).toBe(2);
	});

	it('brings a deleted account back only with `again`', async () => {
		await call('DELETE');
		await expectCode(post(), 409, 'K-RS');
		await expectCode(post({ ...KEYS, again: false }), 400, 'V-IP');
		expect(await count()).toMatchObject({ keys: 0, vaults: 0 });
		expect(await prisma.resetAccount.count()).toBe(1);
		expect((await post({ ...KEYS, again: true })).statusCode).toBe(201);
		expect(await prisma.resetAccount.count()).toBe(0);
		expect((await call('DELETE')).statusCode).toBe(204);
	});
});

it('serves many accounts at the same time', async () => {
	const users = Array.from({ length: 8 }, (_, i) => `user ${i}`);
	const expiresAt = new Date(Date.now() + MINUTE);
	await prisma.user.createMany({
		data: users.map((user) => ({ id: user, name: '', email: user })),
	});
	await prisma.session.createMany({
		data: users.map((user) => ({
			id: user,
			token: user,
			userId: user,
			expiresAt,
		})),
	});
	const keys = await import('../src/services/KeyService.js');
	const { pending, ...wraps } = record;
	const userKey = await importUserKey(
		vectors.account.privateKey,
		record.publicKey
	);
	await Promise.all(
		users.map(async (user, i) => {
			const accountId = id(String(i));
			for (let round = 1; round <= 5; round++) {
				await keys.create(user, {
					accountId,
					again: true,
					record: { ...wraps, keyId: 1, pending },
					vaults: [{ ...VAULT, id: accountId }],
				});
				const challenge = await proofs.createChallenge(user, user);
				const { serverPublicKey, nonce } = challenge;
				const tag = await proofTag(userKey, serverPublicKey, nonce);
				await proofs.verify(user, user, challenge.id, tag);
				const { revision } = await keys.get(user);
				await keys.change(user, user, revision, { password: NEW });
				await keys.remove(user);
			}
		})
	);
	expect(await count()).toMatchObject({ keys: 0, vaults: 0 });
});
