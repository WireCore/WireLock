import prisma from '../database.js';
import type { Prisma } from '../generated/prisma/client.js';
import { newEpoch } from '../lib/format.js';
import { MAX_ANSWER, toDto, type ItemDto } from './ChangeService.js';
import * as keyService from './KeyService.js';

const MAX_ITEMS = 1_000;
/// Entries read at once: with 1 MB each, more than that is not in memory.
const BATCH = 50;

interface Known {
	accountId?: string;
	/// The revision of the keys, 0 without any
	keys: number;
	vaults: Record<string, { seq: number; epoch: string }>;
}

export interface SyncAnswer {
	reset?: true;
	keys?: Awaited<ReturnType<typeof keyService.find>>;
	vaults: {
		id: string;
		key: string;
		name: string;
		revision: number;
		seq: number;
		epoch: string;
		items: ItemDto[];
		full: boolean;
	}[];
	deletedVaults: string[];
	unknownVaults: string[];
	more: boolean;
}

/// What the server has that the client does not know yet.
export async function sync(userId: string, known: Known): Promise<SyncAnswer> {
	const vaults = new Map(Object.entries(known.vaults));
	// Outside of the turn below: it takes one of its own.
	await renewEpochs(userId, vaults);
	// One answer of an account is read at a time, each can have 5 MB and more.
	// The turn ends before it is sent, so several can still be on their way.
	return keyService.inTurn(userId, () =>
		// One transaction with one view of the database: what others write
		// meanwhile is missing as a whole and comes with the next request.
		prisma.$transaction((tx) => read(tx, userId, known, vaults), {
			isolationLevel: 'RepeatableRead',
			timeout: 60_000,
		})
	);
}

/// A client that has seen more than the server ever counted: the server has an
/// older backup. A new epoch lets every device compare the whole vault. The
/// first device does that; for the others the epoch is not the stored one.
async function renewEpochs(
	userId: string,
	known: Map<string, { seq: number; epoch: string }>
): Promise<void> {
	const stored = await prisma.vault.findMany({
		where: { userId },
		select: { id: true, seq: true, epoch: true },
		orderBy: { id: 'asc' },
	});
	const ahead = stored.filter(({ id, seq, epoch }) => {
		const vault = known.get(id);
		return vault && vault.epoch === epoch && vault.seq > seq;
	});
	if (!ahead.length) return;
	await keyService.withKeys(userId, async (tx) => {
		for (const { id, epoch } of ahead) {
			// Not `seq` again: another device may have raised it by now, and
			// it never falls within an epoch.
			await tx.vault.updateMany({
				where: { id, epoch },
				data: { epoch: newEpoch() },
			});
		}
	});
}

async function read(
	tx: Prisma.TransactionClient,
	userId: string,
	{ accountId, keys: revision }: Known,
	known: Map<string, { seq: number; epoch: string }>
): Promise<SyncAnswer> {
	const keys = await keyService.find(tx, userId);
	const reset =
		accountId !== undefined &&
		(await tx.resetAccount.count({ where: { userId, accountId } })) > 0;
	const stored = await tx.vault.findMany({
		where: { userId },
		orderBy: { id: 'asc' },
	});
	const ids = new Set(stored.map(({ id }) => id));
	const answer: SyncAnswer = {
		...(reset && { reset }),
		...((keys?.revision !== revision || keys.accountId !== accountId) && {
			keys,
		}),
		vaults: [],
		deletedVaults: [],
		unknownVaults: [...known.keys()].filter((id) => !ids.has(id)),
		more: false,
	};
	let count = 0;
	let size = 0;
	for (const { id, key, name, revision, seq, epoch } of stored) {
		const client = known.get(id);
		if (key === null || name === null) {
			if (client) answer.deletedVaults.push(id);
			continue;
		}
		const full = client?.epoch !== epoch;
		let reached = full ? 0 : client.seq;
		if (reached >= seq) continue;
		if (count >= MAX_ITEMS || size >= MAX_ANSWER) {
			answer.more = true;
			continue;
		}
		const items: ItemDto[] = [];
		while (reached < seq && count < MAX_ITEMS && size < MAX_ANSWER) {
			const take = Math.min(BATCH, MAX_ITEMS - count);
			const batch = await tx.item.findMany({
				where: { vaultId: id, seq: { gt: reached } },
				orderBy: { seq: 'asc' },
				take,
			});
			for (const item of batch) {
				items.push(toDto(item));
				count++;
				size += item.d?.length ?? 0;
				reached = item.seq;
				if (size >= MAX_ANSWER) break;
			}
			if (batch.length < take && size < MAX_ANSWER) reached = seq;
		}
		if (reached < seq) answer.more = true;
		answer.vaults.push({
			id,
			key,
			name,
			revision,
			seq: reached,
			epoch,
			items,
			full,
		});
	}
	return answer;
}
