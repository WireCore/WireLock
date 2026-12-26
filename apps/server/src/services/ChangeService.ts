import prisma from '../database.js';
import { Prisma, type Item } from '../generated/prisma/client.js';
import { ApiError } from '../lib/errors.js';
import { newEpoch, type Change } from '../lib/format.js';
import { clockRevision, nextRevision } from '../lib/revision.js';
import { lockUser, shareOrgs } from '../wirecloud/access.js';
import { accessible, allows, type Right } from './access.js';
import { recordAll, type Action, type AuditEntry } from './AuditService.js';
import { dropSealed, transaction, withKeys, type Keys } from './KeyService.js';

/// Of an account, only private ones
const MAX_VAULTS = 200;
/// Of an account, or of all vaults of an organisation. Two members who write at the
/// same moment can exceed it a little: both count before either has written.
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
	/// The version of the vault key that sealed `k`, only in vaults of organisations
	kv?: number;
	/// When `d` last changed, in ms, like `kv` only in these
	editedAt?: number;
}

export type ChangeResult =
	| { id: string; ok: true; revision: number; epoch?: string }
	| {
			id: string;
			ok: false;
			code:
				| 'S-CF'
				| 'S-EP'
				| 'S-KV'
				| 'S-SL'
				| 'S-FL'
				| 'NF'
				| 'EX'
				| 'V-IP'
				| 'A-NATR';
			current?: ItemDto;
	  };

export const toDto = (
	{ id, vaultId, k, d, t, revision, kv, editedAt }: Item,
	{ organizationId }: { organizationId: string | null }
): ItemDto => ({
	id,
	v: vaultId,
	k,
	d,
	t,
	revision,
	...(organizationId !== null && { kv, editedAt: editedAt.getTime() }),
});

type Tx = Prisma.TransactionClient;

/// `name` null: deleted.
interface VaultRow {
	id: string;
	/// null: private
	organizationId: string | null;
	/// Only of a private one
	key: string | null;
	name: string | null;
	/// Of the user key that `key` is sealed to, only of a private one
	userKeyId: number;
	keyVersion: number;
	revision: number;
	seq: number;
	epoch: string;
}
/// With the right of the person
type OpenVault = VaultRow & { right: Right };

/// What a request is about, by the ids of vaults and entries.
interface Concerned {
	vaults?: string[];
	items?: string[];
}

/// Runs `work` with all private vaults of the user locked, and those vaults of
/// organisations that it is about and the person has access to: after the keys, the
/// person and the organisations, and in the order of their ids. `work` raises `seq` in
/// the rows it gets, once per change; it is stored at the end, so that nobody sees a
/// number before all smaller ones.
export function withVaults<T>(
	userId: string,
	concerned: Concerned,
	work: (tx: Tx, vaults: Map<string, OpenVault>, keys: Keys) => Promise<T>
): Promise<T> {
	return withKeys(userId, async (tx, keys) => {
		const shared = await lockShared(tx, userId, concerned);
		// With the index, it reads and locks no row of another user.
		const own = await tx.$queryRaw<VaultRow[]>`
			SELECT id, organizationId, \`key\`, name, userKeyId, keyVersion,
				revision, seq, epoch
			FROM Vault FORCE INDEX (Vault_userId_idx)
			WHERE userId = ${userId} ORDER BY id FOR UPDATE`;
		const vaults = new Map<string, OpenVault>(shared);
		for (const vault of own)
			vaults.set(vault.id, { ...vault, right: 'manage' });
		return countingUp(tx, vaults, () => work(tx, vaults, keys));
	});
}

/// Stores the `seq` that `work` has raised.
async function countingUp<T>(
	tx: Tx,
	vaults: Map<string, VaultRow>,
	work: () => Promise<T>
): Promise<T> {
	const before = new Map([...vaults].map(([id, { seq }]) => [id, seq]));
	const result = await work();
	for (const { id, seq } of vaults.values()) {
		if (seq === before.get(id)) continue;
		await tx.vault.updateMany({ where: { id }, data: { seq } });
	}
	return result;
}

