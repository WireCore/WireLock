// Three people with four devices, two vaults of an organisation and one that is
// deleted, a bad network, and an organisation that changes under their hands. Every
// value that somebody writes has a name of its own, and every content lists the names
// of all it was made from (`seen`). So a value is lost if no content lists it any
// more, unless somebody deleted a content that did.
import type { BookmarkContent } from '@wirelock/core';
import { ITEM, VAULT } from '../src/draft.ts';
import {
	ApiError,
	isHidden,
	isStorable,
	mergeEntry,
	Unreachable,
	writeMerge,
	writeMove,
	writeSealed,
	type SyncResult,
} from '../src/index.ts';
import type { ChangesRequest, StoredRecord } from '../src/types.ts';
import {
	contentOf,
	id,
	keyIn,
	nameIn,
	resetNonce,
	rewrap,
	sealName,
	sealShared,
	vaultRecord,
} from './device.ts';
import { FakeOrg } from './fakeOrg.ts';
import { newEpoch } from './fakeServer.ts';
import { Person } from './person.ts';
import { random } from './world.ts';

type Content = BookmarkContent & { seen: string[] };
const contentIn = ({ d }: { d?: string | null }) => contentOf(d!) as Content;

class Killed extends Error {}

const SHARED = ['one', 'two', 'gone'].map(id);
const RIGHTS = ['read', 'write', 'manage'] as const;

