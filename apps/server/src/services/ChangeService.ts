import prisma from '../database.js';
import { Prisma } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { newEpoch, type Change } from '../lib/format.js';
import { clockRevision, nextRevision, withKeys } from './KeyService.js';

const MAX_VAULTS = 200;
const MAX_ITEMS = 50_000;
const TRASH_MS = 30 * 24 * 60 * 60_000;
/// Entries per transaction of `purgeTrash`.
const PURGE_BATCH = 1_000;
/// Characters of stored contents after which an answer has no more of them.
export const MAX_ANSWER = 4 * 1024 * 1024;

/// An entry as clients see it; `k` and `d` null: deleted for good.
export interface ItemDto {
	id: string;
	v: string;
	k: string | null;
	d: string | null;
	t: number | null;
	revision: number;
}

export type ChangeResult =
	| { id: string; ok: true; revision: number; epoch?: string }
	| {
			id: string;
			ok: false;
			code: 'S-CF' | 'S-EP' | 'S-FL' | 'NF' | 'EX' | 'V-IP';
			current?: ItemDto;
	  };

export const toDto = ({
	id,
	vaultId,
	k,
	d,
	t,
	revision,
}: Omit<ItemDto, 'v'> & { vaultId: string }): ItemDto => ({
	id,
	v: vaultId,
	k,
	d,
	t,
	revision,
});

type Tx = Prisma.TransactionClient;

/// `key` and `name` null: deleted.
interface VaultRow {
	id: string;
	key: string | null;
	name: string | null;
	revision: number;
	seq: number;
	epoch: string;
}

/// Runs `work` with all vaults of the user locked, in the order of their ids
/// and after the keys. `work` raises `seq` in the rows it gets, once per change;
/// it is stored at the end, so that nobody sees a number before all smaller ones.
function withVaults<T>(
	userId: string,
	work: (
		tx: Tx,
		vaults: Map<string, VaultRow>,
		keys: { revision: number }
	) => Promise<T>
): Promise<T> {
	return withKeys(userId, async (tx, keys) => {
		// With the index, it reads and locks no row of another user.
		const rows = await tx.$queryRaw<VaultRow[]>`
			SELECT id, \`key\`, name, revision, seq, epoch
			FROM Vault FORCE INDEX (Vault_userId_idx)
			WHERE userId = ${userId} ORDER BY id FOR UPDATE`;
		const before = new Map(rows.map((vault) => [vault.id, vault.seq]));
		const vaults = new Map(rows.map((vault) => [vault.id, vault]));
		const result = await work(tx, vaults, keys);
		for (const { id, seq } of vaults.values()) {
			if (seq === before.get(id)) continue;
			await tx.vault.updateMany({ where: { id }, data: { seq } });
		}
		return result;
	});
}

/// Leaves a tombstone: id, vault, revision and times. A change like any other,
/// so that all devices learn of it.
async function bury(
	tx: Tx,
	item: { id: string; revision: number },
	vault: VaultRow,
	now: Date
): Promise<number> {
	const revision = nextRevision(item.revision);
	await tx.item.updateMany({
		where: { id: item.id },
		data: {
			k: null,
			d: null,
			purgedAt: now,
			revision,
			seq: vault.seq + 1,
		},
	});
	vault.seq++;
	return revision;
}

/// Leaves tombstones of the entries of `vault` that were ever moved in `heir`,
/// for devices which still have them in another vault than this one. One
/// statement: there can be 50,000.
async function handOver(tx: Tx, vault: VaultRow, heir: VaultRow) {
	heir.seq += await tx.$executeRaw`
		UPDATE Item JOIN (
			SELECT id, ROW_NUMBER() OVER (ORDER BY id) AS number
			FROM Item WHERE vaultId = ${vault.id} AND moved
		) AS moving ON moving.id = Item.id
		SET k = NULL, d = NULL,
			purgedAt = COALESCE(purgedAt, UTC_TIMESTAMP(3)),
			vaultId = ${heir.id},
			revision = GREATEST(revision + 1, ${clockRevision()}),
			seq = ${heir.seq} + number`;
}

/// False if the id is taken. The transaction goes on in either case.
const inserted = (insert: Promise<unknown>): Promise<boolean> =>
	insert.then(
		() => true,
		(error: unknown) => {
			if (
				error instanceof Prisma.PrismaClientKnownRequestError &&
				error.code === 'P2002'
			) {
				return false;
			}
			throw error;
		}
	);

