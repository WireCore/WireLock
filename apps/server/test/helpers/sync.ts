import { expect, vi } from 'vitest';
import vectors from '../../../../packages/core/test/vectors/vectors.json' with { type: 'json' };
import prisma from '../../src/database.js';
import type { Change } from '../../src/lib/format.js';
import type { ChangeResult } from '../../src/services/ChangeService.js';
import type { SyncAnswer } from '../../src/services/SyncService.js';
import { bearerOf, signUp } from './auth.js';
import { inject } from './http.js';

const { record } = vectors.account;
export const { key: KEY, name: NAME } = vectors.vault.record;

/// A readable id: `name`, filled up to 22 characters.
export const id = (name: string) => name.padEnd(22, '-');

/// An envelope with `text` in the place of the ciphertext.
export const sealed = (text = '') =>
	`wl1.a256gcm.${'A'.repeat(16)}.${Buffer.from(text.padEnd(16)).toString('base64url')}`;

/// Sets the clock of the server to this second since 2026, the lowest revision
/// from then on. It stands still.
export function setClock(second: number) {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 0, second));
}

export interface User {
	headers: Record<string, string>;
	userId: string;
	accountId: string;
	epochs: Record<string, string>;
}

/// A new user with keys and these vaults.
export async function newUser(email: string, ...vaults: string[]) {
	const headers = bearerOf(await signUp(email));
	const { id: userId } = await prisma.user.findUniqueOrThrow({
		where: { email },
	});
	const accountId = id(`account-${email.split('@')[0]}`);
	const res = await inject({
		method: 'POST',
		url: '/api/v1/keys/me',
		headers,
		payload: {
			accountId,
			record,
			vaults: vaults.map((v) => ({ id: id(v), key: KEY, name: NAME })),
		},
	});
	expect(res.statusCode).toBe(201);
	return { headers, userId, accountId, epochs: await epochsOf(userId) };
}

export async function epochsOf(userId: string) {
	const vaults = await prisma.vault.findMany({ where: { userId } });
	return Object.fromEntries(vaults.map((v) => [v.id, v.epoch]));
}

export const post = (
	path: string,
	payload: object,
	headers: Record<string, string>
) => inject({ method: 'POST', url: `/api/v1/${path}`, payload, headers });

/// The results of the changes, sent with the epochs of `user`. Entries for vaults of
/// organisations get the current `kv`, unless they name one.
export async function send(user: User, ...sent: object[]) {
	const shared = await prisma.vault.findMany({
		where: { organizationId: { not: null } },
		select: { id: true, keyVersion: true },
	});
	const versions = new Map(shared.map((v) => [v.id, v.keyVersion]));
	const changes = sent.map((change) => {
		const { kind, v = '' } = change as { kind?: string; v?: string };
		const kv = kind === 'item' && versions.get(v);
		return { ...(kv && { kv }), ...change };
	});
	const res = await post(
		'changes',
		{ epochs: user.epochs, changes },
		user.headers
	);
	expect([res.statusCode, res.body]).toEqual([200, expect.any(String)]);
	return res.json<{ results: ChangeResult[] }>().results;
}

export const item = (
	name: string,
	vault: string,
	revision = 0,
	text = name,
	t: number | null = null
): Extract<Change, { kind: 'item' }> => ({
	kind: 'item',
	id: id(name),
	revision,
	v: id(vault),
	k: sealed(),
	d: sealed(text),
	t,
});

/// The entry the server gives after this change.
export const dto = (change: ReturnType<typeof item>, revision: number) => {
	const { id, v, k, d, t } = change;
	return { id, v, k, d, t, revision };
};

export const vault = (name: string, revision = 0, title = NAME) => ({
	kind: 'vault',
	id: id(name),
	revision,
	key: KEY,
	name: title,
});

export const remove = (name: string, revision: number) => ({
	kind: 'deleteItem',
	id: id(name),
	revision,
});

export const removeVault = (name: string, revision: number, seq: number) => ({
	kind: 'deleteVault',
	id: id(name),
	revision,
	seq,
});

export const seqOf = async (name: string) =>
	(await prisma.vault.findUniqueOrThrow({ where: { id: id(name) } })).seq;

/// A device that keeps what the server tells it.
export class Device {
	keys = 0;
	vaults: Record<string, { seq: number; epoch: string }> = {};
	items = new Map<string, SyncAnswer['vaults'][number]['items'][number]>();

	constructor(readonly user: User) {}

	/// One request.
	async page(): Promise<SyncAnswer> {
		const { accountId, headers } = this.user;
		const { keys, vaults } = this;
		const res = await post('sync', { accountId, keys, vaults }, headers);
		expect(res.statusCode).toBe(200);
		const answer = res.json<SyncAnswer>();
		this.keys = answer.keys?.revision ?? this.keys;
		for (const { id, seq, epoch, items } of answer.vaults) {
			this.vaults[id] = { seq, epoch };
			for (const item of items) this.items.set(item.id, item);
		}
		for (const id of answer.deletedVaults) {
			this.vaults = Object.fromEntries(
				Object.entries(this.vaults).filter(([known]) => known !== id)
			);
			for (const item of this.items.values()) {
				if (item.v === id) this.items.delete(item.id);
			}
		}
		return answer;
	}

	/// What it shows: the entries which are not deleted.
	live(): string[] {
		return [...this.items.values()]
			.filter(({ k }) => k !== null)
			.map(({ id }) => id);
	}

	/// Until there is no more.
	async sync(): Promise<SyncAnswer[]> {
		const answers = [await this.page()];
		while (answers.at(-1)!.more) answers.push(await this.page());
		return answers;
	}
}

/// Runs `during` while another transaction holds the row lock, as a second
/// server would, and lets `last` finish that transaction.
export async function whileLocked<T>(
	lock: 'UserKeys' | 'Vault',
	user: User,
	during: () => Promise<T>,
	last: (
		tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]
	) => Promise<unknown> = () => Promise.resolve(),
	ms = 300
): Promise<T> {
	let result: Promise<T>;
	await prisma.$transaction(
		async (tx) => {
			await tx.$queryRawUnsafe(
				`SELECT userId FROM ${lock} WHERE userId = ? FOR UPDATE`,
				user.userId
			);
			result = during();
			result.catch(() => undefined);
			await new Promise((resolve) => setTimeout(resolve, ms));
			await last(tx);
		},
		{ isolationLevel: 'ReadCommitted', timeout: 30_000 }
	);
	return result!;
}
