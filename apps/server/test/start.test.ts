import { spawn } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { beforeEach, expect, it, vi } from 'vitest';
import prisma from '../src/database.js';
import { resetDb } from './helpers/db.js';

const HOUR = 3_600_000;
const CLOUD = {
	AUTH_MODE: 'wirecloud',
	WIRECLOUD_ISSUER: 'https://cloud.example.com/api/auth',
	WIRECLOUD_CLIENT_ID: 'client',
	WIRECLOUD_CLIENT_SECRET: 'hunter2',
	WIRECLOUD_TOOL_ISSUER: 'https://cloud.example.com',
};
const NO_DATABASE = {
	DATABASE_URL: 'mysql://nobody:nothing@127.0.0.1:1/x_test',
};

async function freePort(): Promise<number> {
	const server = createServer().listen(0, '127.0.0.1');
	await new Promise((resolve) => server.once('listening', resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise((resolve) => server.close(resolve));
	return port;
}

/// Starts the server as the operator does and stops it once it listens. `seen`
/// is what `look` returns at that moment, undefined if it ends by itself.
async function run<T>(env: Record<string, string>, look: () => Promise<T>) {
	const PORT = String(await freePort());
	const child = spawn('node', ['--import', 'tsx', 'src/index.ts'], {
		env: { ...process.env, ...env, PORT },
	});
	let output = '';
	let seen: Promise<T> | undefined;
	const read = (chunk: Buffer) => {
		output += chunk.toString();
		if (seen || !output.includes('Server listening')) return;
		seen = look().finally(() => child.kill());
		// Thrown at the end, once the server has stopped
		seen.catch(() => {});
	};
	child.stdout.on('data', read);
	child.stderr.on('data', read);
	const code = await new Promise((resolve) => child.once('close', resolve));
	return { code, output, seen: await seen };
}

/// Ids of the sessions left: `own` of accounts of this server, `cloud` of someone
/// of WireCloud.
const sessions = async () =>
	(await prisma.session.findMany({ orderBy: { id: 'asc' } })).map(
		({ id }) => id
	);

beforeEach(async () => {
	await resetDb();
	for (const [id, hours] of [
		['cloud', 11],
		['own', 29 * 24],
		// Has less than 12 hours left
		['own-late', 2],
	] as const) {
		const expiresAt = new Date(Date.now() + hours * HOUR);
		await prisma.user.create({
			data: {
				id,
				name: id,
				email: `${id}@example.com`,
				sessions: { create: { id, token: id, expiresAt } },
			},
		});
	}
	await prisma.externalRef.create({
		data: {
			issuer: CLOUD.WIRECLOUD_ISSUER,
			kind: 'user',
			externalId: 'acc-1',
			localId: 'cloud',
		},
	});
	// The same id, but not of a person
	await prisma.externalRef.create({
		data: {
			issuer: CLOUD.WIRECLOUD_ISSUER,
			kind: 'company',
			externalId: 'c1',
			localId: 'own',
		},
	});
});

it('ends the long sessions of the mode local before it listens in wirecloud', async () => {
	const { seen } = await run(CLOUD, sessions);
	expect(seen).toEqual(['cloud', 'own-late']);
}, 30_000);

it('ends the sessions from WireCloud before it listens in local', async () => {
	const { seen } = await run({}, sessions);
	expect(seen).toEqual(['own', 'own-late']);
}, 30_000);

it('does not start in wirecloud if that fails', async () => {
	const { code, output, seen } = await run(
		{ ...CLOUD, ...NO_DATABASE },
		sessions
	);
	expect(seen).toBeUndefined();
	expect(code).toBe(1);
	expect(output).toContain('old sessions not ended');
	expect(output).not.toContain('hunter2');
}, 30_000);

it('starts in local without a database, as before', async () => {
	const { output, seen } = await run(NO_DATABASE, sessions);
	expect(seen).toBeDefined();
	expect(output).toContain('old sessions not ended');
}, 30_000);

it('clears the trash after 30 days and the log of organisations after 90', async () => {
	const ago = (days: number) => new Date(Date.now() - days * 24 * HOUR);
	await prisma.userKeys.create({
		data: {
			...{ userId: 'own', accountId: 'account', keyId: 1 },
			...{ publicKey: 'key', password: {}, recovery: {} },
		},
	});
	await prisma.vault.create({
		data: {
			...{ id: 'vault', userId: 'own', epoch: 'epoch' },
			items: {
				create: [31, 29].map((days) => ({
					...{ id: `item-${days}`, k: 'k', d: 'd', seq: 1 },
					deletedAt: ago(days),
				})),
			},
		},
	});
	const organizationId = 'org';
	await prisma.organization.create({ data: { id: 'org', name: 'Org' } });
	await prisma.auditEvent.createMany({
		data: [91, 89].map((days) => ({
			...{ organizationId, action: `${days}`, data: {} },
			at: ago(days),
		})),
	});
	const { seen } = await run({}, () =>
		vi.waitFor(
			async () => {
				const items = await prisma.item.findMany({
					select: { id: true, k: true, d: true },
					orderBy: { id: 'asc' },
				});
				const events = await prisma.auditEvent.findMany();
				expect(items).toEqual([
					{ id: 'item-29', k: 'k', d: 'd' },
					{ id: 'item-31', k: null, d: null },
				]);
				expect(events.map(({ action }) => action)).toEqual(['89']);
				return true;
			},
			{ timeout: 10_000, interval: 100 }
		)
	);
	expect(seen).toBe(true);
}, 30_000);