/// Applies each change by itself, in their order. A change the client repeats
/// because it did not get the answer has the content that is stored, and is
/// answered like the first time.
/// `epochs`: the epoch of each vault the client knows. `seen`: the revision of
/// the keys it has seen; with another one nothing is applied, 409 `S-CF`.
export function apply(
	userId: string,
	epochs: Record<string, string>,
	changes: (Change | { kind: 'invalid'; id: string })[],
	seen?: number
): Promise<ChangeResult[]> {
	return withVaults(userId, async (tx, vaults, keys) => {
		if (seen !== undefined && seen !== keys.revision)
			throw new ApiError(409, 'S-CF');
		const ids = changes
			.filter(({ kind }) => kind !== 'invalid')
			.map(({ id }) => id);
		const load = (ids: string[]) =>
			tx.item.findMany({
				where: { id: { in: ids } },
				// Not the contents: 200 of them can have 200 MB.
				select: {
					id: true,
					vaultId: true,
					revision: true,
					purgedAt: true,
				},
			});
		const items = new Map((await load(ids)).map((i) => [i.id, i]));
		const known = new Map(Object.entries(epochs));
		/// Entries of the user that are not deleted, counted when first needed.
		let count: number | undefined;
		/// Characters of the contents in the answer.
		let size = 0;
		const results: ChangeResult[] = [];
		for (const change of changes) results.push(await applyOne(change));
		return results;

		function applyOne(
			change: (typeof changes)[number]
		): Promise<ChangeResult> | ChangeResult {
			switch (change.kind) {
				case 'vault':
					return putVault(change);
				case 'deleteVault':
					return deleteVault(change);
				case 'item':
					return putItem(change);
				case 'deleteItem':
					return deleteItem(change);
				case 'invalid':
					return refused(change.id, 'V-IP');
			}
		}

		async function putVault(
			change: Extract<Change, { kind: 'vault' }>
		): Promise<ChangeResult> {
			const { id, revision, key, name } = change;
			const vault = vaults.get(id);
			if (!vault) {
				if (revision !== 0) return refused(id, 'NF');
				const live = [...vaults.values()].filter((v) => v.key !== null);
				if (live.length >= MAX_VAULTS) return refused(id, 'S-FL');
				const created = {
					id,
					key,
					name,
					revision: nextRevision(0),
					seq: 1,
					epoch: newEpoch(),
				};
				const isNew = await inserted(
					tx.vault.createMany({ data: [{ ...created, userId }] })
				);
				if (!isNew) return refused(id, 'EX');
				vaults.set(id, created);
				return acceptVault(created);
			}
			if (vault.key === null) {
				return refused(id, revision === 0 ? 'EX' : 'NF');
			}
			const repeated = vault.key === key && vault.name === name;
			// Created before, but the client did not get the epoch.
			if (revision === 0 && repeated && !known.has(id)) {
				return acceptVault(vault);
			}
			if (!inEpoch(vault)) return refused(id, 'S-EP');
			if (repeated) return acceptVault(vault);
			if (vault.revision !== revision) return refused(id, 'S-CF');
			await writeVault(vault, { key, name });
			return acceptVault(vault);
		}

		async function deleteVault(
			change: Extract<Change, { kind: 'deleteVault' }>
		): Promise<ChangeResult> {
			const { id, revision, seq } = change;
			const vault = vaults.get(id);
			if (!vault) return refused(id, 'NF');
			if (vault.key === null) return accepted(vault);
			if (!inEpoch(vault)) return refused(id, 'S-EP');
			// Another `seq`: there is something the user has not seen.
			if (vault.revision !== revision || vault.seq !== seq) {
				return refused(id, 'S-CF');
			}
			const heir = [...vaults.values()].find(
				(other) => other !== vault && other.key !== null
			);
			if (heir) await handOver(tx, vault, heir);
			// Its entries leave nothing behind, so it keeps their last revision
			// for `firstRevision`.
			const { _max } = await tx.item.aggregate({
				where: { vaultId: id },
				_max: { revision: true },
			});
			vault.revision = Math.max(vault.revision, _max.revision ?? 0);
			await tx.item.deleteMany({ where: { vaultId: id } });
			count = undefined;
			const affected = [...items.values()]
				.filter(({ vaultId }) => vaultId === id)
				.map((item) => item.id);
			for (const item of affected) items.delete(item);
			for (const item of await load(affected)) items.set(item.id, item);
			await writeVault(vault, { key: null, name: null });
			return accepted(vault);
		}

		async function putItem(
			change: Extract<Change, { kind: 'item' }>
		): Promise<ChangeResult> {
			const { id, revision, v, k, d, t } = change;
			const target = vaults.get(v);
			if (!target || target.key === null) return refused(id, 'NF');
			if (!inEpoch(target)) return refused(id, 'S-EP');
			const item = items.get(id);
			const source = item && vaults.get(item.vaultId);
			// Unknown, or another user's
			if (!source && revision !== 0) return refused(id, 'NF');
			if (item && !source) return refused(id, 'EX');
			if (source && !inEpoch(source)) return refused(id, 'S-EP');
			if (item) {
				const current = await read(id);
				const repeated =
					current.v === v &&
					current.k === k &&
					current.d === d &&
					current.t === t;
				if (repeated) return accepted(item);
				if (item.revision !== revision) return conflict(current);
			}
			const isNew = !item || item.purgedAt !== null;
			if (isNew) {
				count ??= await tx.item.count({
					where: { vault: { userId }, purgedAt: null },
				});
				if (count >= MAX_ITEMS) return refused(id, 'S-FL');
			}
			const next = {
				id,
				vaultId: v,
				revision: item ? nextRevision(revision) : firstRevision(),
				purgedAt: null,
			};
			const data = {
				...next,
				k,
				d,
				t,
				// The 30 days start again with every change of the entry.
				deletedAt: t === null ? null : new Date(),
				seq: target.seq + 1,
				...(source && source !== target && { moved: true }),
			};
			if (item) {
				await tx.item.updateMany({ where: { id }, data });
			} else if (
				!(await inserted(tx.item.createMany({ data: [data] })))
			) {
				return refused(id, 'EX');
			}
			if (isNew) count!++;
			target.seq++;
			// Who syncs the old vault only has to look again, too.
			if (source && source !== target) source.seq++;
			items.set(id, next);
			return accepted(next);
		}

		async function deleteItem(
			change: Extract<Change, { kind: 'deleteItem' }>
		): Promise<ChangeResult> {
			const { id, revision } = change;
			const item = items.get(id);
			const vault = item && vaults.get(item.vaultId);
			if (!item || !vault) return refused(id, 'NF');
			if (!inEpoch(vault)) return refused(id, 'S-EP');
			if (item.purgedAt) return accepted(item);
			if (item.revision !== revision) {
				return conflict(await read(id));
			}
			const now = new Date();
			item.revision = await bury(tx, item, vault, now);
			item.purgedAt = now;
			if (count !== undefined) count--;
			return accepted(item);
		}

		/// Above what an entry of a deleted vault had, also within one second: it
		/// may be this one, and a late request for it must not fit.
		function firstRevision(): number {
			const deleted = [...vaults.values()].filter((v) => v.key === null);
			return nextRevision(Math.max(0, ...deleted.map((v) => v.revision)));
		}

		function conflict(current: ItemDto): ChangeResult {
			const result = refused(current.id, 'S-CF');
			if (size >= MAX_ANSWER) return result;
			size += current.d?.length ?? 0;
			return { ...result, current };
		}

		function inEpoch({ id, epoch }: VaultRow): boolean {
			return known.get(id) === epoch;
		}

		/// From here on, the request may fill the vault.
		function acceptVault(vault: VaultRow): ChangeResult {
			known.set(vault.id, vault.epoch);
			return { ...accepted(vault), epoch: vault.epoch };
		}

		async function writeVault(
			vault: VaultRow,
			parts: Pick<VaultRow, 'key' | 'name'>
		): Promise<void> {
			Object.assign(vault, parts, {
				revision: nextRevision(vault.revision),
			});
			vault.seq++;
			const { id, revision } = vault;
			await tx.vault.updateMany({
				where: { id },
				data: { ...parts, revision },
			});
		}

		async function read(id: string): Promise<ItemDto> {
			return toDto(await tx.item.findUniqueOrThrow({ where: { id } }));
		}
	});
}