export async function runSharedWorld(
	seed: number,
	steps: number,
	log: (line: string) => void = () => undefined
): Promise<{ problems: string[]; counts: Record<string, number> }> {
	resetNonce();
	const rng = random(seed);
	const chance = (p: number) => rng() < p;
	const pick = <T>(list: readonly T[]): T =>
		list[Math.floor(rng() * list.length)]!;
	const problems = new Set<string>();
	const counts: Record<string, number> = {};
	const count = (name: string) => (counts[name] = (counts[name] ?? 0) + 1);
	let names = 0;
	const token = (name: string) => `${name}${++names}`;
	// Every value, and those in what somebody has deleted
	const written = new Set<string>();
	const renames = new Map<string, string>();
	const deleted = new Set<string>();
	const withRestore = seed % 4 === 0;
	let wasRestored = false;
	let calm = false;
	let seconds = 1_000;
	// Access as it is counts for a refusal only until the next change of it
	let generation = 0;
	// What was moved, with the copies: two devices can do it at once
	const copies = new Map<string, string[]>();
	// What a server had at some time: its vault can be deleted since
	const arrived = new Set<string>();
	const noteArrivals = ({ server }: Person) => {
		for (const items of [org.items, server.data.items])
			for (const item of items.keys())
				if (!planted.has(item)) arrived.add(item);
	};
	// Copies whose id somebody else took before they arrived
	const planted = new Set<string>();
	// The first title of what somebody made with an id that was known
	const strange = new Map<string, string>();
	// What somebody has removed: that goes without a copy
	const purged = new Set<string>();
	const copyIds = new Map<string, string>();
	// In a mark when the server went back to a backup the last time
	const waited = new Set<string>();
	let backup: Pick<FakeOrg, 'vaults' | 'items'> | undefined;
	const late: { person: Person; url: string; init: RequestInit }[] = [];

	const org = new FakeOrg();
	org.members.set('ann', { role: 'owner', resting: false });
	org.members.set('ben', { role: 'member', resting: false });
	org.members.set('cat', { role: 'admin', resting: false });
	org.teams.set('team', new Set(['cat']));
	for (const vault of SHARED)
		org.add(
			vault,
			{ 'member:ann': 'manage', 'member:ben': 'write', org: 'manage' },
			newEpoch()
		);
	org.vaults.get(SHARED[1]!)!.grants.set('team:team', 'write');

	const devices = ['ann', 'ben', 'cat', 'ben'].map((name, number) => {
		const person = new Person(name, org);
		return {
			...{ name, number, person, offline: false, syncing: false },
			own: id(`own-${name}`),
			// What the user has changed on it
			touched: new Set<string>(),
			// As a page has opened them, perhaps a while ago
			opened: new Map<string, StoredRecord>(),
			// Lost, and not told yet
			untold: new Set<string>(),
			// When it was told last
			told: new Map<string, number>(),
			refusals: new Set<string>(),
			// By the id of the entry, with the copy
			moves: new Map<string, string>(),
			// Copies moved once more, with the next one
			wentOn: new Map<string, string>(),
			result: undefined as SyncResult | undefined,
		};
	});
	type It = (typeof devices)[number];
	devices[3]!.person.server = devices[1]!.person.server;
	for (const { person, own } of devices.slice(0, 3)) {
		const { key, name } = vaultRecord(own);
		const state = { revision: 1, seq: 1, epoch: newEpoch() };
		person.server.pageSize = seed % 3 === 0 ? 1_000 : 2 + (seed % 5);
		person.server.withCurrent = seed % 5 !== 0;
		person.server.data.vaults.set(own, { id: own, key, name, ...state });
	}
	// An id is taken for everybody, also by an entry in a private vault of another
	for (const { person } of devices) {
		const { server } = person;
		server.foreign.has = (item) =>
			devices.some(
				(other) =>
					other.person.server !== server &&
					other.person.server.data.items.has(item)
			);
	}
	const note = ({ number }: It, text: string) =>
		log(`device ${number}: ${text}`);

	for (const it of devices) {
		const { person } = it;
		person.network = async ({ path, body, send }) => {
			const isChange = path === 'changes';
			const answer = async () => {
				const response = await send();
				if (isChange) await checkResults(it, body, response.clone());
				return response;
			};
			if (calm) {
				const response = await answer();
				if (isChange) await endMoves(it, body, response.clone());
				return response;
			}
			await meanwhile();
			// After the device has looked at its right
			if (isChange && chance(0.05)) lowerRight(it.name);
			const luck = rng();
			if (it.offline || luck < 0.08) throw new TypeError('offline');
			if (luck < 0.11)
				return Response.json({ code: 'RL' }, { status: 429 });
			if (luck < 0.17 && isChange) {
				count('late');
				const init = { body: JSON.stringify(body) };
				const url = `https://sync.example.com/api/v1/${path}`;
				late.push({ person, url, init });
				throw new TypeError('timeout');
			}
			const response = await answer();
			if (luck < 0.28) {
				count('lost');
				throw new TypeError('reset');
			}
			if (isChange) await endMoves(it, body, response.clone());
			await meanwhile();
			return response;
		};
		person.beforeApply = () => {
			noteMarks(it);
			if (calm || !it.syncing || !chance(0.03)) return;
			count('killed');
			throw new Killed();
		};
	}

	// Once the device knows that the entry is gone, it can only come back by a change
	// of somebody else, also within the same sync
	async function endMoves(it: It, body: unknown, response: Response) {
		if (!response.ok) return;
		const { changes } = body as ChangesRequest;
		const { results } = (await response.json()) as {
			results: { ok: boolean }[];
		};
		results.forEach(({ ok }, i) => {
			const { kind, id } = changes[i]!;
			if (ok && kind === 'deleteItem') it.moves.delete(id);
		});
	}

	async function checkResults(it: It, body: unknown, response: Response) {
		if (!response.ok) return;
		const { changes } = body as ChangesRequest;
		const { results } = (await response.json()) as {
			results: { code?: string }[];
		};
		noteArrivals(it.person);
		results.forEach(({ code }, i) => {
			if (!code) {
				const { kind, id } = changes[i]!;
				const isMove = kind === 'deleteItem' && !purged.has(id);
				const made = isMove && copies.get(id);
				if (made && !made.some((copy) => arrived.has(copy)))
					problems.add(`${id} went before its copy arrived`);
				return;
			}
			count(code);
			if (code !== 'A-NATR') return;
			const { kind, id } = changes[i]!;
			const refusal = `${kind} ${id} ${generation}`;
			if (it.refusals.has(refusal))
				problems.add(`device ${it.number} repeats ${refusal}`);
			it.refusals.add(refusal);
		});
	}

	let isBusy = false;
	async function meanwhile() {
		if (isBusy || !chance(0.2)) return;
		isBusy = true;
		if (chance(0.5)) manage();
		else {
			const other = pick(devices.filter(({ syncing }) => !syncing));
			for (let i = 0; i < 3; i++) await act(other);
			await sync(other);
			await unlock(other);
		}
		isBusy = false;
	}

	// What others do with the organisation
	function manage() {
		const luck = rng();
		const vault = org.vaults.get(pick(SHARED))!;
		const person = pick(['ann', 'ben', 'cat']);
		if (luck < 0.1) {
			const name = pick(['ann', 'ben', 'cat', id('team'), 'org']);
			count('renewedKey');
			log(`renew the key of ${name}`);
			return org.renewKey(name);
		}
		if (luck < 0.3) {
			if (vault.name === null) return;
			count('renewed');
			log(`renew ${vault.id}`);
			return org.renew(vault.id);
		}
		// More often if the server goes back: only then can the vault return
		if (luck < 0.33 && (withRestore || chance(0.15)))
			return deleteElsewhere();
		if (luck < 0.4) return takeId();
		generation++;
		org.change(() => {
			if (luck < 0.65) {
				const right = pick([...RIGHTS, undefined]);
				log(`${person} may ${right} ${vault.id}`);
				if (right) vault.grants.set(`member:${person}`, right);
				else vault.grants.delete(`member:${person}`);
			} else if (luck < 0.8) {
				const team = org.teams.get('team')!;
				log(`team without or with ${person}`);
				if (!team.delete(person)) team.add(person);
			} else if (luck < 0.95) {
				const member = org.members.get(person)!;
				member.resting = !member.resting;
				log(`${person} rests: ${member.resting}`);
			} else {
				const cat = org.members.get('cat')!;
				cat.role = cat.role === 'admin' ? 'member' : 'admin';
			}
		});
	}

	function lowerRight(person: string) {
		const vault = org.vaults.get(pick(SHARED))!;
		log(`${person} may only read ${vault.id}`);
		generation++;
		org.change(() => vault.grants.set(`member:${person}`, 'read'));
	}

	// Somebody makes an entry with an id that is known elsewhere: one that is free
	// again, or that of a copy which waits
	function takeId() {
		const isStored = (item: string) =>
			org.items.has(item) ||
			devices.some(({ person }) => person.server.data.items.has(item));
		const waiting = devices.flatMap(({ person }) =>
			[...person.marks].flatMap(([key, { moved }]) =>
				moved ? [key.slice(ITEM.length)] : []
			)
		);
		const isFree = (item: string) => !isStored(item);
		const free = [...arrived].filter(isFree);
		const copy = waiting.filter(isFree);
		const isCopy = copy.length > 0 && chance(0.5);
		const list = isCopy ? copy : free;
		if (list.length === 0) return;
		const item = pick(list);
		// In the vault of the copy, the two are merged
		const others = SHARED.slice(0, 2).filter(
			(vault) =>
				!isCopy ||
				devices.every(
					({ person }) => person.records.get(ITEM + item)?.v !== vault
				)
		);
		if (others.length === 0) return;
		const vault = org.vaults.get(pick(others))!;
		if (!arrived.has(item)) planted.add(item);
		count(isCopy ? 'planted' : 'reused');
		const title = token('title');
		written.add(title);
		strange.set(item, title);
		log(`${item} ${title} is new in ${vault.id}`);
		const content = { type: 'bookmark', title, seen: [title] };
		const key = { key: vault.raw, version: vault.version };
		const record = sealShared(
			item,
			vault.id,
			key,
			content as unknown as Content
		);
		// Above what a deleted vault had in it
		const before = [...org.vaults.values()].map((v) => v.revision);
		org.items.set(item, {
			...(record as Required<StoredRecord>),
			...{ id: item, t: null, editedAt: seconds * 1000, moved: false },
			revision: Math.max(seconds, ...before.map((n) => n + 1)),
			seq: ++vault.seq,
		});
	}

	const rightIn = ({ person }: It, vault: string) => {
		const record = person.vault(vault);
		return record?.org === undefined ? 'manage' : record.right!;
	};
	// Nothing new goes into a deleted one
	const isOpenFor = (it: It, vault: string) =>
		it.person.vaults.has(vault) && rightIn(it, vault) !== 'read';
	const visible = ({ person }: It) =>
		person
			.list(ITEM)
			.filter((item) =>
				person.vault(person.records.get(ITEM + item)!.v!)
			);

	function sealIn(
		it: It,
		item: string,
		v: string,
		content: Content,
		t?: number | null
	) {
		const { person, opened } = it;
		// A page can have the vault open since before it was renewed
		const old = chance(0.3) ? opened.get(v) : undefined;
		if (old?.org !== undefined) {
			const key = { key: keyIn(old.key!), version: old.version! };
			const record = sealShared(item, v, key, content, t);
			const now = { ...person, records: person.records };
			if (isStorable(now, record, old.key)) return record;
			count('oldKey');
		}
		return person.seal(item, v, content, t);
	}

	function save(it: It, item: string, record: StoredRecord | null) {
		it.touched.add(item);
		if (!record) {
			purged.add(item);
			// Whoever deletes the entry or the copy has called the move off
			it.moves.delete(item);
			for (const [entry, copy] of it.moves)
				if (copy === item) it.moves.delete(entry);
		}
		it.person.save(ITEM + item, record);
	}

	// Somebody without anything unsent, so nothing keeps the vault
	function deleteElsewhere() {
		const vault = org.vaults.get(SHARED[2]!)!;
		if (vault.name === null) return;
		count('deleteVault');
		log(`delete ${vault.id} elsewhere`);
		if (!backup) makeBackup();
		for (const item of org.items.values()) {
			if (item.v !== vault.id) continue;
			if (item.d !== null)
				contentIn(item).seen.forEach((value) => deleted.add(value));
			org.items.delete(item.id);
		}
		Object.assign(vault, { name: null, seq: vault.seq + 1 });
		vault.revision++;
	}

	function makeBackup() {
		const { vaults, items } = org;
		backup = structuredClone({ vaults, items });
	}

	// One thing a user does
	async function act(it: It) {
		const { person } = it;
		const luck = rng();
		const items = visible(it).filter((item) => {
			const { v } = person.records.get(ITEM + item)!;
			return rightIn(it, v!) !== 'read';
		});
		if (luck < 0.25 || items.length === 0) {
			const vaults = person.list(VAULT).filter((v) => isOpenFor(it, v));
			if (vaults.length === 0) return;
			const v = pick(vaults);
			const item = id(token('item'));
			const title = token('title');
			written.add(title);
			const content = { type: 'bookmark', title, seen: [title] };
			save(it, item, sealIn(it, item, v, content as unknown as Content));
			return note(it, `create ${item} ${title} in ${v}`);
		}
		const item = pick(items);
		const record = person.records.get(ITEM + item)!;
		const v = record.v!;
		const content = contentIn(record);
		const mayManage = rightIn(it, v) === 'manage';
		if (record.t != null) {
			if (mayManage && luck < 0.5) {
				content.seen.forEach((value) => deleted.add(value));
				save(it, item, null);
				return note(it, `purge ${item}`);
			}
			const rest = { ...record };
			delete rest.t;
			save(it, item, rest);
			return note(it, `restore ${item}`);
		}
		if (luck < 0.65) {
			const field = chance(0.5) ? 'title' : 'note';
			const value = token(field);
			written.add(value);
			const seen = [...content.seen, value];
			const next = { ...content, [field]: value, seen };
			save(it, item, sealIn(it, item, v, next));
			note(it, `edit ${item} ${value}`);
		} else if (luck < 0.78) {
			save(it, item, { ...record, t: ++seconds });
			note(it, `trash ${item}`);
		} else if (luck < 0.9) {
			const others = person
				.list(VAULT)
				.filter((o) => o !== v && isOpenFor(it, o));
			if (others.length > 0) await move(it, item, pick(others));
		} else if (luck < 0.95) {
			const vault = person.vault(v)!;
			if (vault.org === undefined || !mayManage) return;
			// A name which waits can be sealed with an older key
			const { name } = nameIn(vault.name!);
			const next = token('name');
			written.add(next);
			renames.set(next, v);
			const rest = { ...vault };
			delete rest.nameVersion;
			const sealed = sealName(`${name}|${next}`, keyIn(vault.key!));
			person.save(VAULT + v, { ...rest, name: sealed });
			note(it, `rename ${v} ${next}`);
		} else if (
			v === SHARED[2] &&
			mayManage &&
			luck < (withRestore ? 0.98 : 0.96)
		) {
			count('deleteVault');
			if (withRestore && !backup) makeBackup();
			note(it, `delete ${v}`);
			for (const other of person.list(ITEM)) {
				const inside = person.records.get(ITEM + other)!;
				if (inside.v !== v) continue;
				contentIn(inside).seen.forEach((value) => deleted.add(value));
				save(it, other, null);
			}
			nameIn(person.vault(v)!.name!)
				.name.split('|')
				.forEach((value) => deleted.add(value));
			person.save(VAULT + v, null);
		}
	}

	async function move(it: It, item: string, v: string, again = '') {
		const { person } = it;
		const record = person.records.get(ITEM + item)!;
		// As `movedId`: the same one for the same target
		const way = `${item} ${v}${again}`;
		if (!copyIds.has(way)) copyIds.set(way, id(token('copy')));
		const copy = copyIds.get(way)!;
		const target = {
			key: ITEM + copy,
			record: person.seal(copy, v, contentIn(record), record.t),
		};
		const entry = { key: ITEM + item, record };
		const opened = person.vault(v)!.key!;
		const problem = await writeMove(person, [{ entry, target, opened }]);
		if (problem) {
			count(`not moved: ${problem.reason}`);
			return problem.reason;
		}
		// A copy that never arrived has gone on: this one stands for it
		for (const made of copies.values())
			if (made.includes(item)) made.push(copy);
		it.wentOn.set(item, copy);
		it.moves.set(item, copy);
		it.touched.add(copy).add(item);
		copies.set(item, [...(copies.get(item) ?? []), copy]);
		count('moved');
		note(it, `move ${item} to ${v} as ${copy}`);
	}

	const sharedOn = ({ person }: It) =>
		[...person.records].flatMap(([key, record]) => {
			if (!key.startsWith(VAULT)) return [];
			const vault = record ?? person.marks.get(key)?.base;
			return vault?.org === undefined ? [] : [key.slice(VAULT.length)];
		});
	const isDeleted = (vault: string) => org.vaults.get(vault)?.name === null;

	async function sync(it: It): Promise<SyncResult | undefined> {
		const { person, untold } = it;
		const before = sharedOn(it);
		const wasDeleted = before.filter(
			(vault) => person.vault(vault) && !person.vaults.has(vault)
		);
		it.syncing = true;
		let result: SyncResult | undefined;
		try {
			result = await person.sync();
		} catch (error) {
			const expected =
				error instanceof Killed ||
				error instanceof Unreachable ||
				(error instanceof ApiError && error.code === 'RL');
			if (!expected || calm)
				problems.add(`sync failed: ${(error as Error).stack}`);
			note(it, `sync failed: ${String(error)}`);
		} finally {
			it.syncing = false;
		}
		checkMoves(it, result);
		const now = sharedOn(it);
		for (const vault of before)
			if (!now.includes(vault) && person.kept.has(vault)) {
				// Of a deleted one, a move out of it still needs the grant
				if (!isDeleted(vault)) untold.add(vault);
			}
			// One without anything unsent leaves nothing but the report
			else if (
				!now.includes(vault) &&
				!result?.lost.some((l) => l.vault === vault) &&
				!isDeleted(vault)
			)
				problems.add(`device ${it.number} lost ${vault} silently`);
		for (const vault of now) untold.delete(vault);
		for (const vault of wasDeleted)
			if (person.vaults.has(vault)) count('cameBack');
		if (result) {
			note(it, `synced ${JSON.stringify(result)}`);
			const told = new Map(
				result.lost.map(({ vault, unsent }) => [vault, unsent])
			);
			for (const vault of untold)
				if (!told.has(vault))
					problems.add(`nobody told of the loss of ${vault}`);
			for (const [vault, unsent] of told) {
				count('lostAccess');
				if (it.told.get(vault) === generation)
					problems.add(`the loss of ${vault} is told twice`);
				it.told.set(vault, generation);
				if (unsent > 0) count('unsent');
				if (now.includes(vault)) continue;
				if (unsent !== waitingIn(it, vault).length)
					problems.add(
						`${vault}: ${unsent} told, ${waitingIn(it, vault).length} wait`
					);
			}
			untold.clear();
			for (const [key, { base, theirs }] of person.marks) {
				if (!key.startsWith(ITEM) || !base) continue;
				const { d, t = null } = theirs?.record ?? {};
				if (d === base.d && t === (base.t ?? null) && !wasRestored)
					problems.add(`device ${it.number}: ${key} is no conflict`);
				if (person.records.get(key)) continue;
				const vault = person.vault(base.v!);
				if (vault?.right && vault.right !== 'manage')
					problems.add(`device ${it.number}: ${key} is missing`);
			}
			it.result = result;
			// They can wait for a while
			for (const vault of result.lostVaults)
				if (calm || chance(withRestore ? 0.1 : 0.5))
					await rescue(it, vault);
		}
		checkDevice(it);
		return result;
	}

	// Whoever has moved something hears if it is there twice
	function checkMoves(it: It, result?: SyncResult) {
		const { person, moves, wentOn, number } = it;
		const told = new Set(result?.unmoved.map(({ key }) => key));
		if (told.size > 0) count('unmoved');
		for (const [item, first] of moves) {
			let copy = first;
			// One that has arrived ended the move of its source
			while (
				!arrived.has(copy) &&
				!person.records.get(ITEM + copy) &&
				wentOn.has(copy)
			)
				copy = wentOn.get(copy)!;
			if (told.has(ITEM + item)) {
				moves.delete(item);
				continue;
			}
			const isOnItsWay = person.marks.get(ITEM + copy)?.moved;
			if (isOnItsWay) continue;
			const record = person.records.get(ITEM + item);
			// Ours is gone, and this one has its id
			if (record && contentIn(record).seen[0] === strange.get(item)) {
				moves.delete(item);
				continue;
			}
			if (record ? !result : person.marks.has(ITEM + item)) continue;
			// Gone: whoever brings it back later has changed it
			moves.delete(item);
			const isThere =
				!!record &&
				!!person.records.get(ITEM + copy) &&
				arrived.has(copy);
			if (isThere && !wasRestored)
				problems.add(`device ${number}: ${item} stays silently`);
		}
	}

	// The changes in a vault without access
	const waitingIn = ({ person }: It, vault: string) => [
		...[...person.marks.keys()].filter((key) =>
			versions(person, key).some(({ v }) => v === vault)
		),
		...(person.kept.get(vault)?.vault ? [VAULT + vault] : []),
	];

	function versions(person: Person, key: string): StoredRecord[] {
		const { base, sent, theirs } = person.marks.get(key) ?? {};
		return [
			...[person.records.get(key), base, sent, theirs?.record],
			theirs?.server?.record,
		].filter((record) => !!record);
	}

	// After a restore it may mark what it was allowed to write then, though the right
	// goes within the same sync
	function noteMarks(it: It) {
		for (const key of it.person.marks.keys()) {
			const { v } = versions(it.person, key)[0] ?? {};
			if (key.startsWith(ITEM) && rightIn(it, v!) !== 'read')
				it.touched.add(key.slice(ITEM.length));
		}
	}

	// At every moment
	function checkDevice(it: It) {
		const { person, number } = it;
		noteMarks(it);
		for (const key of person.marks.keys()) {
			if (!key.startsWith(ITEM)) continue;
			const item = key.slice(ITEM.length);
			for (const record of versions(person, key)) {
				if (record.kv === undefined) continue;
				if (!person.canOpen(item, record))
					problems.add(
						`device ${number}: ${item} does not open, kv ${record.kv}`
					);
			}
			if (!it.touched.has(item))
				problems.add(`device ${number} has marked ${item} by itself`);
		}
		for (const key of person.records.keys()) {
			if (!key.startsWith(ITEM)) continue;
			const { v, kv } = person.records.get(key) ?? {};
			if (kv !== undefined && !person.marks.has(key) && !person.vault(v!))
				problems.add(`device ${number} still has ${key}`);
		}
		for (const violation of person.server.violations)
			problems.add(violation);
		for (const item of org.damaged())
			problems.add(`${item} does not open for others`);
	}

	// Unsent entries of a vault which somebody has deleted
	async function rescue(it: It, vault: string) {
		count('rescue');
		for (const item of it.person.list(ITEM))
			if (it.person.records.get(ITEM + item)!.v === vault) {
				const reason = await move(it, item, it.own);
				// Changed after an earlier move: that needs a copy of its own
				if (reason === 'exists')
					await move(it, item, it.own, token(' '));
			}
	}

	// As `finishSync`: another id for what cannot be sent with its own
	function giveNewIds(it: It) {
		const { person, result } = it;
		for (const [key, code] of result?.refused ?? []) {
			const mark = person.marks.get(key);
			const record = person.records.get(key);
			if (code !== 'EX' || !key.startsWith(ITEM) || !record) continue;
			if (mark?.base !== null || mark.theirs || !person.vault(record.v!))
				continue;
			const item = key.slice(ITEM.length);
			const newId = (n: number) => {
				const way = `${item} new ${n}`;
				if (!copyIds.has(way)) copyIds.set(way, id(token('again')));
				return copyIds.get(way)!;
			};
			let n = 1;
			while (person.records.has(ITEM + newId(n))) n++;
			const next = newId(n);
			const sealed = person.seal(
				next,
				record.v!,
				contentIn(record),
				record.t
			);
			const { moved } = mark;
			person.records.set(ITEM + next, sealed);
			person.marks.set(ITEM + next, {
				...{ revision: 0, base: null },
				...(moved && { moved }),
			});
			person.records.delete(key);
			person.marks.delete(key);
			for (const [other, { moved: from, ...rest }] of person.marks)
				if (from?.key === key) {
					const isSame =
						from.record.d === record.d &&
						(from.record.t ?? null) === (record.t ?? null);
					person.marks.set(other, {
						...rest,
						moved: {
							key: ITEM + next,
							record: isSame ? sealed : from.record,
						},
					});
				}
			it.touched.add(next);
			const made = copies.get(item);
			if (made) copies.set(next, made);
			for (const [entry, copy] of it.moves)
				if (copy === item) it.moves.set(entry, next);
			// Also if a removal of the copy was undone
			for (const all of copies.values())
				if (all.includes(item)) all.push(next);
			const last = it.wentOn.get(item);
			if (last) it.wentOn.set(next, last);
			for (const [before, copy] of it.wentOn)
				if (copy === item) it.wentOn.set(before, next);
			const own = it.moves.get(item);
			if (own) {
				it.moves.delete(item);
				it.moves.set(next, own);
			}
			count('newId');
			note(it, `${item} is ${next} now`);
		}
	}

	// What an unlocked page does after a sync
	async function unlock(it: It) {
		const { person } = it;
		giveNewIds(it);
		for (const vault of person.list(VAULT))
			it.opened.set(vault, person.vault(vault)!);
		for (const [key, mark] of (await person.read()).marks) {
			const record = person.records.get(key);
			if (!record) continue;
			const seen = { record, mark };
			const isVault = key.startsWith(VAULT);
			const vault = person.vault(
				isVault ? key.slice(VAULT.length) : record.v!
			);
			if (vault?.org === undefined && !mark.theirs) continue;
			if (!vault) continue;
			const to = { key: keyIn(vault.key!), version: vault.version! };
			if (isVault) {
				if (!mark.theirs && record.nameVersion === undefined) continue;
				const seenNames = [record, mark.theirs?.record ?? record]
					.flatMap(({ name }) => nameIn(name!).name.split('|'))
					.filter((name, i, all) => all.indexOf(name) === i);
				const rest = { ...record };
				delete rest.nameVersion;
				const name = sealName(seenNames.join('|'), to.key);
				const next = { ...rest, name };
				count('names');
				if (mark.theirs)
					await writeMerge(person, key, seen, next, vault.key);
				else await writeSealed(person, key, seen, next, vault.key);
				continue;
			}
			const item = key.slice(ITEM.length);
			const { v, d, t } = record as Required<StoredRecord>;
			if (!mark.theirs) {
				// Not in a deleted vault: `toSeal`
				if (record.kv === vault.version || !person.vaults.has(v))
					continue;
				count('sealedAnew');
				const next = rewrap(item, { v, d, t }, to);
				await writeSealed(person, key, seen, next, vault.key);
				continue;
			}
			const theirs = mark.theirs.record;
			if (!theirs) continue;
			const open = (old: StoredRecord) => {
				const content = contentIn(old);
				Reflect.deleteProperty(content, 'seen');
				return { v: old.v!, t: old.t, content };
			};
			const { merged, conflicts } = mergeEntry(
				mark.base && open(mark.base),
				mark.sent && open(mark.sent),
				open(record),
				open(theirs)
			);
			if (conflicts.length > 0) count('conflict');
			const all = [...contentIn(record).seen, ...contentIn(theirs).seen];
			const content = { ...merged.content, seen: [...new Set(all)] };
			if (!calm && chance(0.1)) await act(it);
			const opened = person.grantFor(v);
			const next =
				opened && person.seal(item, v, content as Content, merged.t);
			if (next && (await writeMerge(person, key, seen, next, opened.key)))
				count('merged');
		}
		checkMoves(it);
	}

	function restore() {
		if (!backup) return;
		count('serverRestore');
		log('restore');
		wasRestored = true;
		generation++;
		// What waited at an earlier one can have arrived and be gone with this one
		waited.clear();
		for (const { person } of devices)
			for (const [key, { base }] of person.marks) {
				const record = person.records.get(key);
				if (!key.startsWith(ITEM) || !record) continue;
				// What it was made from has been on the server
				const old = base ? contentIn(base).seen : [];
				for (const value of contentIn(record).seen)
					if (!old.includes(value)) waited.add(value);
			}
		const { vaults, items } = structuredClone(backup);
		Object.assign(org, { vaults, items });
		for (const item of planted) if (!items.has(item)) planted.delete(item);
		for (const vault of vaults.values()) vault.epoch = newEpoch();
		// Then its number can stand for another key than before
		if (chance(0.5)) org.renew(SHARED[2]!);
	}

	// Changes in the vault which was deleted
	const isLeft = ({ person }: It) =>
		!!person.vault(SHARED[2]!) && !person.vaults.has(SHARED[2]!);
	const setTime = () => {
		seconds++;
		for (const { person } of devices) person.server.seconds = seconds;
	};
	for (let step = 0; step < steps; step++) {
		setTime();
		if (withRestore && devices.some(isLeft) && chance(0.4)) restore();
		const it = pick(devices);
		const luck = rng();
		if (luck < 0.42) await act(it);
		else if (luck < 0.7) await sync(it);
		else if (luck < 0.82) await unlock(it);
		else if (luck < 0.89) manage();
		else if (luck < 0.93) it.offline = !it.offline;
		else if (luck < 0.96) {
			const [request] = late.splice(Math.floor(rng() * late.length), 1);
			if (request) {
				const { person, url, init } = request;
				await person.server.fetch(url, init);
				noteArrivals(person);
			}
		} else if (luck < 0.97) {
			const old = [...org.items.values()].filter(
				({ t, k }) => t !== null && k !== null
			);
			if (old.length === 0) continue;
			const item = pick(old);
			contentIn(item).seen.forEach((value) => deleted.add(value));
			devices[0]!.person.server.purge(item.id);
		} else if (luck < 0.98) org.maxItems = chance(0.5) ? 0 : Infinity;
		else if (withRestore && luck < 0.99) {
			// Only one from before its deletion brings a vault back
			if (!isDeleted(SHARED[2]!)) makeBackup();
		} else if (withRestore) restore();
	}

	async function settle() {
		for (let round = 0, quiet = 0; round < 40; round++) {
			let moved = false;
			for (const it of devices) {
				setTime();
				const marks = JSON.stringify([...it.person.marks]);
				const result = await sync(it);
				await unlock(it);
				moved ||=
					!result ||
					result.pulled + result.pushed > 0 ||
					marks !== JSON.stringify([...it.person.marks]);
			}
			quiet = moved ? 0 : quiet + 1;
			if (quiet === 2) return;
		}
		problems.add('not quiet at the end');
	}

	function checkEnd(isWhole: boolean) {
		const alive = new Set<string>();
		const see = (seen: string[]) => seen.forEach((v) => alive.add(v));
		const listOf = (
			items: Iterable<{
				id: string;
				v: string;
				d: string | null;
				t: number | null;
			}>,
			vault: string
		) =>
			[...items]
				.filter(({ v, d }) => v === vault && d !== null)
				.map(({ id, d, t }) => `${id} ${d} ${t}`)
				.sort()
				.join();
		for (const { person } of devices)
			for (const item of person.server.data.items.values())
				if (item.d !== null) see(contentIn(item).seen);
		for (const item of org.items.values())
			if (item.d !== null) see(contentIn(item).seen);
		for (const { name } of org.vaults.values())
			if (name !== null) see(nameIn(name).name.split('|'));
		// A new name means nothing once somebody has deleted the vault
		for (const [value, vault] of renames)
			if (isDeleted(vault)) alive.add(value);
		for (const it of devices) {
			const { person, name, number, result } = it;
			for (const vault of [...SHARED, it.own]) {
				const there = org.vaults.get(vault);
				const hasAccess =
					!there || (there.name !== null && !!org.way(name, there));
				// Something in it can wait for its copy in a vault without access
				const isAsked = !isWhole && result!.lostVaults.includes(vault);
				if (hasAccess !== !!person.vault(vault) && !isAsked)
					problems.add(`device ${number}: access to ${vault}`);
				if (!hasAccess) continue;
				const waits = (key: string) => person.marks.has(ITEM + key);
				const mine = person.list(ITEM).flatMap((item) => {
					const { v, d, t = null } = person.records.get(ITEM + item)!;
					return waits(item) ? [] : [{ id: item, v: v!, d: d!, t }];
				});
				const items = there
					? org.items.values()
					: person.server.data.items.values();
				const theirs = [...items].filter(({ id }) => !waits(id));
				if (listOf(mine, vault) !== listOf(theirs, vault))
					problems.add(`device ${number} differs in ${vault}`);
			}
			for (const key of person.marks.keys()) {
				const all = versions(person, key);
				const v = key.startsWith(VAULT)
					? key.slice(VAULT.length)
					: all[0]!.v;
				const isTold =
					result!.refused.has(key) ||
					isHidden(person, v!) ||
					(!isWhole && result!.lostVaults.includes(v!));
				if (!isTold) problems.add(`device ${number}: ${key} waits`);
				if (isWhole && !isDeleted(v!))
					problems.add(`device ${number}: ${key} still waits`);
				if (key.startsWith(VAULT))
					see(nameIn(person.records.get(key)!.name!).name.split('|'));
				else if (person.records.get(key))
					see(contentIn(person.records.get(key)!).seen);
			}
			for (const [vault, { vault: renamed }] of person.kept) {
				if (renamed) see(nameIn(renamed.record.name!).name.split('|'));
				// A copy in the deleted vault can wait with its move
				const isMoving = [...person.marks.values()].some(
					({ moved }) => moved?.record.v === vault
				);
				if (isWhole && !isDeleted(vault) && !isMoving)
					problems.add(`device ${number} still keeps ${vault}`);
			}
		}
		// A backup can lack what only readers have besides
		for (const value of wasRestored ? waited : written)
			if (!alive.has(value) && !deleted.has(value))
				problems.add(`${value} is lost`);
	}

	calm = true;
	org.maxItems = Infinity;
	for (const { person, url, init } of late) {
		await person.server.fetch(url, init);
		noteArrivals(person);
	}
	await settle();
	checkEnd(false);
	// Everybody may do everything again, so nothing has a reason to wait
	generation++;
	org.change(() => {
		for (const member of org.members.values()) member.resting = false;
		for (const vault of org.vaults.values())
			for (const name of org.members.keys())
				vault.grants.set(`member:${name}`, 'manage');
	});
	await settle();
	checkEnd(true);
	return { problems: [...problems], counts };
}
