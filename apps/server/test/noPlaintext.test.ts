import { createAccount, createVault, randomId, sealItem } from '@wirelock/core';
import { expect, it, vi } from 'vitest';

/// The server in the given mode, and someone who is signed in.
async function start(mode: string) {
	vi.resetModules();
	const cloud =
		mode === 'wirecloud'
			? (await import('./helpers/cloudEnv.js')).cloud
			: undefined;
	const { buildApp } = await import('../src/server.js');
	const { dump, resetDb } = await import('./helpers/db.js');
	const { bearerOf, signUp } = await import('./helpers/auth.js');
	await resetDb();
	if (!cloud) return { dump, buildApp, headers: bearerOf(await signUp()) };
	const way = await import('./helpers/cloudSignIn.js');
	const { code } = await way.throughWindow(way.person());
	const headers = bearerOf(await way.redeem(code));
	await cloud.stop();
	return { dump, buildApp, headers };
}

async function check(mode: string) {
	const { dump, buildApp, headers } = await start(mode);
	const lines: string[] = [];
	const app = await buildApp({ log: { write: (l) => lines.push(l) } });
	const call = async (path: string, payload: object) => {
		const url = `/api/v1/${path}`;
		const res = await app.inject({
			method: 'POST',
			url,
			headers,
			payload,
		});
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
		{
			...base,
			type: 'note',
			title: 'note-title',
			content: 'note-text',
		},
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
}

it('keeps names, addresses and codes out of the log of an organisation', async () => {
	const { dump, buildApp, headers } = await start('local');
	const { default: prisma } = await import('../src/database.js');
	const { bearerOf, signUp } = await import('./helpers/auth.js');
	const lines: string[] = [];
	const app = await buildApp({ log: { write: (l) => lines.push(l) } });
	const call = async (
		method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
		path: string,
		payload?: object,
		as: Record<string, string> = headers
	) => {
		const url = `/api/v1/${path}`;
		const res = await app.inject({ method, url, headers: as, payload });
		expect(res.statusCode).toBeLessThan(300);
		return (res.body && res.json()) as Record<string, string>;
	};

	const org = await call('POST', 'orgs', { name: 'org-name-1' });
	const url = `orgs/${org.id}`;
	await call('PATCH', url, { name: 'org-name-2' });
	const email = 'invited@example.com';
	const guest = bearerOf(await signUp(email));
	const role = 'member';
	const gone = await call('POST', `${url}/invites`, { email, role });
	await call('DELETE', `${url}/invites/${gone.id}`);
	const codes = [gone.code!];
	for (const leaver of [guest, headers]) {
		const { code } = await call('POST', `${url}/invites`, { email, role });
		codes.push(code!);
		await call('GET', `org-invites/${code}`, undefined, {});
		// However it is written
		const path = `org%2Dinvites/${code}`;
		await call('GET', path, undefined, {});
		const joined = await call('POST', `${path}/accept`, undefined, guest);
		const member = `${url}/members/${joined.memberId}`;
		await call('PATCH', member, { role: 'admin' });
		await call('DELETE', member, undefined, leaver);
	}
	await call('DELETE', url);

	const events = JSON.stringify(
		await prisma.auditEvent.findMany(),
		(_, value: unknown) => (typeof value === 'bigint' ? 0 : value)
	);
	for (const action of [
		'org.create',
		'org.rename',
		'org.delete',
		'invite.create',
		'invite.delete',
		'member.join',
		'member.role',
		'member.leave',
		'member.remove',
	]) {
		expect(events).toContain(action);
	}
	const log = lines.join('');
	expect(log).toContain('/org-invites/');
	for (const secret of ['org-name', 'example.com', ...codes]) {
		expect(events).not.toContain(secret);
		expect(log).not.toContain(secret);
	}
	// With the organisation its invitations are gone too.
	expect(await dump()).not.toContain(codes[1]);
}, 30_000);

it.each(['local', 'wirecloud'])(
	'stores and logs nothing that a user has typed, mode %s',
	check,
	30_000
);