const accepted = ({ id, revision }: { id: string; revision: number }) => ({
	id,
	ok: true as const,
	revision,
});

const refused = (
	id: string,
	code: Extract<ChangeResult, { ok: false }>['code']
) => ({ id, ok: false as const, code });

/// Empties entries that are in the trash for 30 days, counted from when the
/// server learned of it, and returns how many. Several servers can do it at once.
export async function purgeTrash(now = new Date()): Promise<number> {
	const expired = {
		purgedAt: null,
		deletedAt: { lte: new Date(now.getTime() - TRASH_MS) },
	};
	const users = await prisma.user.findMany({
		where: { vaults: { some: { items: { some: expired } } } },
		select: { id: true },
	});
	let total = 0;
	const errors: unknown[] = [];
	for (const { id: userId } of users) {
		try {
			for (let count = PURGE_BATCH; count === PURGE_BATCH;) {
				count = await purge(userId, expired, now);
				total += count;
			}
		} catch (error) {
			// The next user's trash does not have to wait for this one's.
			// Without keys, the account was deleted just now; with too many
			// requests waiting, it is tomorrow's turn.
			if (!(error instanceof ApiError)) errors.push(error);
		}
	}
	if (errors.length) throw errors[0];
	return total;
}

const purge = (userId: string, expired: Prisma.ItemWhereInput, now: Date) =>
	withVaults(userId, async (tx, vaults) => {
		// Read under the lock: what was changed meanwhile stays.
		const items = await tx.item.findMany({
			where: { ...expired, vault: { userId } },
			select: { id: true, vaultId: true, revision: true },
			take: PURGE_BATCH,
		});
		for (const item of items) {
			await bury(tx, item, vaults.get(item.vaultId)!, now);
		}
		return items.length;
	});