/// The vaults of organisations among the concerned ones that the person has access to
/// once the locks are held. What only comes under them meanwhile is not found, like
/// what is not there.
async function lockShared(
	tx: Tx,
	userId: string,
	{ vaults = [], items = [] }: Concerned
): Promise<Map<string, OpenVault>> {
	const members = await tx.member.findMany({ where: { userId } });
	if (!members.length) return new Map();
	const found = await tx.item.findMany({
		where: { id: { in: items } },
		select: { vaultId: true },
	});
	// Only of the own organisations: nobody waits for others.
	const candidates = await tx.vault.findMany({
		where: {
			id: { in: [...vaults, ...found.map((item) => item.vaultId)] },
			organizationId: { in: members.map((m) => m.organizationId) },
		},
		select: { id: true, organizationId: true },
	});
	if (!candidates.length) return new Map();
	// A new private vault needs this row, too late after the organisations.
	await lockUser(tx, userId);
	await shareOrgs(tx, [
		...new Set(candidates.map((vault) => vault.organizationId!)),
	]);
	// Only now, and with `ReadCommitted` it is what is stored at this moment.
	const ids = candidates.map(({ id }) => id);
	const access = await accessible(tx, userId, ids);
	const rows = await lockVaults(tx, [...access.keys()]);
	return new Map(
		rows.map((row) => [
			row.id,
			{ ...row, right: access.get(row.id)!.right },
		])
	);
}

