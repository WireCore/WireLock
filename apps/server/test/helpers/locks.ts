import { expect, vi } from 'vitest';
import prisma from '../../src/database.js';
import { lockOrg } from '../../src/wirecloud/access.js';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/// Runs `work` while another transaction holds the row, as a second server would.
export const whileLocked = <T>(
	table: 'Organization' | 'User' | 'Vault',
	id: string,
	work: (tx: Tx) => Promise<T>
) =>
	prisma.$transaction(
		async (tx) => {
			await tx.$queryRawUnsafe(
				`SELECT id FROM ${table} WHERE id = ? FOR UPDATE`,
				id
			);
			return work(tx);
		},
		{ isolationLevel: 'ReadCommitted', timeout: 20_000 }
	);

/// Waits until this many statements of the server hang, on whatever row.
export const blocked = (count: number) =>
	vi.waitFor(
		async () => {
			const found = await prisma.$queryRaw<unknown[]>`
				SELECT ID FROM information_schema.PROCESSLIST
				WHERE DB = DATABASE() AND COMMAND <> 'Sleep' AND TIME_MS > 100`;
			expect(found).toHaveLength(count);
		},
		{ timeout: 5_000 }
	);

/// The answers to requests that all wait for the organisation, in this order. Of
/// different people: those of one wait for each other.
export const queued = <T>(
	org: { id: string },
	...requests: (() => Promise<T>)[]
) => queuedAt('Organization', org.id, ...requests);

/// The same for any row. Who only shares the lock of an organisation has no order there,
/// but at a vault.
export async function queuedAt<T>(
	table: 'Organization' | 'Vault',
	id: string,
	...requests: (() => Promise<T>)[]
) {
	const answers: Promise<T>[] = [];
	await whileLocked(table, id, async () => {
		for (const request of requests) {
			answers.push(request());
			await blocked(answers.length);
		}
	});
	return Promise.all(answers);
}

/// Runs `work` while a transaction of somebody else has changed a row. If it waits for
/// that one, only until it is done.
export async function beside<T>(
	change: (tx: Tx) => Promise<unknown>,
	work: () => Promise<T>
): Promise<{ answer: T; waited: boolean }> {
	let answer!: Promise<T>;
	let waited!: boolean;
	await prisma.$transaction(
		async (tx) => {
			await change(tx);
			answer = work();
			waited = await Promise.race([
				answer.then(() => false),
				blocked(1).then(() => true),
			]);
		},
		{ isolationLevel: 'ReadCommitted' }
	);
	return { answer: await answer, waited };
}

/// Runs `end`, which ends a provisioner, while that is in the middle of a request: it has
/// its own keys and wants the organisation next. Both get through, or the database ends
/// one of them.
export async function besideIt(
	userId: string,
	organizationId: string,
	end: () => Promise<void>
): Promise<void> {
	let ended!: Promise<void>;
	await prisma.$transaction(
		async (tx) => {
			await tx.$queryRaw`
				SELECT userId FROM UserKeys WHERE userId = ${userId} FOR UPDATE`;
			ended = end();
			ended.catch(() => undefined);
			await blocked(1);
			await lockOrg(tx, organizationId);
		},
		{ isolationLevel: 'ReadCommitted', timeout: 20_000 }
	);
	await ended;
}
