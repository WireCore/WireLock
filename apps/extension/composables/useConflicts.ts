// What both sides have changed, for the user to choose: after a sync, during a
// move to the server, and between this browser and its cloud
import { onScopeDispose, getCurrentScope, shallowRef } from 'vue';
import {
	chooseSide,
	isHidden,
	type Choice,
	type Replica,
	writeMerge,
	type Side,
} from '@wirelock/client';
import {
	canKeepBoth,
	decided,
	openMerge,
	resolve,
	type Decision,
	type OpenMerge,
} from '../utils/afterSync';
import type { ReadableItem } from '../types/items';
import { titleOf } from '../utils/items';
import { openContent, openVaults } from '../utils/open';
import { StorageError, VAULT, parseRecords } from '../utils/records';
import { report } from '../utils/report';
import { createReplicaStore, isTooLarge } from '../utils/serverArea';
import { askForSync, statusItem } from '../utils/syncRunner';
import { storedMethod } from '../utils/vault';
import { useAuth, type Opened } from './useAuth';

// `isCopy` as in `openMerge`. `close`: false if it has changed meanwhile.
export interface ConflictSource {
	isCopy?: boolean;
	// In which area `read` would find a change
	area: 'local' | 'sync';
	read(): Promise<Replica>;
	close(
		merge: OpenMerge,
		decision: Decision,
		opened: Opened
	): Promise<boolean>;
}

const REVISION_START = Date.UTC(2026, 0, 1);

// Since when the server has its version: revisions follow its clock. Undefined if
// that cannot be true.
export function savedAt({ seen }: OpenMerge): number | undefined {
	const { revision } = seen.mark.theirs!;
	const time = REVISION_START + revision * 1000;
	return revision > 0 && time <= Date.now() ? time : undefined;
}

// `whole`: one version or the other, as they have nothing to compare
export type FieldName = Choice | 'whole';
export interface ConflictField {
	name: FieldName;
	mine: unknown;
	theirs: unknown;
}
export type Choices = Partial<Record<FieldName, Side>>;

// What the user chooses between
export function fieldsOf(merge: OpenMerge): ConflictField[] {
	const { mine, theirs } = merge;
	if (merge.kind === 'vault')
		return merge.mine === null || merge.theirs === null
			? [{ name: 'whole', mine, theirs }]
			: [{ name: 'name', mine, theirs }];
	const { conflicts = [] } = merge;
	if (
		!merge.mine ||
		!merge.theirs ||
		merge.mine.content.type !== merge.theirs.content.type ||
		merge.denied
	)
		return [{ name: 'whole', mine, theirs }];
	return conflicts.map((name) => {
		const [a, b] = [merge.mine!, merge.theirs!].map((entry) => {
			if (name === 'vault')
				return {
					vault: entry.v,
					parentId: entry.content.parentId ?? null,
					tags: Reflect.get(entry.content, 'tags') as unknown,
				};
			if (name === 'trash') return entry.t;
			if (name === 'other')
				return (merge.others ?? []).map(
					(other) => Reflect.get(entry.content, other) as unknown
				);
			return Reflect.get(entry.content, name) as unknown;
		});
		return { name, mine: a, theirs: b };
	});
}

// Undefined: it does not open
export function nameOf(merge: OpenMerge): string | undefined {
	if (merge.kind === 'vault') return merge.mine ?? merge.theirs ?? undefined;
	const content = (merge.mine ?? merge.theirs)?.content;
	if (!content) return undefined;
	return 'name' in content ? content.name : titleOf(content as ReadableItem);
}

// What was chosen in `before`, where neither side has changed since. Not of a
// whole version: one which does not open looks like any other.
export function keptChoices(
	before: OpenMerge,
	after: OpenMerge,
	choices: Choices
): Choices {
	const old = new Map(fieldsOf(before).map((field) => [field.name, field]));
	const kept = fieldsOf(after).flatMap((field) => {
		const side = Reflect.get(choices, field.name);
		if (!side) return [];
		return field.name !== 'whole' &&
			JSON.stringify(old.get(field.name)) === JSON.stringify(field)
			? [[field.name, side] as const]
			: [];
	});
	return Object.fromEntries(kept);
}

function decisionFor(merge: OpenMerge, choices: Choices): Decision {
	const names = fieldsOf(merge).map(({ name }) => name);
	const sideOf = (name: FieldName): Side => {
		const side = Reflect.get(choices, name);
		if (!side) throw new Error('Not chosen');
		return side;
	};
	if (merge.kind === 'vault' || names[0] === 'whole') return sideOf(names[0]);
	const { mine, theirs, merged, conflicts = [], others } = merge;
	const { entry, from } = chooseSide(
		{ merged: merged!, conflicts, others },
		{ mine: mine!, theirs: theirs!, side: sideOf }
	);
	return from ?? entry;
}

// The vault in which the entry lies with these choices, as far as they tell
function vaultAfter(merge: OpenMerge, choices: Choices): string | undefined {
	if (merge.kind === 'vault') return undefined;
	const { record, mark } = merge.seen;
	const isOpen = fieldsOf(merge).some(({ name }) =>
		['vault', 'whole'].includes(name)
	);
	if (!isOpen) return merge.merged?.v;
	const side = choices.vault ?? choices.whole;
	return side && (side === 'mine' ? record : mark.theirs!.record!).v;
}