/// Of organisations, whose lock is shared already.
export async function lockVaults(tx: Tx, ids: string[]): Promise<VaultRow[]> {
	if (!ids.length) return [];
	return tx.$queryRaw<VaultRow[]>`
		SELECT id, organizationId, \`key\`, name, userKeyId, keyVersion, revision,
			seq, epoch
		FROM Vault FORCE INDEX (PRIMARY)
		WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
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
export const inserted = (insert: Promise<unknown>): Promise<boolean> =>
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
	const ids = changes
		.filter(({ kind }) => kind !== 'invalid')
		.map(({ id }) => id);
	const concerned = {
		// Of vaults and entries: the ids do not tell which is which.
		vaults: [
			...ids,
			...changes.flatMap((c) => (c.kind === 'item' ? [c.v] : [])),
		],
		items: ids,
	};
	return withVaults(userId, concerned, async (tx, vaults, keys) => {
		if (seen !== undefined && seen !== keys.revision)
			throw new ApiError(409, 'S-CF');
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
		/// Entries that are not deleted, by organisation, null for the account;
		/// counted when first needed.
		const counts = new Map<string | null, number>();
		/// The highest revision of the deleted vaults, in the same way.
		const highest = new Map<string | null, number>();
		const events: AuditEntry[] = [];
		/// Characters of the contents in the answer.
		let size = 0;
		const results: ChangeResult[] = [];
		for (const change of changes) results.push(await applyOne(change));
		if (events.length) await recordAll(tx, events);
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
			const { id, revision, key = null, name, keyId = 1 } = change;
			const vault = vaults.get(id);
			if (!vault) {
				if (revision !== 0) return refused(id, 'NF');
				if (key === null) return refused(id, 'V-IP');
				// By a device that has not heard of a recovery
				if (keyId !== keys.keyId) return refused(id, 'S-SL');
				const live = privateVaults().filter((v) => v.name !== null);
				if (live.length >= MAX_VAULTS) return refused(id, 'S-FL');
				const created = {
					id,
					organizationId: null,
					key,
					name,
					userKeyId: keyId,
					keyVersion: 1,
					revision: nextRevision(0),
					seq: 1,
					epoch: newEpoch(),
				};
				const isNew = await inserted(
					tx.vault.createMany({ data: [{ ...created, userId }] })
				);
				if (!isNew) return refused(id, 'EX');
				vaults.set(id, { ...created, right: 'manage' });
				return acceptVault(created);
			}
			if ((key === null) === (vault.organizationId === null))
				return refused(id, 'V-IP');
			if (vault.name === null) {
				return refused(id, revision === 0 ? 'EX' : 'NF');
			}
			const isShared = vault.organizationId !== null;
			if (isShared && change.keyId !== undefined)
				return refused(id, 'V-IP');
			if (isSealed(vault) || (!isShared && keyId !== keys.keyId))
				return refused(id, 'S-SL');
			if (!allows(vault.right, 'manage')) return refused(id, 'A-NATR');
			const repeated = vault.key === key && vault.name === name;
			// Created before, but the client did not get the epoch.
			if (revision === 0 && repeated && !known.has(id)) {
				return acceptVault(vault);
			}
			if (!inEpoch(vault)) return refused(id, 'S-EP');
			if (repeated) return acceptVault(vault);
			if (vault.revision !== revision) return refused(id, 'S-CF');
			await writeVault(vault, { key, name });
			log(vault, 'vault.rename');
			return acceptVault(vault);
		}

		async function deleteVault(
			change: Extract<Change, { kind: 'deleteVault' }>
		): Promise<ChangeResult> {
			const { id, revision, seq } = change;
			const vault = vaults.get(id);
			if (!vault) return refused(id, 'NF');
			if (vault.name === null) return accepted(vault);
			if (!allows(vault.right, 'manage')) return refused(id, 'A-NATR');
			if (!inEpoch(vault)) return refused(id, 'S-EP');
			// Another `seq`: there is something the user has not seen.
			if (vault.revision !== revision || vault.seq !== seq) {
				return refused(id, 'S-CF');
			}
			// Nothing ever moves out of a vault of an organisation.
			const heir =
				vault.organizationId === null &&
				privateVaults().find(
					(other) => other !== vault && other.name !== null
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
			counts.delete(vault.organizationId);
			highest.delete(vault.organizationId);
			const affected = [...items.values()]
				.filter(({ vaultId }) => vaultId === id)
				.map((item) => item.id);
			for (const item of affected) items.delete(item);
			for (const item of await load(affected)) items.set(item.id, item);
			await writeVault(vault, { key: null, name: null });
			// Silent: a client that deletes all of an account names the revision of
			// the keys with every request.
			if (isSealed(vault)) await dropSealed(tx, userId, true);
			if (vault.organizationId !== null) {
				const { organizationId } = vault;
				// With all of the unique index up to the vault, so that it locks
				// no request of another one.
				await tx.keyRequest.deleteMany({
					where: {
						organizationId,
						kind: 'vault_org',
						memberId: '',
						vaultId: id,
					},
				});
				// The grants stay, for those who have to hear of it.
				await tx.vaultGrant.updateMany({
					where: { vaultId: id },
					data: { wrap: '' },
				});
				log(vault, 'vault.delete');
			}
			return accepted(vault);
		}

		async function putItem(
			change: Extract<Change, { kind: 'item' }>
		): Promise<ChangeResult> {
			const { id, revision, v, k, d, t, kv } = change;
			const target = vaults.get(v);
			if (!target || target.name === null) return refused(id, 'NF');
			if (!allows(target.right, 'write')) return refused(id, 'A-NATR');
			if (isSealed(target)) return refused(id, 'S-SL');
			if (!inEpoch(target)) return refused(id, 'S-EP');
			const isShared = target.organizationId !== null;
			if (!isShared && kv !== undefined) return refused(id, 'V-IP');
			if (isShared && kv !== target.keyVersion)
				return refused(id, 'S-KV');
			const item = items.get(id);
			const source = item && vaults.get(item.vaultId);
			// Unknown, or in a vault the person has no access to
			if (!source && revision !== 0) return refused(id, 'NF');
			if (item && !source) return refused(id, 'EX');
			// Members without access to the other vault would keep it forever.
			if (
				source &&
				source !== target &&
				(source.organizationId ?? target.organizationId) !== null
			)
				return refused(id, 'V-IP');
			if (source && isSealed(source)) return refused(id, 'S-SL');
			if (source && !inEpoch(source)) return refused(id, 'S-EP');
			let before: ItemDto | undefined;
			if (item) {
				const current = await read(id, target);
				before = current;
				const repeated =
					current.v === v &&
					current.k === k &&
					current.d === d &&
					current.t === t;
				if (repeated) return accepted(item);
				if (item.revision !== revision) return conflict(current);
			}
			const owner = target.organizationId;
			const isNew = !item || item.purgedAt !== null;
			const count = isNew ? await countItems(owner) : 0;
			if (count >= MAX_ITEMS) return refused(id, 'S-FL');
			const next = {
				id,
				vaultId: v,
				revision: item
					? nextRevision(revision)
					: await firstRevision(owner),
				purgedAt: null,
			};
			const data = {
				...next,
				k,
				d,
				t,
				kv,
				...(before?.d !== d && { editedAt: new Date() }),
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
			if (isNew) counts.set(owner, count + 1);
			target.seq++;
			// Who syncs the old vault only has to look again, too.
			if (source && source !== target) source.seq++;
			items.set(id, next);
			log(target, actionOf(before, t), id);
			return accepted(next);
		}

		async function deleteItem(
			change: Extract<Change, { kind: 'deleteItem' }>
		): Promise<ChangeResult> {
			const { id, revision } = change;
			const item = items.get(id);
			const vault = item && vaults.get(item.vaultId);
			if (!item || !vault) return refused(id, 'NF');
			if (!allows(vault.right, 'manage')) return refused(id, 'A-NATR');
			if (isSealed(vault)) return refused(id, 'S-SL');
			if (!inEpoch(vault)) return refused(id, 'S-EP');
			if (item.purgedAt) return accepted(item);
			if (item.revision !== revision) {
				return conflict(await read(id, vault));
			}
			const now = new Date();
			item.revision = await bury(tx, item, vault, now);
			item.purgedAt = now;
			const count = counts.get(vault.organizationId);
			if (count !== undefined)
				counts.set(vault.organizationId, count - 1);
			log(vault, 'entry.delete', id);
			return accepted(item);
		}

		function privateVaults(): VaultRow[] {
			return [...vaults.values()].filter(
				(vault) => vault.organizationId === null
			);
		}

		async function countItems(organizationId: string | null) {
			const vault =
				organizationId === null ? { userId } : { organizationId };
			const count =
				counts.get(organizationId) ??
				(await tx.item.count({ where: { vault, purgedAt: null } }));
			counts.set(organizationId, count);
			return count;
		}

		/// Above what an entry of a deleted vault had, also within one second: it
		/// may be this one, and a late request for it must not fit.
		async function firstRevision(organizationId: string | null) {
			const owner =
				organizationId === null ? { userId } : { organizationId };
			const revision =
				highest.get(organizationId) ??
				(
					await tx.vault.aggregate({
						where: { ...owner, name: null },
						_max: { revision: true },
					})
				)._max.revision ??
				0;
			highest.set(organizationId, revision);
			return nextRevision(revision);
		}

		/// For the log of the organisation, if the vault has one.
		function log(vault: VaultRow, action: Action, entryId?: string): void {
			const { id: vaultId, organizationId } = vault;
			if (organizationId === null) return;
			const data = { vaultId, ...(entryId && { entryId }) };
			events.push({ organizationId, actorId: userId, action, data });
		}

		function conflict(current: ItemDto): ChangeResult {
			const result = refused(current.id, 'S-CF');
			if (size >= MAX_ANSWER) return result;
			size += current.d?.length ?? 0;
			return { ...result, current };
		}

		/// A private one whose key only a user key from before a recovery opens. Nothing
		/// changes in it, but it can be deleted.
		function isSealed({ organizationId, userKeyId }: VaultRow): boolean {
			return organizationId === null && userKeyId !== keys.keyId;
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

		async function read(id: string, vault: VaultRow): Promise<ItemDto> {
			const item = await tx.item.findUniqueOrThrow({ where: { id } });
			return toDto(item, vault);
		}
	});
}

/// What happens to an entry that gets `t`.
function actionOf(before: ItemDto | undefined, t: number | null): Action {
	if (!before) return 'entry.create';
	const isHere = before.k !== null && before.t === null;
	if (t === null) return isHere ? 'entry.change' : 'entry.restore';
	const inTrash = before.k !== null && before.t !== null;
	return inTrash ? 'entry.change' : 'entry.trash';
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
	const shared = await prisma.vault.findMany({
		where: { organizationId: { not: null }, items: { some: expired } },
		select: { id: true, organizationId: true },
	});
	const jobs = [
		...users.map(
			({ id }) =>
				() =>
					purge(id, expired, now)
		),
		...shared.map(
			({ id, organizationId }) =>
				() =>
					purgeShared(id, organizationId!, expired, now)
		),
	];
	let total = 0;
	const errors: unknown[] = [];
	for (const job of jobs) {
		try {
			for (let count = PURGE_BATCH; count === PURGE_BATCH;) {
				count = await job();
				total += count;
			}
		} catch (error) {
			// The next one's trash does not have to wait for this one's.
			// Without keys, the account was deleted just now; with too many
			// requests waiting, it is tomorrow's turn.
			if (!(error instanceof ApiError)) errors.push(error);
		}
	}
	if (errors.length) throw errors[0];
	return total;
}

/// The private vaults of a person
const purge = (userId: string, expired: Prisma.ItemWhereInput, now: Date) =>
	withVaults(userId, {}, (tx, vaults) =>
		buryExpired(tx, vaults, { ...expired, vault: { userId } }, now)
	);

/// One vault of an organisation, which only the clock empties: nobody has to be told
/// by the log.
const purgeShared = (
	id: string,
	organizationId: string,
	expired: Prisma.ItemWhereInput,
	now: Date
) =>
	transaction(async (tx) => {
		await shareOrgs(tx, [organizationId]);
		const rows = await lockVaults(tx, [id]);
		const vaults = new Map(rows.map((vault) => [vault.id, vault]));
		return countingUp(tx, vaults, () =>
			buryExpired(tx, vaults, { ...expired, vaultId: id }, now)
		);
	});

/// One batch. `vaults`, which are locked, have all entries of `where`.
async function buryExpired(
	tx: Tx,
	vaults: Map<string, VaultRow>,
	where: Prisma.ItemWhereInput,
	now: Date
): Promise<number> {
	// Read under the lock: what was changed meanwhile stays.
	const items = await tx.item.findMany({
		where,
		select: { id: true, vaultId: true, revision: true },
		take: PURGE_BATCH,
	});
	for (const item of items)
		await bury(tx, item, vaults.get(item.vaultId)!, now);
	return items.length;
}
