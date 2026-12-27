// Three devices, one account and a bad network. What the users did is written
// down apart from the code under test: which value replaced which, and what
// somebody saw when they deleted something. At the end nothing may be missing
// that nobody has replaced, deleted or been asked about.
import type { BookmarkContent } from '@wirelock/core';
import { ITEM, VAULT, ACCOUNT } from '../src/draft.ts';
import {
	ApiError,
	createApi,
	mergeEntry,
	syncOnce,
	Unreachable,
	writeMerge,
	type Entry,
	type SyncResult,
} from '../src/index.ts';
import { equal } from '../src/merge.ts';
import { same } from '../src/settle.ts';
import type { StoredRecord } from '../src/types.ts';
import {
	ACCOUNT_ID,
	accountRecord,
	contentOf,
	Device,
	id,
	nameOf,
	open,
	resetNonce,
	seal,
	vaultRecord,
} from './device.ts';

export interface Backend {
	fetch(url: string, init: RequestInit): Promise<Response>;
	// The clock of the server, in seconds since 2026
	setTime(seconds: number): void;
	// Creates the account with these vaults
	setup(vaults: { id: string; key: string; name: string }[]): Promise<void>;
	snapshot(): Promise<unknown>;
	restore(snapshot: unknown): Promise<void>;
	purge(id: string): Promise<void>;
	// Entries as the server has them, by id, without tombstones
	entries(): Promise<
		{
			id: string;
			v: string;
			t: number | null;
			d: string;
			revision: number;
		}[]
	>;
	// Makes the account full or lets it have room again; absent: never full
	fill?(full: boolean): void;
}

interface Write {
	field: string;
	value: string;
	saw: string[];
	// One side of a conflict, instead of something new
	chosen?: true;
	// Moved while in the trash, which says nothing about whether it is to live
	inTrash?: true;
}
interface Deletion {
	t: number | null;
	view: Set<string>;
	// The vault whose trash it is in
	at?: string;
	// Not into the trash
	forGood?: true;
	vault?: string;
	by?: number;
	withdrawn?: boolean;
}
interface History {
	writes: Write[];
	deletions: Deletion[];
	// Out of the trash, by the time of deletion
	restorations: { t: number; by: number }[];
	reported: Set<string>;
	untagged: Set<string>;
	// Tags do not follow into another vault
	left: Set<string>;
	// Untagged, but the other side of a merge between two vaults had it
	returned: Set<string>;
	// Not on the server nor on any device, after a restore or a lost device
	vanished: Set<string>;
	// No version of it at all
	isLost: boolean;
	imports: number;
	// The backup had another state of it than the server just before
	rewound: boolean;
	// It is older than a restore: a device that has not synced since cannot tell
	// whether a deletion is the newer state, and then the entry stays
	restored: boolean;
	// For good, after which older states can come back
	purged: boolean;
	// Back for a reason: deleted elsewhere while a request with it had no answer
	// (15 c), or a user has chosen a side which is not in the trash
	revived: boolean;
	// Some device does not know whether its change arrived
	unsure: boolean;
}

export interface Outcome {
	problems: string[];
	counts: Record<string, number>;
	final: string[];
}