// The copy of the server on this device, with what a sync or a move has found
export function serverSource(): ConflictSource {
	const store = createReplicaStore();
	return {
		area: 'local',
		read: () => store.read(),
		async close(merge, decision, opened) {
			const result = await resolve(
				await store.read(),
				merge,
				decision,
				opened
			);
			if (!result) return false;
			const { record, added, vaultKey } = result;
			if ([record, ...added.values()].some(isTooLarge))
				throw new StorageError('tooLarge');
			const isDone = await writeMerge(
				store,
				merge.key,
				merge.seen,
				record,
				vaultKey,
				added
			).catch((error: unknown) => {
				throw /quota/i.test(String(error))
					? new StorageError('deviceFull')
					: error;
			});
			// Also if nothing is left to send: more may have waited for this
			if (isDone && (await storedMethod()) === 'server')
				void askForSync(true);
			return isDone;
		},
	};
}

// What is opened here goes with the component which asked for it
export function useConflicts(source = serverSource()) {
	const auth = useAuth();
	const opened = (): Opened => {
		const { userKey, accountId } = auth;
		if (!userKey.value || !accountId.value)
			throw new StorageError('locked');
		return { userKey: userKey.value, accountId: accountId.value };
	};

	// Undefined until they are read
	const merges = shallowRef<OpenMerge[]>();
	// Those which nobody can look at before the next sync. `vaults`: the keys of
	// the vault records which have to open for it.
	const waiting = shallowRef<{ key: string; vaults: string[] }[]>([]);
	// By id, of the folders, tags and vaults which the versions name
	const names = shallowRef(new Map<string, string>());
	let replica: Replica | undefined;
	let lost: string[] = [];

	async function read() {
		const keys = opened();
		const now = await source.read();
		const open = [...now.marks]
			.filter(([key, { theirs }]) => theirs && now.records.get(key))
			.filter(
				([key]) =>
					key.startsWith(VAULT) ||
					!isHidden(now, now.records.get(key)!.v!)
			)
			.map(([key]) => key);
		const found = await Promise.all(
			open.map((key) => openMerge(now, key, keys, source.isCopy))
		);
		const all = found
			.filter((merge) => merge !== null)
			.filter((merge) => decided(merge) === undefined)
			.sort((a, b) => (nameOf(a) ?? '').localeCompare(nameOf(b) ?? ''));
		const known = await namesIn(now, all, keys);
		replica = now;
		lost = (await statusItem.getValue()).lostVaults ?? [];
		names.value = known;
		waiting.value = open
			.filter((_, i) => !found.at(i))
			.map((key) => ({
				key,
				vaults: key.startsWith(VAULT)
					? [key]
					: [
							now.records.get(key),
							now.marks.get(key)?.theirs?.record,
						].map((record) => VAULT + record?.v),
			}));
		merges.value = all;
	}

	// One at a time; a change meanwhile reads everything again
	let running: Promise<void> | undefined;
	let again = false;
	function refresh(): Promise<void> {
		again = true;
		return (running ??= (async () => {
			try {
				while (again) {
					again = false;
					await read();
				}
			} finally {
				running = undefined;
			}
		})());
	}

	async function close(
		merge: OpenMerge,
		decision: Decision
	): Promise<boolean> {
		if (await source.close(merge, decision, opened())) return true;
		await refresh();
		return false;
	}

	// The server has it no more, and nothing in it is sent
	const isLost = (vault: string): boolean => {
		if (!replica || source.isCopy || replica.vaults.has(vault))
			return false;
		const { base } = replica.marks.get(VAULT + vault) ?? {};
		return base !== null || lost.includes(vault);
	};

	const onChanged = (changes: Record<string, unknown>, area: string) => {
		const isConcerned = Object.keys(changes).some(
			(key) =>
				(key.startsWith('srv:') && key.includes(':wl1:')) ||
				(source.isCopy && key.startsWith('wl1:'))
		);
		if (
			merges.value &&
			isConcerned &&
			['local', source.area].includes(area)
		)
			void refresh().catch(report);
	};
	if (getCurrentScope()) {
		browser.storage.onChanged.addListener(onChanged);
		onScopeDispose(() =>
			browser.storage.onChanged.removeListener(onChanged)
		);
	}

	return {
		merges,
		waiting,
		names,
		refresh,
		canKeepBoth: (merge: OpenMerge) =>
			!!replica &&
			canKeepBoth(replica, merge) &&
			!isLost(merge.seen.record.v!),
		// Id of the vault in which the entry would stay on this device alone
		lostVault: (merge: OpenMerge, choices: Choices) => {
			const vault = vaultAfter(merge, choices);
			return vault && isLost(vault) ? vault : undefined;
		},
		// False: there is a newer version, which `merges` has now
		settle: (merge: OpenMerge, choices: Choices) =>
			close(merge, decisionFor(merge, choices)),
		keepBoth: async (merge: OpenMerge): Promise<boolean> => {
			if (!replica || !canKeepBoth(replica, merge))
				throw new Error('Cannot keep both');
			return close(merge, 'both');
		},
	};
}

async function namesIn(
	{ records }: Replica,
	merges: OpenMerge[],
	opened: Opened
): Promise<Map<string, string>> {
	const parsed = parseRecords(
		Object.fromEntries([...records].filter(([, record]) => record))
	);
	const vaults = await openVaults(parsed, opened);
	const names = new Map([...vaults].map(([id, { name }]) => [id, name]));
	const ids = merges.flatMap((merge) =>
		merge.kind === 'vault'
			? []
			: [merge.mine, merge.theirs].flatMap((entry) => {
					const { parentId, tags = [] } = (entry?.content ?? {}) as {
						parentId?: string | null;
						tags?: string[];
					};
					return parentId ? [parentId, ...tags] : tags;
				})
	);
	for (const id of new Set(ids)) {
		const record = parsed.items.get(id);
		const content = record && (await openContent(id, record, vaults));
		if (content && 'name' in content) names.set(id, content.name);
	}
	return names;
}
