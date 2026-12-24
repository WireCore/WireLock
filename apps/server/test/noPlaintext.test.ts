import { createAccount, createVault, randomId, sealItem } from '@wirelock/core';
import { expect, it } from 'vitest';
import prisma from '../src/database.js';
import { buildApp } from '../src/server.js';
import { bearerOf, signUp } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';

/// Every row of every table as text, binary columns also as they are.
async function dump() {
	const tables = await prisma.$queryRaw<{ name: string }[]>`
		SELECT TABLE_NAME AS name FROM information_schema.TABLES
		WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'`;
	const rows: unknown[] = [];
	for (const { name } of tables) {
		rows.push(
			...(await prisma.$queryRawUnsafe<unknown[]>(
				`SELECT * FROM \`${name}\``
			))
		);
	}
	return JSON.stringify(rows, (_, value: unknown) =>
		value instanceof Uint8Array
			? Buffer.from(value).toString('latin1')
			: typeof value === 'bigint'
				? String(value)
				: value
	);
}

it('stores and logs nothing that a user has typed', async () => {
	await resetDb();
	const headers = bearerOf(await signUp());
	const lines: string[] = [];
	const app = await buildApp({ log: { write: (l) => lines.push(l) } });
	const call = async (path: string, payload: object) => {
		const url = `/api/v1/${path}`;
		const res = await app.inject({ method: 'POST', url, headers, payload });
		expect(res.statusCode).toBeLessThan(300);
		return res;
	};

	const password = 'my-master-password';
	const {
		id: accountId,
		record,
		userKey,
		recoveryKey,
	} = await createAccount(password);
	const one = await createVault(accountId, userKey, 'vault-name-1');
	const two = await createVault(accountId, userKey, 'vault-name-2');
	const wire = ({ id, record: { key, name } }: typeof one) => ({
		id,
		key,
		name,
	});
	await call('keys/me', { accountId, record, vaults: [wire(one)] });

	const base = { parentId: null, createdAt: 1_766_600_000_000 };
	const contents = [
		{ ...base, type: 'folder', name: 'folder-name' },
		{ ...base, type: 'tag', name: 'tag-name', color: 'purple' },
		{
			...base,
			type: 'bookmark',
			title: 'bookmark-title',
			url: 'https://bookmark-address.example/path',
			note: 'bookmark-note',
		},
		{ ...base, type: 'note', title: 'note-title', content: 'note-text' },
	] as const;
	const changes = await Promise.all(
		contents.map(async (content) => {
			const id = randomId();
			const sealed = await sealItem(two.id, two.key, id, content);
			return { kind: 'item', id, revision: 0, t: null, ...sealed };
		})
	);
	const vault = { kind: 'vault', revision: 0, ...wire(two) };
	const res = await call('changes', {
		epochs: {},
		changes: [vault, ...changes],
	});
	const { results } = res.json<{ results: { ok: boolean }[] }>();
	expect(results.map((r) => r.ok)).toEqual(Array(5).fill(true));
	await call('sync', { accountId, keys: 0, vaults: {} });

	const secrets = [
		password,
		recoveryKey,
		recoveryKey.replaceAll('-', ''),
		'vault-name',
		'folder-name',
		'tag-name',
		'purple',
		'bookmark',
		'note-title',
		'note-text',
		'parentId',
		'1766600000000',
	];
	const database = await dump();
	const log = lines.join('');
	// It does see what is there
	expect(database).toContain(changes[3]!.d);
	expect(log).toContain('/api/v1/changes');
	for (const secret of secrets) {
		for (const text of [
			secret,
			Buffer.from(secret).toString('hex'),
			// Without the ends, which depend on what is beside it
			...[0, 1, 2].map((i) =>
				Buffer.from(' '.repeat(i) + secret)
					.toString('base64url')
					.slice(4, -4)
			),
		].filter((part) => part.length >= 6)) {
			expect(database.includes(text), secret).toBe(false);
			expect(log.includes(text), secret).toBe(false);
		}
	}
	for (const id of [accountId, one.id, two.id, ...changes.map((c) => c.id)]) {
		expect(log).not.toContain(id);
	}
}, 30_000);
