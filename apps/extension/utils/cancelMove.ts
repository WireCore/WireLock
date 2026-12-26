// Takes back a move to the server which the user has cancelled
import {
	ApiError,
	type Change,
	type Replica,
	type StoredRecord,
} from '@wirelock/client';
import { accountPrint, printOf, readTaken, type TakenMap } from './movePlan';
import { ACCOUNT, ITEM, VAULT } from './records';
import { deleteKeys, readKeys } from './server';
import {
	connect,
	fetchAll,
	forgetMove,
	loginOf,
	moveItem,
	patiently,
	readSource,
	seenAccount,
	type Sending,
} from './serverMove';
import { withSyncLock } from './syncRunner';
import { storedMethod } from './vault';

const MAX_CHANGES = 200;

// Takes back what this move has brought to the server, and nothing else. `kept`:
// something of it stays there, because another device has changed it or uses the
// account by now. It can be repeated after any error. The source is in use all
// the time. `done`: it was too late, the vaults have moved. What an earlier move
// away has left there is then still to be deleted, or the user leaves it.
export async function cancelMove(): Promise<'removed' | 'kept' | 'done'> {
	return withSyncLock(async () => {
		const move = await moveItem.getValue();
		if (!move && (await storedMethod()) === 'server') return 'done';
		if (!move || move.step === 'erase') return 'removed';
		const taken = await readTaken();
		// Nothing was sent
		const result =
			!move.created && taken.size === 0
				? 'removed'
				: await undo({ ...move, step: 'undo' }, taken);
		if (result === 'gone' || !move.erase) {
			await forgetMove();
			return result === 'gone' ? 'removed' : result;
		}
		const { accountId, owner, origin, email, erase } = move;
		const step = 'erase' as const;
		const known = { accountId, owner, origin, ...(email && { email }) };
		await forgetMove({ step, ...known, ...erase });
		return 'kept';
	});
}

async function undo(
	move: Sending,
	taken: TakenMap
): Promise<'removed' | 'kept' | 'gone'> {
	await moveItem.setValue(move);
	const { accountId, created, alone, revision } = move;
	const login = await loginOf(move.owner);
	const server = connect(login);
	// Without a revision, the answer to its creation was lost before anything else
	// was sent. Found later, another device may have come first.
	const isMade = created && (alone || revision === undefined);
	const isOurs = (key: string, record: StoredRecord | null) => {
		const { by = [], isNew } = taken.get(key) ?? {};
		return !!record && (isMade || !!isNew) && by.includes(printOf(record));
	};
	const isBrought = (key: string, record: StoredRecord | null) =>
		key.startsWith(ACCOUNT)
			? isMade && accountPrint(record as never) === move.account
			: isOurs(key, record);
	for (let attempt = 1; attempt <= 3; attempt++) {
		const keys = await patiently(() => readKeys(login));
		// Deleted meanwhile, or it never arrived
		if (keys?.accountId !== accountId) return 'gone';
		if (revision !== undefined && keys.revision !== revision) return 'kept';
		// If the vaults are gone here, what is there may be all there is
		const isHere = await readSource(move).then(
			() => true,
			() => false
		);
		if (!isHere) return 'kept';
		const there = await fetchAll(server);
		const records = [...there.records];
		if (isMade && isAllBrought(records)) {
			try {
				await deleteKeys(seenAccount(accountId, there));
				return 'removed';
			} catch (error) {
				if (error instanceof ApiError && error.code === 'S-CF')
					continue;
				throw error;
			}
		}
		const changes = removals(there, isOurs);
		if (changes.length === 0) return created ? 'kept' : 'removed';
		const epochs = Object.fromEntries(
			[...there.vaults].map(([id, { epoch }]) => [id, epoch])
		);
		try {
			for (let i = 0; i < changes.length; i += MAX_CHANGES)
				await server.changes({
					epochs,
					changes: changes.slice(i, i + MAX_CHANGES),
					keys: keys.revision,
				});
		} catch (error) {
			// Another device uses the account since that look
			if (error instanceof ApiError && error.code === 'S-CF')
				return 'kept';
			throw error;
		}
	}
	return 'kept';

	// The vaults came with the account, before they were taken
	function isAllBrought(records: [string, StoredRecord | null][]) {
		return records.every(([key, record]) => isBrought(key, record));
	}
}

// Every one names what the server has now, which refuses if it has changed since
function removals(
	{ records, revisions, vaults }: Replica,
	isOurs: (key: string, record: StoredRecord | null) => boolean
): Change[] {
	const revision = (key: string) => revisions.get(key) ?? 0;
	const used = new Set<string | undefined>();
	for (const [key, record] of records)
		if (key.startsWith(ITEM) && !isOurs(key, record)) used.add(record?.v);
	const gone = [...records].flatMap(([key, record]) => {
		const id = key.slice(VAULT.length);
		return key.startsWith(VAULT) && isOurs(key, record) && !used.has(id)
			? [id]
			: [];
	});
	return [
		...[...records]
			.filter(
				([key, record]) =>
					key.startsWith(ITEM) &&
					isOurs(key, record) &&
					!gone.includes(record!.v!)
			)
			.map(([key]) => ({
				kind: 'deleteItem' as const,
				id: key.slice(ITEM.length),
				revision: revision(key),
			})),
		...gone.map((id) => ({
			kind: 'deleteVault' as const,
			id,
			revision: revision(VAULT + id),
			seq: vaults.get(id)!.seq,
		})),
	];
}
