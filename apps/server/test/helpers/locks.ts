import { expect, vi } from 'vitest';
import prisma from '../../src/database.js';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/// Runs `work` while another transaction holds the row, as a second server would.
export const whileLocked = <T>(
	table: 'Organization' | 'User',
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

/// The answers to requests that all wait for the organisation, in this order.
export async function queued<T>(
	org: { id: string },
	...requests: (() => Promise<T>)[]
) {
	const answers: Promise<T>[] = [];
	await whileLocked('Organization', org.id, async () => {
		for (const request of requests) {
			answers.push(request());
			await blocked(answers.length);
		}
	});
	return Promise.all(answers);
}