export function random(seed: number) {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

class Killed extends Error {}

export async function runWorld(
	seed: number,
	steps: number,
	backend: Backend,
	log: (line: string) => void = () => undefined
): Promise<Outcome> {
	resetNonce();
	const rng = random(seed);
	const chance = (p: number) => rng() < p;
	const pick = <T>(list: T[]): T => list[Math.floor(rng() * list.length)]!;
	const problems: string[] = [];
	const counts: Record<string, number> = {};
	const count = (name: string) => (counts[name] = (counts[name] ?? 0) + 1);
	const histories = new Map<string, History>();
	const nameWrites = new Map<string, Write[]>();
	const reportedNames = new Set<string>();
	const deletedVaults = new Set<string>();
	const vanishedNames = new Set<string>();
	const late: { url: string; init: RequestInit }[] = [];
	const withRestore = chance(0.5);
	let snapshot: unknown;
	let calm = false;
	let tokens = 0;
	const token = (name: string) => `${name}${++tokens}`;
	let clock = 1_000;
	let seconds = 1_000;
	// Of its own, so that the time does not change what the devices do
	const ticks = random(~seed);
	const pass = (time: number) => backend.setTime((seconds += time));
	pass(0);
	// Which devices have changed an entry since the backup
	const changed = new Map<string, Set<number>>();
	let backup = new Map<string, StoredRecord & { revision: number }>();
	// After a restore, entries which only one device had changed, with those
	// devices which must not be asked about them
	const promised = new Map<string, number[]>();

	const first = [id('vault-a'), id('vault-b')].map((vault) => ({
		id: vault,
		record: vaultRecord(vault),
	}));
	await backend.setup(
		first.map(({ id, record: { key, name } }) => ({ id, key, name }))
	);
	for (const { id } of first)
		nameWrites.set(id, [{ field: 'name', value: id, saw: [] }]);

	const historyOf = (item: string): History => {
		let history = histories.get(item);
		if (!history) {
			history = {
				writes: [],
				deletions: [],
				restorations: [],
				reported: new Set(),
				untagged: new Set(),
				left: new Set(),
				returned: new Set(),
				vanished: new Set(),
				isLost: false,
				imports: 0,
				rewound: false,
				restored: false,
				purged: false,
				revived: false,
				unsure: false,
			};
			histories.set(item, history);
		}
		return history;
	};
	// `by` -1: the server
	const touch = (item: string, by: number) => {
		changed.set(item, (changed.get(item) ?? new Set()).add(by));
		promised.delete(item);
	};
	const viewOf = ({ content }: Entry): Map<string, string> => {
		const { title, note, parentId, tags = [] } = content as BookmarkContent;
		return new Map([
			['title', title],
			['note', note ?? ''],
			['parentId', parentId ?? ''],
			...tags.map((tag) => [tag, tag] as const),
		]);
	};

	const markUnsure = ({ body }: RequestInit) => {
		const { changes } = JSON.parse(body as string) as {
			changes: { kind: string; id: string }[];
		};
		for (const { kind, id } of changes)
			if (kind === 'item') historyOf(id).unsure = true;
	};

	// The device does not know whether its entry arrived, and the server has it in
	// the trash, or not any more
	async function noteRevived({ marks }: Device) {
		const stored = new Map((await backend.entries()).map((e) => [e.id, e]));
		for (const [key, { sent }] of marks) {
			if (!key.startsWith(ITEM) || !sent || sent.t != null) continue;
			const item = key.slice(ITEM.length);
			const there = stored.get(item);
			if (!there || there.t !== null) historyOf(item).revived = true;
		}
	}

	const devices = [0, 1, 2].map((number) => {
		const device = new Device();
		// It has signed in, which brings the keys
		device.records.set(ACCOUNT + ACCOUNT_ID, accountRecord as object);
		const state = { number, device, offline: false, syncing: false };
		const api = createApi(
			'https://sync.example.com',
			async () => 'token',
			async (url, init) => {
				if (calm) {
					const response = await backend.fetch(url, init);
					await noteRevived(device);
					return response;
				}
				const isChange = url.endsWith('/changes');
				if (chance(0.15)) act(state);
				await meanwhile();
				const luck = rng();
				if (state.offline || luck < 0.08)
					throw new TypeError('offline');
				if (luck < 0.11) {
					count('busy');
					return Response.json({ code: 'RL' }, { status: 429 });
				}
				if (luck < 0.17 && isChange) {
					count('late');
					markUnsure(init);
					late.push({ url, init });
					throw new TypeError('timeout');
				}
				const response = await backend.fetch(url, init);
				await noteRevived(device);
				if (isChange && response.ok) {
					const { results } = (await response.clone().json()) as {
						results: { code?: string }[];
					};
					for (const { code } of results) if (code) count(code);
				}
				if (luck < 0.3) {
					count('lost');
					if (isChange) markUnsure(init);
					throw new TypeError('reset');
				}
				if (chance(0.15)) act(state);
				await meanwhile();
				return response;
			}
		);
		device.beforeApply = () => {
			// It writes several times, and another device acts in between
			settleDeletions(state);
			if (!calm && state.syncing && chance(0.03)) {
				count('killed');
				for (const [key, { sent }] of device.marks)
					if (key.startsWith(ITEM) && sent !== undefined)
						historyOf(key.slice(ITEM.length)).unsure = true;
				throw new Killed();
			}
		};
		return { ...state, state, api };
	});
	type State = (typeof devices)[number]['state'];

	// During the request of one device, another one can do something
	let isBusy = false;
	async function meanwhile() {
		if (isBusy || !chance(0.15)) return;
		isBusy = true;
		const free = devices.filter(({ state }) => !state.syncing);
		const other = pick(free);
		for (let i = 0; i < 3; i++) act(other.state);
		await sync(other);
		await merge(other);
		if (chance(0.05)) await restore();
		isBusy = false;
	}

	const note = (state: State, text: string) =>
		log(`device ${state.number}: ${text}`);

	function write(
		item: string,
		before: Entry | undefined,
		field: string,
		value: string,
		saw = before ? [viewOf(before).get(field)!] : []
	) {
		historyOf(item).writes.push({ field, value, saw });
	}

	function liveVaults(device: Device) {
		return device.list(VAULT);
	}

	function create(state: State, item: string, title: string, text: string) {
		const { device } = state;
		const vaults = liveVaults(device);
		if (vaults.length === 0) return;
		touch(item, state.number);
		const v = pick(vaults);
		const parentId = `${item}@${v}`;
		const content: BookmarkContent = {
			type: 'bookmark',
			title,
			url: 'https://example.com',
			note: text,
			parentId,
			createdAt: 1,
		};
		write(item, undefined, 'title', title);
		write(item, undefined, 'note', text);
		// Perhaps once more, after it was deleted here
		const gone = historyOf(item).deletions.flatMap(({ view }) => [...view]);
		write(item, undefined, 'parentId', parentId, gone);
		device.save(ITEM + item, seal(item, v, device.vault(v)!, content));
		note(state, `create ${item} in ${v}`);
	}

	function trash(state: State, item: string, entry: Entry) {
		const t = ++clock;
		const view = new Set(viewOf(entry).values());
		const by = state.number;
		historyOf(item).deletions.push({ t, view, at: entry.v, by });
		const { device } = state;
		device.save(ITEM + item, { ...device.records.get(ITEM + item), t });
		note(state, `trash ${item} ${t}`);
	}

	function move(state: State, item: string, entry: Entry, v: string) {
		const { device } = state;
		touch(item, state.number);
		const parentId = `${token('place')}@${v}`;
		const history = historyOf(item);
		write(item, entry, 'parentId', parentId);
		tagsOf(entry).forEach((tag) => history.left.add(tag));
		// Moved in the trash: it stays deleted
		if (entry.t != null) {
			history.writes.at(-1)!.inTrash = true;
			for (const { t, by, view } of history.deletions)
				// Or it is back in there with the `t` of an earlier time
				if (t === entry.t || by === state.number) view.add(parentId);
		}
		const content = { ...entry.content, parentId } as BookmarkContent;
		delete content.tags;
		device.save(
			ITEM + item,
			seal(item, v, device.vault(v)!, content, entry.t)
		);
		note(state, `move ${item} to ${v} ${parentId}`);
	}

	// One thing a user does
	function act(state: State) {
		const { device } = state;
		const items = device.list(ITEM);
		const luck = rng();
		if (luck < 0.17 || items.length === 0) {
			const item = id(token('item'));
			return create(state, item, token('title'), token('note'));
		}
		if (luck < 0.2) {
			// The same backup on several devices
			const item = id(`backup${Math.floor(rng() * 3)}`);
			if (device.records.get(ITEM + item)) return;
			historyOf(item).imports++;
			count('import');
			return create(state, item, `title-${item}`, `note-${item}`);
		}
		if (luck < 0.24) return actOnVault(state);
		const item = pick(items);
		const entry = device.open(item)!;
		const history = historyOf(item);
		const vault = device.vault(entry.v)!;
		touch(item, state.number);
		const isTrashed = entry.t != null;
		if (isTrashed) {
			if (luck < 0.7) {
				history.restorations.push({ t: entry.t!, by: state.number });
				const record = { ...device.records.get(ITEM + item) };
				delete record.t;
				device.save(ITEM + item, record);
				note(state, `restore ${item} ${entry.t}`);
			} else {
				const view = new Set(viewOf(entry).values());
				history.deletions.push({ t: entry.t!, view, forGood: true });
				history.purged = true;
				device.save(ITEM + item, null);
				note(state, `purge ${item}`);
			}
			return;
		}
		if (luck < 0.62) {
			const field = chance(0.5) ? 'title' : 'note';
			const value = token(field);
			write(item, entry, field, value);
			const content = {
				...entry.content,
				[field]: value,
			} as BookmarkContent;
			device.save(ITEM + item, seal(item, entry.v, vault, content));
			note(state, `edit ${item} ${value}`);
		} else if (luck < 0.72) {
			const { tags = [], ...content } = entry.content as BookmarkContent;
			let next: string[];
			if (tags.length > 0 && chance(0.5)) {
				const gone = pick(tags);
				history.untagged.add(gone);
				next = tags.filter((tag) => tag !== gone);
				note(state, `untag ${item} ${gone}`);
			} else {
				const tag = token('tag');
				write(item, undefined, tag, tag);
				next = [...tags, tag];
				note(state, `tag ${item} ${tag}`);
			}
			device.save(
				ITEM + item,
				seal(item, entry.v, vault, { ...content, tags: next })
			);
		} else if (luck < 0.82) {
			const others = liveVaults(device).filter((v) => v !== entry.v);
			if (others.length > 0) move(state, item, entry, pick(others));
		} else trash(state, item, entry);
	}

	function actOnVault(state: State) {
		const { device } = state;
		const vaults = liveVaults(device);
		if (vaults.length < 2 || chance(0.3)) {
			const vault = id(token('vault'));
			nameWrites.set(vault, [{ field: 'name', value: vault, saw: [] }]);
			device.save(VAULT + vault, vaultRecord(vault));
			return note(state, `create vault ${vault}`);
		}
		const vault = pick(vaults);
		if (chance(0.5)) {
			const record = device.vault(vault)!;
			const name = token('name');
			nameWrites
				.get(vault)!
				.push({ field: 'name', value: name, saw: [nameOf(record)] });
			device.save(VAULT + vault, vaultRecord(name, record.key));
			return note(state, `rename ${vault} ${name}`);
		}
		// The first one stays. A device without any vault left from before cannot
		// notice that the server was restored.
		if (vault !== first[0]!.id) deleteVault(state, vault);
	}

	function deleteVault(state: State, vault: string) {
		const { device, number } = state;
		count('deleteVault');
		note(state, `delete ${vault}`);
		// Those of an earlier time are done, and the vault came back since
		for (const { deletions } of histories.values())
			for (const deletion of deletions)
				if (deletion.vault === vault && deletion.by === number)
					delete deletion.vault;
		for (const item of device.list(ITEM)) {
			if (device.records.get(ITEM + item)!.v !== vault) continue;
			const entry = device.open(item)!;
			const view = new Set(viewOf(entry).values());
			const t = entry.t ?? null;
			historyOf(item).purged = true;
			touch(item, number);
			device.save(ITEM + item, null);
			// If the vault comes back, then with what was sent last
			const mark = device.marks.get(ITEM + item);
			const last = mark && (mark.sent ?? mark.base);
			// While a request is under way, it can still be refused as a whole
			const sure = state.syncing ? mark?.base : last;
			const viewIn = (record: StoredRecord | null | undefined) =>
				new Set(
					record?.v === vault
						? viewOf({
								v: vault,
								content: contentOf(record.d!),
							}).values()
						: []
				);
			const back = viewIn(last);
			const sureView = viewIn(sure);
			const history = historyOf(item);
			const { deletions } = history;
			// Nor does it come back out of the trash, if that was not sent
			const unsent = [last?.t, sure?.t].filter((old) => old !== t);
			history.restorations = history.restorations.filter(
				(back) => back.by !== number || !unsent.includes(back.t)
			);
			const rest = new Set(
				[...view].filter(
					(value) => !(back.has(value) && sureView.has(value))
				)
			);
			if (back.size > 0)
				deletions.push({ t, view, forGood: true, vault, by: number });
			if (rest.size > 0) deletions.push({ t, view: rest, forGood: true });
		}
		// A name which was not sent does not come back
		reportedNames.add(nameOf(device.vault(vault)!));
		deletedVaults.add(vault);
		device.save(VAULT + vault, null);
	}

	// What the sync has made of the vaults a user deleted
	function settleDeletions({ device, number }: State) {
		for (const [item, { deletions }] of histories) {
			const record = device.records.get(ITEM + item);
			const mark = device.marks.get(ITEM + item);
			for (const deletion of deletions) {
				const { vault, view, by, t } = deletion;
				if (!vault || by !== number) continue;
				// Back by itself, and not with its vault
				if (record && !device.vault(vault)) delete deletion.vault;
				// Gone on both sides, so nothing brings it back
				if (!record && !mark) delete deletion.vault;
				// Another device wrote instead of what was sent last
				if (record || !mark?.base || mark.sent) continue;
				const { v, d } = mark.base as Required<StoredRecord>;
				const known = new Set(
					viewOf({ v, content: contentOf(d) }).values()
				);
				const rest = [...view].filter((value) => !known.has(value));
				if (rest.length === 0) continue;
				rest.forEach((value) => view.delete(value));
				deletions.push({ t, view: new Set(rest), forGood: true });
			}
		}
	}

	async function sync({ api, device, state }: (typeof devices)[number]) {
		state.syncing = true;
		let result: SyncResult;
		try {
			result = await syncOnce(api, device);
		} catch (error) {
			const expected =
				error instanceof Killed ||
				error instanceof Unreachable ||
				(error instanceof ApiError && error.code === 'RL');
			if (!expected || (calm && !(error instanceof Unreachable)))
				problems.push(`sync failed: ${String(error)}`);
			note(state, `sync failed: ${String(error)}`);
			return undefined;
		} finally {
			state.syncing = false;
			settleDeletions(state);
			for (const [
				key,
				{ revision, base, sent, theirs },
			] of device.marks) {
				const list = [
					device.records.get(key),
					base,
					sent,
					theirs?.record,
				];
				note(
					state,
					`  mark ${key} ${revision} ${list.map(short).join(' | ')}`
				);
			}
		}
		note(state, `synced ${JSON.stringify(result)}`);
		if (result.toReseal.length > 0) problems.push('another vault key');
		for (const vault of result.toConfirm) {
			count('toConfirm');
			const onServer = (await backend.entries()).map(({ id }) => id);
			for (const [item, history] of histories) {
				const shown = device.records.get(ITEM + item);
				// What never arrived does not come back with its vault
				if (!onServer.includes(item) && !shown) continue;
				// Moved away meanwhile, so it was not about this vault
				if (shown && shown.v !== vault) continue;
				for (const deletion of history.deletions) {
					if (deletion.vault !== vault) continue;
					if (deletion.by !== state.number) continue;
					deletion.withdrawn = true;
				}
				// One that was removed by itself before does
				if (shown) history.unsure = history.revived = true;
			}
			if (device.vault(vault) && chance(0.5)) deleteVault(state, vault);
		}
		for (const vault of result.lostVaults) rescue(state, vault);
		return result;
	}

	// Unsent entries of a vault which another device has deleted
	function rescue(state: State, vault: string) {
		const { device } = state;
		count('rescue');
		let target = liveVaults(device).find((v) => v !== vault);
		if (!target) {
			target = id(token('vault'));
			nameWrites.set(target, [{ field: 'name', value: target, saw: [] }]);
			device.save(VAULT + target, vaultRecord(target));
		}
		for (const item of device.list(ITEM)) {
			const entry = device.open(item)!;
			if (entry.v === vault) move(state, item, entry, target);
		}
		const isOpen = [...device.marks.values()].some(
			({ theirs }) => theirs?.record?.v === vault
		);
		// The key of what waits for a merge
		if (!isOpen && device.marks.get(VAULT + vault)?.base === null)
			device.save(VAULT + vault, null);
	}

	// What an unlocked page does with `toMerge`
	async function merge({ device, state }: (typeof devices)[number]) {
		for (const [key, mark] of (await device.read()).marks) {
			const record = device.records.get(key);
			if (!mark.theirs?.record || !record) continue;
			const seen = { record, mark };
			const theirs = mark.theirs.record;
			if (key.startsWith(VAULT)) {
				const names = [nameOf(record), nameOf(theirs)];
				count('names');
				const name = token('name');
				const vault = key.slice(VAULT.length);
				const next = vaultRecord(name, theirs.key);
				if (!(await writeMerge(device, key, seen, next, next.key)))
					problems.push('merge of a vault refused');
				nameWrites
					.get(vault)!
					.push({ field: 'name', value: name, saw: names });
				names.forEach((n) => reportedNames.add(n));
				continue;
			}
			const item = key.slice(ITEM.length);
			const read = (stored: StoredRecord) =>
				open(item, stored, device.vault(stored.v!));
			// Deleted here once more: the next sync brings it back
			if (!device.vault(theirs.v!)) continue;
			const mine = read(record);
			const other = read(theirs);
			const [base, sent] = [mark.base, mark.sent].map((old) =>
				!old || device.vault(old.v!) ? old && read(old) : 'gone'
			);
			// Their vault was deleted, and its key with it
			const isGone = base === 'gone' || sent === 'gone';
			const { merged, conflicts, from } = isGone
				? mergeEntry(null, undefined, mine, other)
				: mergeEntry(base!, sent, mine, other);
			note(
				state,
				`merge ${item} ${conflicts.join()} ${JSON.stringify(merged)}`
			);
			if (!calm && chance(0.1)) act(state);
			if (!device.vault(merged.v)) continue;
			const history = historyOf(item);
			const pending: Write[] = [];
			const [a, b] = [viewOf(mine), viewOf(other)];
			const content = { ...merged.content } as BookmarkContent;
			if (
				conflicts.length > 0 &&
				promised.get(item)?.includes(state.number)
			)
				problems.push(`${item}: device ${state.number} was asked`);
			for (const conflict of conflicts) {
				count('conflict');
				const field = conflict === 'vault' ? 'parentId' : conflict;
				const both = [a.get(field)!, b.get(field)!];
				if (
					base &&
					!sent &&
					!isGone &&
					!history.rewound &&
					!history.purged &&
					!history.imports &&
					!isConcurrent(history, both)
				)
					problems.push(`no conflict: ${item} ${both.join(' ')}`);
				if (chance(0.5)) {
					const mayTake = both.filter(
						(value) =>
							field !== 'parentId' ||
							value.endsWith(`@${merged.v}`)
					);
					const value = pick(mayTake);
					Object.assign(content, { [field]: value });
					const saw = both.filter((other) => other !== value);
					pending.push({ field, value, saw, chosen: true });
					count('chosen');
				} else {
					const value =
						field === 'parentId'
							? `${token('place')}@${merged.v}`
							: token(field);
					Object.assign(content, { [field]: value });
					pending.push({ field, value, saw: both });
				}
				// The tags of the other vault go with it
				if (conflict === 'vault')
					pending.at(-1)!.saw.push(...tagsOf(mine), ...tagsOf(other));
			}
			const { v, t } = merged;
			let next: StoredRecord;
			// Chosen on one side only: that one as it is
			const isLike = (entry: Entry) =>
				entry.v === v && equal(entry.content, content);
			const side = isLike(other)
				? theirs
				: isLike(mine)
					? record
					: conflicts.length === 0 &&
						from &&
						(from === 'mine' ? record : theirs);
			if (side) {
				if (conflicts.length > 0) count('oneSide');
				next = { ...side };
				delete next.t;
				if (t != null) next.t = t;
			} else next = seal(item, v, device.vault(v)!, content, t);
			const { key: opened } = device.vault(v)!;
			if (await writeMerge(device, key, seen, next, opened)) {
				count('merged');
				touch(item, state.number);
				history.writes.push(...pending);
				if (mine.v !== other.v)
					for (const tag of [...tagsOf(mine), ...tagsOf(other)]) {
						const isIn = content.tags?.includes(tag);
						history[isIn ? 'returned' : 'left'].add(tag);
					}
				// Whoever chose the deleted side wants it back
				if (t == null && pending.some(({ chosen }) => chosen)) {
					history.revived = true;
					for (const { t } of [mine, other])
						if (t != null)
							history.restorations.push({ t, by: state.number });
				}
				// Merged in the trash: it stays deleted
				for (const deletion of history.deletions)
					if (t != null)
						pending.forEach(({ value }) =>
							deletion.view.add(value)
						);
				pending.forEach(({ saw }) =>
					saw.forEach((value) => history.reported.add(value))
				);
			} else count('mergeRefused');
		}
	}

	for (let step = 0; step < steps; step++) {
		// Often several things within one second
		pass(Math.max(0, Math.floor(ticks() * 5) - 2));
		const it = pick(devices);
		const luck = rng();
		if (luck < 0.45) act(it.state);
		else if (luck < 0.75) await sync(it);
		else if (luck < 0.87) await merge(it);
		else if (luck < 0.91) it.state.offline = !it.state.offline;
		else if (luck < 0.95) {
			const [request] = late.splice(Math.floor(rng() * late.length), 1);
			if (request) {
				log(`late ${request.init.body as string}`);
				await backend.fetch(request.url, request.init);
			}
		} else if (luck < 0.965) {
			const trashed = (await backend.entries()).filter(
				(e) => e.t !== null
			);
			if (trashed.length > 0) await purge(pick(trashed).id);
		} else if (luck < 0.975) backend.fill?.(chance(0.5));
		else if (luck < 0.985) {
			snapshot = await backend.snapshot();
			changed.clear();
			backup = new Map((await backend.entries()).map((e) => [e.id, e]));
		} else if (chance(0.4)) await restore();
	}

	// All versions of each entry, on the server and on the devices
	async function versions() {
		const copies = new Map<string, StoredRecord[]>();
		const add = (item: string, record?: StoredRecord | null) => {
			if (!record) return;
			copies.set(item, [...(copies.get(item) ?? []), record]);
		};
		for (const { id, v, t, d } of await backend.entries())
			add(id, { v, d, t });
		for (const { device } of devices) {
			for (const [key, record] of device.records)
				if (key.startsWith(ITEM)) add(key.slice(ITEM.length), record);
			for (const [key, { sent, theirs }] of device.marks) {
				if (!key.startsWith(ITEM)) continue;
				const item = key.slice(ITEM.length);
				[sent, theirs?.record, theirs?.server?.record].forEach((old) =>
					add(item, old)
				);
			}
		}
		return copies;
	}

	// What was there `before` and is lost with the backup and the replaced
	// device: nobody has it any more
	async function forget(before: Map<string, StoredRecord[]>) {
		const after = await versions();
		const names = new Set(
			devices.flatMap(({ device: { records, marks } }) =>
				[
					...records.values(),
					...[...marks.values()].flatMap(({ sent, theirs }) => [
						sent,
						theirs?.record,
						theirs?.server?.record,
					]),
				].map((record) => record?.name && nameOf(record))
			)
		);
		for (const { value } of [...nameWrites.values()].flat())
			if (!names.has(value)) vanishedNames.add(value);
		for (const [item, history] of histories) {
			const [old, all] = [before, after].map(
				(copies) => copies.get(item) ?? []
			) as [StoredRecord[], StoredRecord[]];
			const [had, has] = [old, all].map(
				(records) =>
					new Set(
						records.flatMap(({ v, d }) => [
							...viewOf({
								v: v!,
								content: contentOf(d!),
							}).values(),
						])
					)
			) as [Set<string>, Set<string>];
			history.isLost ||= old.length > 0 && all.length === 0;
			for (const { value } of history.writes)
				if (had.has(value) && !has.has(value))
					history.vanished.add(value);
			// Nor does anybody know that it was taken out of the trash
			history.restorations = history.restorations.filter(({ t }) => {
				const trashed = history.deletions
					.filter((deletion) => deletion.t === t)
					.flatMap(({ view }) => [...view]);
				// Neither in the trash nor older than that
				const isOut = ({ v, d, t: time }: StoredRecord) =>
					time !== t &&
					![
						...viewOf({ v: v!, content: contentOf(d!) }).values(),
					].some((value) =>
						trashed.some((newer) =>
							replaces(history.writes, newer, value)
						)
					);
				return !old.some(isOut) || all.some(isOut);
			});
		}
	}

	// What the server has, by id
	async function states() {
		const entries = await backend.entries();
		return new Map(
			entries.map(({ id, v, t, d }) => [id, [v, t, d].join()])
		);
	}

	async function restore() {
		if (!withRestore || !snapshot) return;
		log('restore the server');
		count('serverRestore');
		const versionsBefore = await versions();
		// The browser of a device is gone. All it had is on the server.
		const settled = devices.filter(
			({ state, device }) => !state.syncing && device.marks.size === 0
		);
		if (settled.length > 0 && chance(0.4)) {
			const { device, state } = pick(settled);
			count('replaced');
			note(state, 'is replaced');
			for (const map of [device.records, device.revisions, device.vaults])
				map.clear();
			device.records.set(ACCOUNT + ACCOUNT_ID, accountRecord as object);
		}
		const before = await states();
		await backend.restore(snapshot);
		await forget(versionsBefore);
		const after = await states();
		for (const [item, history] of histories) {
			history.restored = true;
			history.rewound ||= before.get(item) !== after.get(item);
		}
		pass(60);
		promised.clear();
		// A device may be about to store what the server had before
		if (!devices.some(({ state }) => state.syncing)) promise();
	}

	// Nobody is asked about an entry which only one device has changed since the
	// backup, as long as nobody changes it again. Except on a device which still
	// has it as in the backup and syncs after the change is back: it cannot know
	// which one is newer.
	function promise() {
		for (const [item, authors] of changed) {
			const [by] = authors;
			if (authors.size > 1 || by === -1) continue;
			const key = ITEM + item;
			const { device } = devices[by!]!;
			const newest = device.records.get(key);
			const mark = device.marks.get(key);
			const old = backup.get(item);
			const seen = (mark ?? { revision: device.revisions.get(key) ?? 0 })
				.revision;
			if (!newest || mark?.theirs || seen < (old?.revision ?? 0))
				continue;
			// Its own is a new one: it has never seen that of the backup
			if (old && mark?.base === null) continue;
			const has = (record: StoredRecord | undefined, other: Device) =>
				!!record &&
				!other.marks.has(key) &&
				contentIs(record, other.records.get(key));
			const others = devices.filter(({ number }) => number !== by);
			if (
				!others.every(
					({ device: other }) =>
						(!other.marks.has(key) && !other.records.has(key)) ||
						has(newest, other) ||
						has(old, other)
				)
			)
				continue;
			const informed = others.filter((o) => has(newest, o.device));
			// It does not know that they have it
			if (mark && informed.length > 0) continue;
			count('promised');
			promised.set(item, [by!, ...informed.map(({ number }) => number)]);
		}
	}

	async function purge(item: string) {
		touch(item, -1);
		const entry = (await backend.entries()).find((e) => e.id === item)!;
		const { d, v, t } = entry;
		const view = new Set(viewOf({ v, content: contentOf(d) }).values());
		historyOf(item).deletions.push({ t, view, forGood: true });
		historyOf(item).purged = true;
		log(`server purges ${item}`);
		await backend.purge(item);
	}

	calm = true;
	backend.fill?.(false);
	for (const { url, init } of late) await backend.fetch(url, init);
	let quiet = 0;
	for (let round = 0; round < 40 && quiet < 2; round++) {
		let moved = false;
		for (const it of devices) {
			const result = await sync(it);
			await merge(it);
			moved ||=
				!result ||
				result.pulled + result.pushed > 0 ||
				it.device.marks.size > 0;
		}
		quiet = moved ? 0 : quiet + 1;
	}
	if (quiet < 2) problems.push('not quiet at the end');

	const [one, ...others] = devices.map(({ device }) => device);
	const all = new Set(
		devices.flatMap(({ device }) => [...device.records.keys()])
	);
	for (const key of all) {
		for (const other of others) {
			const [a, b] = [one, other].map((d) => d!.records.get(key) ?? null);
			if (key.startsWith(ACCOUNT)) continue;
			if (!same(a!, b!)) problems.push(`devices differ: ${key}`);
		}
	}
	const onServer = await backend.entries();
	const final = new Map(onServer.map((entry) => [entry.id, entry]));
	const shown = one!.list(ITEM);
	if (shown.length !== final.size || !shown.every((item) => final.has(item)))
		problems.push('the server has other entries');
	for (const [item, history] of histories)
		check(item, history, one!.open(item));
	for (const vault of one!.list(VAULT)) {
		const name = nameOf(one!.vault(vault)!);
		const writes = nameWrites.get(vault)!;
		for (const { value } of writes) {
			if (value === name || reportedNames.has(value)) continue;
			if (vanishedNames.has(value)) continue;
			if (writes.some(({ saw }) => saw.includes(value))) continue;
			problems.push(`lost name ${value} of ${vault}`);
		}
	}

	function check(item: string, history: History, entry: Entry | undefined) {
		const { writes, deletions, reported, untagged, left } = history;
		const view = entry ? viewOf(entry) : new Map<string, string>();
		if (entry && !view.get('parentId')!.endsWith(`@${entry.v}`))
			problems.push(`${item} has the folder of another vault`);
		// What nobody has replaced and nobody was asked about
		const latest = writes.filter(
			({ value }) =>
				!reported.has(value) &&
				!untagged.has(value) &&
				!history.vanished.has(value) &&
				!writes.some(({ saw }) => saw.includes(value))
		);
		const open = latest.filter(({ value }) => !left.has(value));
		const isLive = !!entry && entry.t == null;
		const valid = deletions.filter(
			({ t, withdrawn }) =>
				!withdrawn && !history.restorations.some((back) => back.t === t)
		);
		const seen = (by: Deletion[]) =>
			open.every(
				({ value, inTrash }) =>
					inTrash || by.some(({ view }) => view.has(value))
			);
		if (!isLive) {
			const agreed = deletions.filter(
				(deletion) =>
					valid.includes(deletion) ||
					(deletion.forGood && !deletion.withdrawn)
			);
			const isLost = !entry && history.isLost && open.length === 0;
			if (!isLost && (valid.length === 0 || !seen(agreed)))
				problems.push(
					`${item} is gone, but nobody deleted that state: ${open
						.map(({ value }) => value)
						.join(' ')}; ${valid.length}`
				);
		} else if (
			!history.restored &&
			history.restorations.length === 0 &&
			history.imports === 0 &&
			!history.revived &&
			untagged.size === 0 &&
			deletions.every(({ withdrawn }) => !withdrawn) &&
			valid.some(({ view }) =>
				latest.every(({ value }) => view.has(value))
			)
		) {
			problems.push(`${item} is back`);
		}
		if (!entry) return;
		for (const { field, value } of open) {
			if (view.get(field) === value) continue;
			// Deleted with it, before another device's change brought it back
			if (
				deletions.some(
					(deletion) =>
						!deletion.withdrawn &&
						// A tombstone also ends what is in the trash
						(deletion.forGood ||
							(valid.includes(deletion) &&
								(history.purged ||
									deletedVaults.has(deletion.at!)))) &&
						deletion.view.has(value)
				)
			)
				continue;
			problems.push(`${item} has lost ${value}`);
		}
		if (history.restored || history.purged || history.unsure) return;
		for (const tag of untagged)
			if (view.has(tag) && !history.returned.has(tag))
				problems.push(`${item} has ${tag} again`);
	}

	return {
		problems,
		counts,
		final: [...final.values()]
			.map(({ id, v, t, d }) => `${id} ${v} ${t} ${d}`)
			.sort(),
	};
}

const contentIs = (a: StoredRecord, b?: StoredRecord | null) =>
	!!b && a.v === b.v && a.d === b.d && (a.t ?? null) === (b.t ?? null);

// For the log
const short = (record: StoredRecord | null | undefined) =>
	record?.d
		? `${record.v} ${JSON.stringify(contentOf(record.d))} t:${record.t}`
		: record && record.key
			? nameOf(record)
			: record === null
				? 'null'
				: '-';

const tagsOf = ({ content }: Entry) => (content as BookmarkContent).tags ?? [];

function isConcurrent({ writes }: History, [a, b]: string[]): boolean {
	// Chosen again, an old value is a new one
	if (writes.some(({ value, chosen }) => chosen && [a, b].includes(value)))
		return true;
	return !replaces(writes, a!, b!) && !replaces(writes, b!, a!);
}

// Whether whoever wrote `value` knew `other`, perhaps from an older one
function replaces(writes: Write[], value: string, other: string): boolean {
	const known = new Set([value]);
	// Grows while it is read
	for (const newer of known)
		for (const { value: written, saw, chosen } of writes)
			if (written === newer && !chosen) saw.forEach((v) => known.add(v));
	return value !== other && known.has(other);
}
