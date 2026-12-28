import type { BookmarkContent } from '@wirelock/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT, ITEM, VAULT } from '../src/draft.ts';
import * as client from '../src/index.ts';
import type {
	ChangesRequest,
	StoredRecord,
	SyncAnswer,
	SyncRequest,
} from '../src/types.ts';
import {
	ACCOUNT_ID,
	accountRecord,
	contentOf,
	id,
	keyIn,
	nameIn,
	rewrap,
	sealName,
	sealShared,
	vaultRecord,
} from './device.ts';
import { FakeOrg } from './fakeOrg.ts';
import { newEpoch } from './fakeServer.ts';
import { Person } from './person.ts';

const V = id('shared');
const P = id('private');
const X = id('x');
const Y = id('y');

let org: FakeOrg;
let ann: Person;
let ben: Person;

const titleThere = (item: string) => {
	const d = org.items.get(item)?.d;
	return d ? (contentOf(d) as BookmarkContent).title : d;
};
const right = (person: string, right?: 'read' | 'write' | 'manage') =>
	org.change(() => {
		const { grants } = org.vaults.get(V)!;
		if (right) grants.set(`member:${person}`, right);
		else grants.delete(`member:${person}`);
	});
const rest = (person: string, resting: boolean) =>
	org.change(() => (org.members.get(person)!.resting = resting));
const copyOf = ({ vaults, items }: FakeOrg) =>
	structuredClone({ vaults, items });
const mark = (who: Person, item: string) => who.marks.get(ITEM + item);

// An unlocked page: the item key for the current vault key
const sealAnew = (who: Person, item: string) => {
	const key = ITEM + item;
	const seen = {
		record: who.records.get(key)!,
		mark: structuredClone(who.marks.get(key)!),
	};
	const { v, d, t } = seen.record as Required<StoredRecord>;
	const vault = who.vault(v)!;
	const to = { key: keyIn(vault.key!), version: vault.version! };
	const next = rewrap(item, { v, d, t }, to);
	return client.writeSealed(who, key, seen, next, vault.key);
};

beforeEach(async () => {
	org = new FakeOrg();
	org.members.set('ann', { role: 'owner', resting: false });
	org.members.set('ben', { role: 'member', resting: false });
	const all = { 'member:ann': 'manage', 'member:ben': 'write' } as const;
	org.add(V, all, newEpoch());
	ann = new Person('ann', org);
	ben = new Person('ben', org);
	for (const { server } of [ann, ben]) {
		const { key, name } = vaultRecord('private');
		const state = { revision: 1, seq: 1, epoch: newEpoch() };
		server.data.vaults.set(P, { id: P, key, name, ...state });
	}
	await ann.sync();
	ann.write(X, 'x', V);
	ann.write(Y, 'y', V);
	await ann.sync();
	await ben.sync();
	for (const one of [ann, ben]) one.requests = [];
});

describe('a vault of an organisation', () => {
	it('is stored with the grant, and its entries with their version', () => {
		expect(ben.vault(V)).toMatchObject({
			account: ben.vault(P)!.account,
			org: 'org-1',
			right: 'write',
			via: 'member',
			version: 1,
			from: expect.any(String) as string,
		});
		expect(ben.records.get(ITEM + X)).toMatchObject({ v: V, kv: 1 });
		expect(ben.vault(P)).not.toHaveProperty('org');
		expect(ben.orgs).toMatchObject([{ id: 'org-1', role: 'member' }]);
	});

	it('sends `kv` with an entry, and only the name of the vault', async () => {
		ann.write(X, 'x2');
		ann.rename(V, 'new');
		await ann.sync();
		expect(ann.sent).toEqual([
			{
				...{ kind: 'vault', id: V, revision: expect.any(Number) },
				name: expect.any(String),
			},
			expect.objectContaining({ kind: 'item', id: X, kv: 1 }),
		]);
		expect(ann.marks.size).toBe(0);
		await ben.sync();
		expect(ben.title(X)).toBe('x2');
		expect(nameIn(ben.vault(V)!.name!).name).toBe('new');
	});

	it('knows at once when an entry has changed if somebody has lost the vault', async () => {
		const at = () => ann.records.get(ITEM + X)!.editedAt;
		await ann.sync();
		org.vaults.get(V)!.exposedAt = at()!;
		org.vaults.get(V)!.seq++;
		await ann.sync();
		const before = at()!;
		ann.write(X, 'x2');
		// Only the server says when
		expect(at()).toBeUndefined();
		ann.server.seconds = 5;
		await ann.sync();
		expect(at()).toBeGreaterThan(before);
		expect(ann.marks.size).toBe(0);
	});

	it('asks for pins and teams only if they are others', async () => {
		org.change(() => org.teams.set('team', new Set(['ben'])));
		await ben.sync();
		const { teams, teamsRevision } = ben.orgs[0]!;
		expect(teams).toHaveLength(1);
		ben.requests = [];
		await ben.sync();
		expect((ben.requests[0]!.body as SyncRequest).teams).toEqual({
			'org-1': teamsRevision,
		});
		expect(ben.orgs[0]!.teams).toEqual(teams);
	});

	it('takes a new right without a change of the user', async () => {
		right('ben', 'read');
		expect((await ben.sync()).pulled).toBe(1);
		expect(ben.vault(V)!.right).toBe('read');
	});

	it('asks about two new names, and never about a new right', async () => {
		ann.rename(V, 'mine');
		right('ben', 'read');
		expect((await ann.sync()).toMerge).toEqual([]);
		expect(nameIn(org.vaults.get(V)!.name!).name).toBe('mine');
		ann.rename(V, 'mine 2');
		const vault = org.vaults.get(V)!;
		vault.name = sealName('theirs', vault.raw);
		vault.revision++;
		vault.seq++;
		expect((await ann.sync()).toMerge).toEqual([VAULT + V]);
	});

	// An older server, or one that says nothing
	it('stays if the answer says nothing about organisations', async () => {
		ben.network = async ({ path, send }) => {
			const response = await send();
			if (path !== 'sync') return response;
			const answer = (await response.json()) as { orgs?: unknown };
			delete answer.orgs;
			return Response.json(answer);
		};
		expect((await ben.sync()).lost).toEqual([]);
		expect(ben.title(X)).toBe('x');
		expect(ben.orgs).toHaveLength(1);
	});

	it('goes from the list with the last organisation', async () => {
		org.members.delete('ben');
		await ben.sync();
		expect(ben.orgs).toEqual([]);
	});

	it.each([false, true])(
		'is no private one that comes with its id, with a rest: %s',
		async (waits) => {
			if (waits) ben.write(X, 'secret');
			const sealed = ben.records.get(ITEM + X)!;
			org.isGone = true;
			const { vaults, items } = ben.server.data;
			const Z = id('z');
			const { key, name } = vaultRecord('mine');
			const state = { revision: 1, seq: 2, epoch: newEpoch() };
			vaults.set(V, { id: V, key, name, ...state });
			const own = ben.seal(Z, P, { title: 'z' } as BookmarkContent);
			const { k, d } = own as Required<StoredRecord>;
			items.set(Z, {
				...{ id: Z, v: V, k, d, t: null, revision: 1 },
				...{ seq: 2, moved: false },
			});
			const unsent = waits ? 1 : 0;
			expect((await ben.sync()).lost).toEqual([{ vault: V, unsent }]);
			for (let i = 0; i < 2; i++)
				expect(await ben.sync()).toMatchObject({
					lost: [],
					toSeal: [],
				});
			expect(ben.sent).toEqual([]);
			if (waits) {
				expect(ben.vault(V)).toBeUndefined();
				expect(ben.list(ITEM)).toEqual([X]);
				expect(ben.canOpen(X, sealed)).toBe(true);
				return;
			}
			expect(ben.vault(V)).not.toHaveProperty('org');
			expect(ben.list(ITEM)).toEqual([Z]);
			expect(ben.kept.size + ben.marks.size).toBe(0);
		}
	);

	it.each([false, true])(
		'never takes the place of a private one, with a rest: %s',
		async (waits) => {
			ann.write(id('z'), 'private', P);
			await ann.sync();
			if (waits) ann.write(id('z'), 'secret');
			ann.server.data.vaults.delete(P);
			org.add(P, { 'member:ann': 'manage' }, newEpoch());
			ann.requests = [];
			const before = await ann.read();
			for (let i = 0; i < 2; i++)
				await expect(ann.sync()).rejects.toMatchObject({
					code: 'invalid',
				});
			expect(await ann.read()).toEqual(before);
			expect(ann.sent).toEqual([]);
		}
	);

	it('nor with something of an old one under the same id', async () => {
		ben.write(X, 'secret');
		org.isGone = true;
		await ben.sync();
		// As an import that knows nothing of `kept`
		ben.save(VAULT + V, vaultRecord('mine'));
		const next = new FakeOrg('org-2');
		next.members = org.members;
		next.add(V, { 'member:ben': 'write' }, newEpoch());
		ben.server.org = next;
		const before = await ben.read();
		await expect(ben.sync()).rejects.toMatchObject({ code: 'invalid' });
		expect(await ben.read()).toEqual(before);
	});
});

// Only a new id takes an entry there, so what waits here can never be merged into
// a vault of others
describe('an entry that the server names in another vault', () => {
	const W = id('second');
	const Z = id('z');
	const N = id('copy');
	const deleteVault = async () => {
		ann.remove(X);
		ann.remove(Y);
		ann.save(VAULT + V, null);
		await ann.sync();
		await ann.sync();
		expect(org.items.has(X)).toBe(false);
	};
	// As `finishSync` does it after `EX`
	const giveNewId = (who: Person, item: string, next: string) => {
		const record = who.records.get(ITEM + item)!;
		const { moved } = mark(who, item)!;
		const content = contentOf(record.d!) as BookmarkContent;
		who.records.set(
			ITEM + next,
			who.seal(next, record.v!, content, record.t)
		);
		who.marks.set(ITEM + next, {
			...{ revision: 0, base: null },
			...(moved && { moved }),
		});
		who.records.delete(ITEM + item);
		who.marks.delete(ITEM + item);
	};
	const moveTo = (who: Person, item: string, v: string, to: string) => {
		const record = who.records.get(ITEM + item)!;
		const content = contentOf(record.d!) as BookmarkContent;
		const target = { key: ITEM + to, record: who.seal(to, v, content) };
		const opened = who.vault(v)!.key!;
		const entry = { key: ITEM + item, record };
		return client.writeMove(who, [{ entry, target, opened }]);
	};
	beforeEach(async () => {
		const all = { 'member:ann': 'manage', 'member:ben': 'write' } as const;
		org.add(W, all, newEpoch());
		ann.write(Z, 'private', P);
		await ann.sync();
		await ben.sync();
		for (const one of [ann, ben]) one.requests = [];
	});
	const strange = (item: string, v: string) => {
		const { raw: key, version } = org.vaults.get(v) ?? {
			raw: '',
			version: 0,
		};
		const content = { title: 'theirs' } as BookmarkContent;
		const record = version
			? sealShared(item, v, { key, version }, content)
			: ann.seal(item, v, content);
		const { k, d, kv } = record;
		const of = kv === undefined ? {} : { kv, editedAt: 1 };
		return { id: item, v, k: k!, d: d!, t: null, revision: 9_999, ...of };
	};
	const everything = async (who: Person) => {
		const { records, marks } = await who.read();
		return [...records.values(), ...marks.values()].flatMap((value) =>
			[...JSON.stringify(value).matchAll(/"d":"([^"]+)"/g)].map(
				([, d]) => (contentOf(d!) as BookmarkContent).title
			)
		);
	};

	it.each([
		['a private one, in one of an organisation', Z, V, false],
		['the same with a change that waits', Z, V, true],
		['one of an organisation, in a private one', X, P, true],
		['one of an organisation, in another one', X, W, false],
	])('is left out, and nothing else: %s', async (_, item, v, isChanged) => {
		const old = ann.title(item);
		if (isChanged) ann.write(item, 'secret');
		ben.write(Y, 'by ben');
		await ben.sync();
		const there = (org.vaults.get(v) ?? ann.server.data.vaults.get(v))!;
		there.seq++;
		const { seq } = ann.vaults.get(v)!;
		ann.network = async ({ path, send }) => {
			const response = await send();
			if (path !== 'sync') return response;
			const body = (await response.json()) as SyncAnswer;
			body.vaults
				.find(({ id }) => id === v)
				?.items.push(strange(item, v));
			return Response.json(body);
		};
		const result = await ann.sync();
		expect(result).toMatchObject({ toMerge: [], lost: [], unmoved: [] });
		expect(result.refused.size).toBe(0);
		expect(ann.title(item)).toBe(isChanged ? 'secret' : old);
		expect(ann.title(Y)).toBe('by ben');
		expect(await everything(ann)).not.toContain('theirs');
		// So it comes again
		expect(ann.vaults.get(v)!.seq).toBe(seq);
		ann.network = ({ send }) => send();
		await ann.sync();
		expect(ann.vaults.get(v)!.seq).toBe(there.seq);
		expect(ann.marks.size).toBe(0);
		const now = titleThere(item) ?? ann.title(item);
		expect(now).toBe(isChanged ? 'secret' : old);
	});

	it('is left out as `current` of a conflict, too', async () => {
		ann.write(Z, 'secret');
		ann.write(Y, 'fine');
		ann.network = async ({ path, send }) => {
			const response = await send();
			if (path !== 'changes') return response;
			const body = (await response.json()) as {
				results: { id: string }[];
			};
			const results = body.results.map((one) =>
				one.id !== Z
					? one
					: {
							...{ id: Z, ok: false, code: 'S-CF' },
							current: strange(Z, V),
						}
			);
			return Response.json({ results });
		};
		const before = structuredClone(ann.server.data.items.get(Z)!);
		await ann.sync();
		expect(titleThere(Y)).toBe('fine');
		expect(ann.sent.filter(({ id }) => id === Z)).toHaveLength(1);
		expect(ann.title(Z)).toBe('secret');
		expect(mark(ann, Z)).toEqual({
			revision: before.revision,
			base: expect.any(Object) as object,
		});
		expect(await everything(ann)).not.toContain('theirs');
		ann.server.data.items.set(Z, before);
		ann.network = ({ send }) => send();
		await ann.sync();
		expect(ann.marks.size).toBe(0);
		const { d } = ann.server.data.items.get(Z)!;
		expect(contentOf(d!)).toMatchObject({ title: 'secret' });
	});

	it('is left out where the access is gone and changes wait', async () => {
		ben.write(X, 'waits');
		right('ben');
		await ben.sync();
		ben.write(id('own'), 'own', P);
		const there = ben.server.data.vaults.get(P)!;
		there.seq++;
		ben.network = async ({ path, send }) => {
			const response = await send();
			if (path !== 'sync') return response;
			const body = (await response.json()) as SyncAnswer;
			body.vaults.find(({ id }) => id === P)?.items.push(strange(X, P));
			return Response.json(body);
		};
		await ben.sync();
		expect(ben.server.data.items.size).toBe(1);
		expect(ben.title(X)).toBe('waits');
		ben.network = ({ send }) => send();
		right('ben', 'write');
		await ben.sync();
		expect(titleThere(X)).toBe('waits');
		expect(ben.marks.size).toBe(0);
	});

	it('does not hide others from a reader whose server went back', async () => {
		const add = (item: string) =>
			org.items.set(item, {
				...{ ...strange(item, W), revision: 1 },
				...{ seq: ++org.vaults.get(W)!.seq, moved: false },
			});
		org.change(() => org.vaults.get(W)!.grants.set('member:ben', 'read'));
		const backup = copyOf(org);
		for (let i = 0; i < 6; i++) add(id(`gone${i}`));
		await ben.sync();
		const known = ben.vaults.get(W)!.seq;
		const L = id('later');
		ben.write(L, 'mine', V);
		// With the same epoch: only who may write gives it a new one
		Object.assign(org, backup);
		add(L);
		expect((await ben.sync()).refused.get(ITEM + L)).toBe('EX');
		for (let i = 0; org.vaults.get(W)!.seq < known + 3; i++)
			add(id(`new${i}`));
		giveNewId(ben, L, id('later2'));
		await ben.sync();
		await ben.sync();
		const there = [...org.items.values()].filter(({ v }) => v === W);
		const here = ben
			.list(ITEM)
			.filter((item) => ben.records.get(ITEM + item)!.v === W);
		expect(here.sort()).toEqual(there.map((item) => item.id).sort());
	});

	it.each(['private', 'shared'])(
		'keeps a %s vault from being deleted unseen',
		async (kind) => {
			const vault = kind === 'private' ? P : W;
			ann.write(X, 'waits');
			right('ann');
			await ann.sync();
			ann.write(id('own'), 'own', W);
			const there = (org.vaults.get(vault) ??
				ann.server.data.vaults.get(vault))!;
			there.seq++;
			const entry = strange(X, vault);
			ann.network = async ({ path, send }) => {
				const response = await send();
				if (path !== 'sync') return response;
				const body = (await response.json()) as SyncAnswer;
				body.vaults.find(({ id }) => id === vault)?.items.push(entry);
				return Response.json(body);
			};
			const inside = ann
				.list(ITEM)
				.filter((item) => ann.records.get(ITEM + item)!.v === vault);
			for (const item of inside) ann.remove(item);
			ann.save(VAULT + vault, null);
			ann.requests = [];
			const { refused, toConfirm } = await ann.sync();
			expect([...refused]).toEqual([[VAULT + vault, 'S-CF']]);
			expect(toConfirm).toEqual([]);
			expect(ann.vault(vault)).toBeDefined();
			if (kind === 'private') expect(ann.title(Z)).toBe('private');
			const pulls = ann.requests.filter(({ path }) => path === 'sync');
			expect(pulls).toHaveLength(1);
			const kinds = ann.sent.map(({ kind }) => kind);
			expect(kinds).toEqual(kind === 'private' ? ['item'] : []);
			expect((await ann.sync()).refused.size).toBe(0);
			expect(ann.vault(vault)).toBeDefined();
		}
	);

	describe('as its id is free again after its vault was deleted', () => {
		it('without a change that waits', async () => {
			await deleteVault();
			ann.write(X, 'reused', W);
			await ann.sync();
			ben.write(id('new'), 'new', W);
			expect((await ben.sync()).refused.size).toBe(0);
			expect(titleThere(id('new'))).toBe('new');
			expect(ben.vault(V)).toBeUndefined();
			expect(ben.title(X)).toBeUndefined();
			await ben.sync();
			expect(ben.title(X)).toBe('reused');
			expect(ben.records.get(ITEM + X)!.v).toBe(W);
			expect(ben.marks.size).toBe(0);
		});

		it.each(['changed', 'new'])(
			'with an entry that waits: %s',
			async (kind) => {
				const item = kind === 'new' ? id('fresh') : X;
				ben.write(item, 'mine', V);
				await deleteVault();
				ann.write(item, 'reused', W);
				await ann.sync();
				for (let i = 0; i < 2; i++) {
					const result = await ben.sync();
					expect(result.lostVaults).toEqual([V]);
					expect([...result.refused]).toEqual([[ITEM + item, 'EX']]);
					expect(ben.title(item)).toBe('mine');
					expect(await everything(ben)).not.toContain('reused');
				}
				expect(ben.sent).toEqual([]);
				await moveTo(ben, item, P, N);
				await ben.sync();
				await ben.sync();
				expect(ben.title(N)).toBe('mine');
				expect(ben.title(item)).toBe('reused');
				expect(titleThere(item)).toBe('reused');
				expect(ben.marks.size).toBe(0);
				expect(ben.vault(V)).toBeUndefined();
			}
		);
	});

	it('as somebody has taken the id of a copy that waits', async () => {
		await moveTo(ann, X, P, N);
		ben.write(N, 'planted', W);
		await ben.sync();
		for (let i = 0; i < 2; i++) {
			const { refused } = await ann.sync();
			expect([...refused]).toEqual([[ITEM + N, 'EX']]);
		}
		expect(ann.sent).toEqual([]);
		expect(ann.title(N)).toBe('x');
		expect(ann.title(X)).toBe('x');
		giveNewId(ann, N, id('copy2'));
		await ann.sync();
		await ann.sync();
		expect(ann.title(id('copy2'))).toBe('x');
		expect(ann.title(X)).toBeUndefined();
		expect(titleThere(X)).toBeNull();
		expect(ann.title(N)).toBe('planted');
		expect(ann.marks.size).toBe(0);
	});

	it('as that of a copy which was removed on its way', async () => {
		await moveTo(ann, X, P, N);
		ann.network = async ({ path, send }) => {
			if (path === 'changes') throw new TypeError('offline');
			return send();
		};
		await expect(ann.sync()).rejects.toThrow();
		ann.network = ({ send }) => send();
		ann.remove(N);
		expect(mark(ann, N)!.sent).toBeTruthy();
		ben.write(N, 'planted', W);
		await ben.sync();
		ann.requests = [];
		expect((await ann.sync()).refused.size).toBe(0);
		await ann.sync();
		expect(ann.sent).toEqual([]);
		expect(ann.title(N)).toBe('planted');
		expect(ann.title(X)).toBe('x');
		expect(ann.marks.size).toBe(0);
	});

	it('as only the tombstone of it is there, which came long ago', async () => {
		ben.write(N, 'planted', W);
		await ben.sync();
		await ann.sync();
		ann.remove(N);
		await ann.sync();
		await ann.sync();
		await moveTo(ann, X, P, N);
		for (let i = 0; i < 2; i++)
			expect([...(await ann.sync()).refused]).toEqual([[ITEM + N, 'EX']]);
		giveNewId(ann, N, id('copy2'));
		await ann.sync();
		expect(ann.title(id('copy2'))).toBe('x');
		expect(ann.title(X)).toBeUndefined();
		expect(ann.marks.size).toBe(0);
	});

	describe('or in the same one, instead of a copy', () => {
		it('which was removed on its way: the source stays', async () => {
			await moveTo(ann, X, W, N);
			ann.network = async ({ path, send }) => {
				if (path === 'changes') throw new TypeError('offline');
				return send();
			};
			await expect(ann.sync()).rejects.toThrow();
			ann.network = ({ send }) => send();
			ann.remove(N);
			ben.write(N, 'planted', W);
			await ben.sync();
			const { unmoved } = await ann.sync();
			expect(unmoved).toEqual([{ key: ITEM + X, reason: 'changed' }]);
			await ann.sync();
			expect(titleThere(X)).toBe('x');
			expect(ann.title(X)).toBe('x');
			expect(ann.title(N)).toBe('planted');
		});

		it.each(['mine', 'theirs'])(
			'which waits: the source goes only with %s',
			async (side) => {
				await moveTo(ann, X, W, N);
				ben.write(N, 'planted', W);
				await ben.sync();
				expect((await ann.sync()).toMerge).toEqual([ITEM + N]);
				const seen = {
					record: ann.records.get(ITEM + N)!,
					mark: structuredClone(mark(ann, N)!),
				};
				const chosen =
					side === 'mine' ? seen.record : seen.mark.theirs!.record!;
				await client.writeMerge(
					ann,
					ITEM + N,
					seen,
					chosen,
					ann.vault(W)!.key
				);
				const { unmoved } = await ann.sync();
				const isMine = side === 'mine';
				expect(unmoved).toEqual(
					isMine ? [] : [{ key: ITEM + X, reason: 'changed' }]
				);
				expect(titleThere(X)).toBe(isMine ? null : 'x');
				expect(titleThere(N)).toBe(isMine ? 'x' : 'planted');
				expect(ann.marks.size).toBe(0);
			}
		);
	});

	it.each([false, true])(
		'as it was used again after a restored backup, changed: %s',
		async (isChanged) => {
			const backup = copyOf(org);
			const L = id('later');
			ben.write(L, 'later', V);
			await ben.sync();
			if (isChanged) ben.write(L, 'changed');
			Object.assign(org, backup);
			for (const vault of org.vaults.values()) vault.epoch = newEpoch();
			org.items.set(L, {
				...{ ...strange(L, W), revision: 1 },
				...{ seq: ++org.vaults.get(W)!.seq, moved: false },
			});
			ben.requests = [];
			const { refused } = await ben.sync();
			expect([...refused]).toEqual([[ITEM + L, 'EX']]);
			expect(ben.sent).toEqual([]);
			// The epoch is new, but nothing of it is known
			const { epoch } = org.vaults.get(W)!;
			expect(ben.vaults.get(W)).toEqual({ seq: 0, epoch });
			giveNewId(ben, L, id('later2'));
			await ben.sync();
			await ben.sync();
			expect(titleThere(id('later2'))).toBe(
				isChanged ? 'changed' : 'later'
			);
			expect(ben.title(L)).toBe('theirs');
			expect(ben.marks.size).toBe(0);
		}
	);
});

describe('lost access', () => {
	it('drops the vault and its entries, and keeps what was not sent', async () => {
		ben.write(X, 'mine');
		const sealed = ben.records.get(ITEM + X);
		right('ben');
		const result = await ben.sync();
		expect(result.lost).toEqual([{ vault: V, unsent: 1 }]);
		expect(result.lostVaults).toEqual([]);
		expect(ben.vault(V)).toBeUndefined();
		expect(ben.vaults.has(V)).toBe(false);
		expect(ben.list(ITEM)).toEqual([X]);
		expect(ben.records.get(ITEM + X)).toEqual(sealed);
		expect(ben.canOpen(X, sealed!)).toBe(true);
		expect(ben.sent).toEqual([]);
		expect(client.isHidden(await ben.read(), V)).toBe(true);
	});

	it('leaves nothing behind without unsent changes, and is told once', async () => {
		right('ben');
		expect((await ben.sync()).lost).toEqual([{ vault: V, unsent: 0 }]);
		expect((await ben.sync()).lost).toEqual([]);
		expect(ben.kept.size).toBe(0);
		expect([...ben.records.keys()].filter((k) => k.includes(V))).toEqual(
			[]
		);
		expect(ben.list(ITEM)).toEqual([]);
	});

	it('does not count what was changed back', async () => {
		ben.trash(X);
		ben.save(ITEM + X, { ...ben.records.get(ITEM + X), t: null });
		right('ben');
		expect((await ben.sync()).lost).toEqual([{ vault: V, unsent: 0 }]);
		expect(ben.list(ITEM)).toEqual([]);
	});

	it('is told by the next sync if this one fails afterwards', async () => {
		ben.write(id('own'), 'own', P);
		right('ben');
		ben.network = ({ path, send }) =>
			path === 'changes'
				? Promise.reject(new TypeError('offline'))
				: send();
		await expect(ben.sync()).rejects.toThrow();
		ben.network = ({ send }) => send();
		expect((await ben.sync()).lost).toEqual([{ vault: V, unsent: 0 }]);
	});

	it('sends what has waited once the access is back', async () => {
		ben.write(X, 'mine');
		ben.write(id('new'), 'new', V);
		rest('ben', true);
		expect((await ben.sync()).lost).toEqual([{ vault: V, unsent: 2 }]);
		await ben.sync();
		expect(ben.sent).toEqual([]);
		rest('ben', false);
		await ben.sync();
		expect(titleThere(X)).toBe('mine');
		expect(titleThere(id('new'))).toBe('new');
		expect(ben.title(Y)).toBe('y');
		expect(ben.marks.size).toBe(0);
		expect(ben.kept.size).toBe(0);
	});

	it('asks about what others have changed meanwhile', async () => {
		ben.write(X, 'mine');
		right('ben');
		await ben.sync();
		ann.write(X, 'theirs');
		await ann.sync();
		right('ben', 'write');
		expect((await ben.sync()).toMerge).toEqual([ITEM + X]);
		expect(ben.title(X)).toBe('mine');
		expect(titleThere(X)).toBe('theirs');
	});

	it('keeps an open conflict with both sides', async () => {
		ben.write(X, 'mine');
		ann.write(X, 'theirs');
		await ann.sync();
		await ben.sync();
		const before = mark(ben, X);
		right('ben');
		const result = await ben.sync();
		expect(result).toMatchObject({ lost: [{ unsent: 1 }], toMerge: [] });
		expect(mark(ben, X)).toEqual(before);
		right('ben', 'write');
		expect((await ben.sync()).toMerge).toEqual([ITEM + X]);
	});

	it('knows after the return whether a request had arrived', async () => {
		ben.write(X, 'mine');
		ben.network = async ({ path, send }) => {
			const response = await send();
			if (path === 'changes') throw new TypeError('reset');
			return response;
		};
		await expect(ben.sync()).rejects.toThrow();
		ben.network = ({ send }) => send();
		right('ben');
		await ben.sync();
		right('ben', 'write');
		ben.requests = [];
		await ben.sync();
		expect(ben.sent).toEqual([]);
		expect(ben.marks.size).toBe(0);
	});

	it('keeps a new name of the vault', async () => {
		ann.rename(V, 'new');
		rest('ann', true);
		expect((await ann.sync()).lost).toEqual([{ vault: V, unsent: 1 }]);
		expect(ann.vault(V)).toBeUndefined();
		rest('ann', false);
		await ann.sync();
		expect(nameIn(org.vaults.get(V)!.name!).name).toBe('new');
		expect(ann.kept.size).toBe(0);
	});

	it('undoes a deletion of the vault which was not sent', async () => {
		ann.remove(X);
		ann.remove(Y);
		ann.save(VAULT + V, null);
		rest('ann', true);
		expect((await ann.sync()).lost).toEqual([{ vault: V, unsent: 0 }]);
		expect(ann.marks.size).toBe(0);
		rest('ann', false);
		await ann.sync();
		expect(ann.list(ITEM).sort()).toEqual([X, Y].sort());
	});

	// The answer is the same `NF` as for an entry that is gone
	it('for a moment does not end a removal', async () => {
		ann.remove(X);
		let isFirst = true;
		ann.network = async ({ path, send }) => {
			if (path !== 'changes' || !isFirst) return send();
			isFirst = false;
			rest('ann', true);
			const response = await send();
			rest('ann', false);
			return response;
		};
		await ann.sync();
		await ann.sync();
		expect(titleThere(X)).toBeNull();
		expect(ann.marks.size).toBe(0);
	});

	// They come as unknown, like private ones after a restored backup
	it('never sends the vaults of a deleted organisation as private', async () => {
		ann.write(X, 'mine');
		org.isGone = true;
		expect((await ann.sync()).lost).toEqual([{ vault: V, unsent: 1 }]);
		await ann.sync();
		expect(ann.server.violations).toEqual([]);
		expect(ann.sent).toEqual([]);
		expect(ann.vault(P)).toBeDefined();
	});
});

// Only then can its id be taken again
describe('a vault under the id of one whose organisation was deleted', () => {
	let next: FakeOrg;
	const replaceOrg = () => {
		org.isGone = true;
		for (const { server } of [ann, ben]) server.org = next;
	};
	beforeEach(async () => {
		next = new FakeOrg('org-2');
		next.members = org.members;
		const all = { 'member:ann': 'manage', 'member:ben': 'write' } as const;
		next.add(V, all, newEpoch());
		const cat = new Person('ann', next);
		await cat.sync();
		cat.write(id('other'), 'of org 2', V);
		await cat.sync();
	});
	const inNext = () => [...next.items.keys()];

	it('is another one', async () => {
		replaceOrg();
		expect((await ben.sync()).lost).toEqual([{ vault: V, unsent: 0 }]);
		expect(ben.list(ITEM)).toEqual([]);
		expect((await ben.sync()).lost).toEqual([]);
		expect(ben.vault(V)!.org).toBe('org-2');
		expect(ben.list(ITEM)).toEqual([id('other')]);
		expect(ben.sent).toEqual([]);
		expect(ben.marks.size + ben.kept.size).toBe(0);
	});

	it('is another one, too, if the loss was not told yet', async () => {
		right('ben');
		ben.write(id('own'), 'own', P);
		ben.network = ({ path, send }) =>
			path === 'changes'
				? Promise.reject(new TypeError('offline'))
				: send();
		await expect(ben.sync()).rejects.toThrow();
		ben.network = ({ send }) => send();
		replaceOrg();
		expect((await ben.sync()).lost).toEqual([{ vault: V, unsent: 0 }]);
		await ben.sync();
		expect(ben.vault(V)!.org).toBe('org-2');
	});

	it.each([
		['still there', async () => []],
		[
			'lost before',
			async () => {
				right('ben');
				return (await ben.sync()).lost;
			},
		],
	])('gets nothing that waits, the old one %s', async (_, before) => {
		ben.write(X, 'mine');
		ben.write(id('new'), 'new', V);
		const waits = [X, id('new')];
		const records = waits.map((item) => ben.records.get(ITEM + item));
		const told = await before();
		replaceOrg();
		told.push(...(await ben.sync()).lost);
		expect(told).toEqual([{ vault: V, unsent: 2 }]);
		for (let i = 0; i < 2; i++) {
			expect(await ben.sync()).toMatchObject({
				...{ lost: [], toSeal: [], toMerge: [], lostVaults: [] },
			});
			expect(client.isHidden(await ben.read(), V)).toBe(true);
		}
		expect(ben.sent).toEqual([]);
		expect(inNext()).toEqual([id('other')]);
		waits.forEach((item, i) => {
			expect(ben.records.get(ITEM + item)).toEqual(records[i]);
			expect(ben.canOpen(item, records[i]!)).toBe(true);
		});

		// The old one returns with a backup
		org.isGone = false;
		right('ben', 'write');
		ben.server.org = org;
		await ben.sync();
		expect(titleThere(X)).toBe('mine');
		expect(ben.marks.size + ben.kept.size).toBe(0);
	});

	it('comes once nothing waits any more', async () => {
		ben.write(X, 'mine');
		replaceOrg();
		await ben.sync();
		ben.records.delete(ITEM + X);
		ben.marks.delete(ITEM + X);
		await ben.sync();
		await ben.sync();
		expect(ben.list(ITEM)).toEqual([id('other')]);
		expect(ben.kept.size).toBe(0);
	});

	it('does not get a new name that waits', async () => {
		ann.rename(V, 'new');
		replaceOrg();
		const { name } = next.vaults.get(V)!;
		expect((await ann.sync()).lost).toEqual([{ vault: V, unsent: 1 }]);
		await ann.sync();
		expect(ann.sent).toEqual([]);
		expect(next.vaults.get(V)!.name).toBe(name);
		const { record } = ann.kept.get(V)!.vault!;
		expect(record.org).toBe('org-1');
		expect(nameIn(record.name!).name).toBe('new');
	});

	it('gets nothing of one that was deleted before', async () => {
		ben.write(X, 'mine');
		ann.remove(X);
		ann.remove(Y);
		ann.save(VAULT + V, null);
		await ann.sync();
		await ann.sync();
		expect((await ben.sync()).lostVaults).toEqual([V]);
		replaceOrg();
		expect((await ben.sync()).lost).toEqual([{ vault: V, unsent: 1 }]);
		await ben.sync();
		expect(ben.sent).toEqual([]);
		expect(ben.canOpen(X, ben.records.get(ITEM + X)!)).toBe(true);
		expect(inNext()).toEqual([id('other')]);
	});
});

describe('a right that is too weak', () => {
	it('keeps the change, tells it and does not send it', async () => {
		ben.write(X, 'mine');
		right('ben', 'read');
		for (let i = 0; i < 2; i++) {
			const { refused } = await ben.sync();
			expect([...refused]).toEqual([[ITEM + X, 'A-NATR']]);
		}
		expect(ben.sent).toEqual([]);
		expect(ben.title(X)).toBe('mine');
		right('ben', 'write');
		await ben.sync();
		expect(titleThere(X)).toBe('mine');
	});

	it('taken away while the request is on its way', async () => {
		ben.write(X, 'mine');
		ben.network = async ({ path, send }) => {
			if (path === 'changes') right('ben', 'read');
			return send();
		};
		const { refused } = await ben.sync();
		expect([...refused]).toEqual([[ITEM + X, 'A-NATR']]);
		expect(ben.title(X)).toBe('mine');
		await ben.sync();
		expect(ben.sent).toHaveLength(1);
	});

	it('leaves no marks where one may only read', async () => {
		right('ben', 'read');
		await ben.sync();
		// A restored backup: X never existed, Y is an older one
		const vault = org.vaults.get(V)!;
		org.items.delete(X);
		ann.write(Y, 'older');
		await ann.sync();
		vault.epoch = newEpoch();
		org.items.get(Y)!.revision = ben.revisions.get(ITEM + Y)!;
		await ben.sync();
		expect(ben.marks.size).toBe(0);
		expect(ben.title(X)).toBeUndefined();
		expect(ben.title(Y)).toBe('older');
	});

	it('brings back an entry that only `manage` can delete for good', async () => {
		ben.trash(X);
		await ben.sync();
		ben.remove(X);
		const { refused } = await ben.sync();
		expect([...refused]).toEqual([[ITEM + X, 'A-NATR']]);
		expect(ben.title(X)).toBe('x');
		expect(ben.marks.size).toBe(0);
		expect((await ben.sync()).refused.size).toBe(0);
	});

	it('brings back an entry if the right goes during the request', async () => {
		ann.remove(X);
		ann.network = async ({ path, send }) => {
			if (path === 'changes')
				org.change(() => {
					org.members.get('ann')!.role = 'member';
					org.vaults.get(V)!.grants.set('member:ann', 'write');
				});
			return send();
		};
		expect((await ann.sync()).refused.get(ITEM + X)).toBe('A-NATR');
		expect(ann.title(X)).toBe('x');
		expect(ann.marks.size).toBe(0);
	});

	it('brings back a new entry whose creation had no answer yet', async () => {
		const Z = id('z');
		ben.write(Z, 'z', V);
		// Never arrived, but ben cannot know that
		ben.network = async ({ path, send }) => {
			if (path === 'changes') throw new TypeError('offline');
			return send();
		};
		await expect(ben.sync()).rejects.toThrow();
		ben.remove(Z);
		ben.network = ({ send }) => send();
		const { refused } = await ben.sync();
		expect(refused.get(ITEM + Z)).toBe('A-NATR');
		expect(ben.title(Z)).toBe('z');
		expect(titleThere(Z)).toBe('z');
		expect(mark(ben, Z)).toBeUndefined();
	});

	// The mark of the vault has the grant of before the renewal, too
	it('brings back a vault with the current key after a conflict', async () => {
		ann.rename(V, 'new');
		org.renew(V);
		expect((await ann.sync()).toMerge).toEqual([VAULT + V]);
		ann.write(X, 'mine');
		ann.marks.get(ITEM + X)!.sent = ann.records.get(ITEM + X);
		ann.remove(X);
		ann.remove(Y);
		ann.save(VAULT + V, null);
		right('ann', 'write');
		org.change(() => (org.members.get('ann')!.role = 'member'));
		org.renew(V);
		await ann.sync();
		expect(ann.vault(V)!.version).toBe(3);
		const record = ann.records.get(ITEM + X)!;
		expect(record.kv).toBe(2);
		expect(ann.canOpen(X, record)).toBe(true);
	});

	it('brings back a vault that only `manage` can delete', async () => {
		ann.remove(X);
		ann.remove(Y);
		ann.save(VAULT + V, null);
		right('ann', 'write');
		const { refused, toConfirm } = await ann.sync();
		expect(refused.get(VAULT + V)).toBe('A-NATR');
		expect(toConfirm).toEqual([]);
		expect(ann.list(ITEM).sort()).toEqual([X, Y].sort());
		expect(ann.marks.size).toBe(0);
	});
});

describe('a renewed vault', () => {
	it('is no change by a person', async () => {
		ben.trash(Y);
		org.renew(V);
		const result = await ben.sync();
		expect(result).toMatchObject({ toMerge: [], toSeal: [] });
		expect(ben.records.get(ITEM + X)!.kv).toBe(2);
		expect(org.items.get(Y)!.t).toBe(5);
		expect(ben.marks.size).toBe(0);
		expect(ben.kept.size).toBe(0);
		expect(org.damaged()).toEqual([]);
	});

	it('waits with an edit until its item key is sealed anew', async () => {
		ben.write(X, 'mine');
		org.renew(V);
		for (let i = 0; i < 2; i++) {
			const { toSeal, toMerge } = await ben.sync();
			expect({ toSeal, toMerge }).toEqual({
				toSeal: [ITEM + X],
				toMerge: [],
			});
		}
		expect(ben.sent).toEqual([]);
		expect(ben.canOpen(X, ben.records.get(ITEM + X)!)).toBe(true);
		expect(ben.kept.get(V)!.grants).toMatchObject([
			{ kv: 1, version: 1, member: { keyId: 1 } },
		]);

		expect(await sealAnew(ben, X)).toBe(true);
		await ben.sync();
		expect(titleThere(X)).toBe('mine');
		expect(org.damaged()).toEqual([]);
		await ben.sync();
		expect(ben.kept.size).toBe(0);
	});

	it('while the request is on its way: `S-KV`', async () => {
		ben.write(X, 'mine');
		let renewed = false;
		ben.network = async ({ path, send }) => {
			if (path === 'changes' && !renewed) org.renew(V);
			renewed ||= path === 'changes';
			return send();
		};
		const { toSeal, refused } = await ben.sync();
		expect(toSeal).toEqual([ITEM + X]);
		expect(refused.size).toBe(0);
		expect(ben.sent).toHaveLength(1);
		expect(ben.canOpen(X, ben.records.get(ITEM + X)!)).toBe(true);
	});

	it.each(['request', 'answer'])(
		'after a lost %s, and before the next sync',
		async (what) => {
			ben.write(X, 'mine');
			ben.network = async ({ path, send }) => {
				if (path !== 'changes') return send();
				if (what === 'answer') await send();
				throw new TypeError('offline');
			};
			await expect(ben.sync()).rejects.toThrow();
			ben.network = ({ send }) => send();
			org.renew(V);
			ben.requests = [];
			const { toSeal, toMerge } = await ben.sync();
			expect(toMerge).toEqual([]);
			expect(ben.sent).toEqual([]);
			if (what === 'answer') {
				expect(toSeal).toEqual([]);
				expect(ben.marks.size).toBe(0);
			} else {
				expect(toSeal).toEqual([ITEM + X]);
				expect(mark(ben, X)!.sent).toBeUndefined();
			}
			expect(ben.title(X)).toBe('mine');
		}
	);

	it('keeps the old key for a conflict, and finds the return', async () => {
		ben.write(X, 'mine');
		right('ben');
		await ben.sync();
		ann.write(X, 'theirs');
		await ann.sync();
		org.renew(V);
		right('ben', 'write');
		expect((await ben.sync()).toMerge).toEqual([ITEM + X]);
		const { base, theirs } = mark(ben, X)!;
		for (const old of [ben.records.get(ITEM + X), base, theirs!.record])
			expect(ben.canOpen(X, old!)).toBe(true);
	});

	it('keeps a new name until it is sealed anew', async () => {
		ann.rename(V, 'new');
		org.renew(V);
		const { toMerge } = await ann.sync();
		// Locked, nobody can tell whether somebody else has renamed it too
		expect(toMerge).toEqual([VAULT + V]);
		const record = ann.vault(V)!;
		expect(record).toMatchObject({ version: 2, nameVersion: 1 });
		const seen = { record, mark: ann.marks.get(VAULT + V)! };
		const rest = { ...record };
		delete rest.nameVersion;
		const name = sealName('new', keyIn(record.key!));
		const next = { ...rest, name };
		await client.writeMerge(ann, VAULT + V, seen, next, record.key);
		await ann.sync();
		expect(nameIn(org.vaults.get(V)!.name!)).toMatchObject({ name: 'new' });
		expect(ann.marks.size).toBe(0);
	});

	// Both histories have a version 2, with different keys
	it('of a restored server is not taken for the one before', async () => {
		org.renew(V);
		await ann.sync();
		await ben.sync();
		ben.write(X, 'mine');
		const vault = org.vaults.get(V)!;
		vault.version = 1;
		org.renew(V);
		vault.epoch = newEpoch();
		const { toSeal } = await ben.sync();
		expect(toSeal).toEqual([ITEM + X]);
		expect(ben.canOpen(X, ben.records.get(ITEM + X)!)).toBe(true);
		expect(org.damaged()).toEqual([]);
		await sealAnew(ben, X);
		await ben.sync();
		expect(titleThere(X)).toBe('mine');
		expect(org.damaged()).toEqual([]);
	});

	it('of a restored server neither, if the backup had an older key', async () => {
		const { vaults, items } = copyOf(org);
		ann.write(Y, 'waits with the first key');
		org.renew(V);
		await ann.sync();
		ann.write(X, 'waits with the second key');
		Object.assign(org, { vaults, items });
		org.vaults.get(V)!.epoch = newEpoch();
		await ann.sync();
		// Another key with the number of the second one
		org.renew(V);
		await ann.sync();
		expect(org.damaged()).toEqual([]);
		expect(ann.canOpen(X, ann.records.get(ITEM + X)!)).toBe(true);
		await sealAnew(ann, X);
		await sealAnew(ann, Y);
		await ann.sync();
		expect(titleThere(X)).toBe('waits with the second key');
		expect(titleThere(Y)).toBe('waits with the first key');
		expect(org.damaged()).toEqual([]);
	});

	// A backup of before the deletion, perhaps with another key of version 2
	it.each([
		['a new entry', id('new'), true],
		['an edited entry', X, true],
		['a new entry and the same key', id('new'), false],
	])('comes back after its deletion, with %s', async (_, item, isOther) => {
		let backup = copyOf(org);
		org.renew(V);
		if (!isOther) backup = copyOf(org);
		await ann.sync();
		await ben.sync();
		ben.write(item, 'unsent', V);
		ann.remove(X);
		ann.remove(Y);
		ann.save(VAULT + V, null);
		await ann.sync();
		await ann.sync();
		expect((await ben.sync()).lostVaults).toEqual([V]);
		Object.assign(org, { vaults: backup.vaults, items: backup.items });
		org.vaults.get(V)!.epoch = newEpoch();
		if (isOther) org.renew(V);
		const { toSeal, toMerge } = await ben.sync();
		const key = ITEM + item;
		expect(toSeal).toEqual(isOther && item !== X ? [key] : []);
		expect(ben.canOpen(item, ben.records.get(key)!)).toBe(true);
		expect(org.damaged()).toEqual([]);
		if (toMerge.length > 0) {
			const seen = {
				record: ben.records.get(key)!,
				mark: mark(ben, item)!,
			};
			const { key: opened } = ben.vault(V)!;
			const next = ben.seal(item, V, {
				title: 'unsent',
			} as BookmarkContent);
			await client.writeMerge(ben, key, seen, next, opened);
		} else if (toSeal.length > 0) await sealAnew(ben, item);
		await ben.sync();
		expect(titleThere(item)).toBe('unsent');
		expect(org.damaged()).toEqual([]);
		expect(ben.marks.size).toBe(0);
		expect(ben.kept.size).toBe(0);
	});

	it.each(['team', 'org'])(
		'opens what waits with the old key of the %s',
		async (via) => {
			const who = via === 'team' ? ben : ann;
			org.change(() => {
				org.teams.set('team', new Set(['ben']));
				org.vaults.get(V)!.grants = new Map(
					via === 'team'
						? [['team:team', 'write']]
						: [['org', 'manage']]
				);
			});
			await who.sync();
			expect(who.vault(V)!.via).toBe(via);
			who.write(X, 'mine');
			const record = who.records.get(ITEM + X)!;
			const { orgKey, teams } = who.orgs[0]!;
			const pair = via === 'org' ? orgKey! : teams![0]!.key!;
			const { keyId, publicKey } = pair;
			org.renewKey(via === 'team' ? id('team') : 'org');
			org.renew(V);
			expect((await who.sync()).toSeal).toEqual([ITEM + X]);
			expect(who.kept.get(V)!.grants).toMatchObject([
				{ kv: 1, via, group: { keyId, publicKey } },
			]);
			expect(who.canOpen(X, record)).toBe(true);
			expect(await sealAnew(who, X)).toBe(true);
			await who.sync();
			expect(titleThere(X)).toBe('mine');
			expect(who.kept.size).toBe(0);
		}
	);

	it('comes back after a loss without anything unsent', async () => {
		right('ben');
		await ben.sync();
		org.vaults.get(V)!.epoch = newEpoch();
		right('ben', 'write');
		expect(await ben.sync()).toMatchObject({ toSeal: [], lost: [] });
		expect(ben.title(X)).toBe('x');
		expect(ben.kept.size).toBe(0);
	});

	it('refuses what is sealed with a key the device has no more', async () => {
		const old = ben.records.get(ITEM + X)!;
		const { key: before } = ben.vault(V)!;
		org.renew(V);
		await ben.sync();
		const now = await ben.read();
		const { key } = ben.vault(V)!;
		const current = ben.records.get(ITEM + X)!;
		expect(client.isStorable(now, old, before)).toBe(false);
		expect(client.isStorable(now, current, key)).toBe(true);
		expect(client.isStorable(now, current, before)).toBe(false);
		const { key: own } = ben.vault(P)!;
		expect(client.isStorable(now, { v: P, k: 'k', d: 'd' }, own)).toBe(
			true
		);
	});

	it('refuses the key a page has opened if the number stands for another', async () => {
		const { vaults, items } = copyOf(org);
		org.renew(V);
		await ben.sync();
		const opened = ben.vault(V)!;
		Object.assign(org, { vaults, items });
		org.vaults.get(V)!.epoch = newEpoch();
		org.renew(V);
		await ben.sync();
		const key = { key: keyIn(opened.key!), version: 2 };
		const content = { title: 'mine' } as BookmarkContent;
		const record = sealShared(X, V, key, content);
		ben.write(X, 'mine');
		ann.write(X, 'theirs');
		await ann.sync();
		await ann.sync();
		await sealAnew(ann, X);
		await ann.sync();
		await ben.sync();
		const seen = {
			record: ben.records.get(ITEM + X)!,
			mark: mark(ben, X)!,
		};
		expect(seen.mark.theirs).toBeDefined();
		const store = [ben, ITEM + X, seen, record, opened.key!] as const;
		expect(await client.writeMerge(...store)).toBe(false);
		expect(await client.writeSealed(...store)).toBe(false);
		const added = new Map([[ITEM + id('both'), record]]);
		expect(
			await client.writeMerge(
				...([ben, ITEM + X, seen] as const),
				ben.records.get(ITEM + X)!,
				opened.key,
				added
			)
		).toBe(false);
		// Y was not changed by anybody
		ben.write(id('own'), 'own', P);
		const own = ben.records.get(ITEM + id('own'))!;
		const move = {
			entry: { key: ITEM + id('own'), record: own },
			target: {
				key: ITEM + id('copy'),
				record: sealShared(id('copy'), V, key, content),
			},
			opened: opened.key!,
		};
		expect(await client.writeMove(ben, [move])).toEqual({
			key: ITEM + id('own'),
			reason: 'key',
		});
	});
});

describe('moving across', () => {
	const N = id('copy');
	const move = (who: Person, item: string, v: string, to = N) => {
		const record = who.records.get(ITEM + item)!;
		const content = contentOf(record.d!) as BookmarkContent;
		return client.writeMove(who, [
			{
				entry: { key: ITEM + item, record },
				target: { key: ITEM + to, record: who.seal(to, v, content) },
				opened: who.vault(v)!.key!,
			},
		]);
	};

	it('creates the copy first, and deletes once that is confirmed', async () => {
		expect(await move(ann, X, P)).toBeUndefined();
		expect(ann.list(ITEM)).toContain(X);
		await ann.sync();
		expect(ann.sent.map(({ kind, id }) => [kind, id])).toEqual([
			['item', N],
			['deleteItem', X],
		]);
		expect(titleThere(X)).toBeNull();
		expect(ann.title(N)).toBe('x');
		expect(ann.title(X)).toBeUndefined();
		expect(ann.marks.size).toBe(0);
	});

	it.each(['request', 'answer'])(
		'has one copy at the end after a lost %s',
		async (what) => {
			await move(ann, X, P);
			ann.network = async ({ path, send }) => {
				if (path !== 'changes') return send();
				if (what === 'answer') await send();
				throw new TypeError('offline');
			};
			await expect(ann.sync()).rejects.toThrow();
			expect(titleThere(X)).toBe('x');
			expect(ann.title(X)).toBe('x');
			expect(await move(ann, X, P, id('second'))).toMatchObject({
				reason: 'moving',
			});
			ann.network = ({ send }) => send();
			await ann.sync();
			expect(titleThere(X)).toBeNull();
			expect(ann.server.data.items.size).toBe(1);
		}
	);

	it.each(['S-FL', 'A-NATR'])(
		'stays after %s in the target',
		async (code) => {
			ben.write(Y, 'own', V);
			await ben.sync();
			const own = id('own');
			ben.write(own, 'own', P);
			await ben.sync();
			await move(ben, own, V);
			if (code === 'S-FL') org.maxItems = 0;
			else right('ben', 'read');
			expect((await ben.sync()).refused.get(ITEM + N)).toBe(code);
			expect(ben.title(own)).toBe('own');
			expect(ben.server.data.items.get(own)!.k).not.toBeNull();
		}
	);

	it('stays if the target is lost, and goes on after its return', async () => {
		const own = id('own');
		ben.write(own, 'own', P);
		await ben.sync();
		await move(ben, own, V);
		right('ben');
		await ben.sync();
		expect(ben.title(own)).toBe('own');
		right('ben', 'write');
		await ben.sync();
		expect(titleThere(N)).toBe('own');
		expect(ben.title(own)).toBeUndefined();
	});

	it('ends if both vaults come back at once', async () => {
		const W = id('other');
		org.add(W, { 'member:ann': 'manage' }, newEpoch());
		await ann.sync();
		await move(ann, X, W);
		ann.network = async ({ path, send }) => {
			const response = await send();
			if (path === 'changes') throw new TypeError('offline');
			return response;
		};
		await expect(ann.sync()).rejects.toThrow();
		ann.network = ({ send }) => send();
		rest('ann', true);
		await ann.sync();
		expect(ann.list(ITEM)).toEqual([N]);
		rest('ann', false);
		await ann.sync();
		expect(ann.list(ITEM).sort()).toEqual([N, Y].sort());
		expect(titleThere(X)).toBeNull();
	});

	it('stays if somebody has changed it meanwhile', async () => {
		await move(ann, X, P);
		ann.write(X, 'later');
		await ann.sync();
		expect(titleThere(X)).toBe('later');
		expect(ann.title(N)).toBe('x');

		await move(ann, Y, P, id('copy2'));
		ben.write(Y, 'by ben');
		let isFirst = true;
		ann.network = async ({ path, send }) => {
			const response = await send();
			if (path === 'changes' && isFirst) {
				isFirst = false;
				await ben.sync();
			}
			return response;
		};
		await ann.sync();
		expect(titleThere(Y)).toBe('by ben');
		expect(ann.title(Y)).toBe('by ben');
	});

	it('needs the right to delete, or it would only make copies', async () => {
		expect(await move(ben, X, P)).toEqual({
			...{ key: ITEM + X, reason: 'A-NATR' },
		});
	});

	it('does not begin where nothing may be written, or into no vault', async () => {
		const own = id('own');
		ben.write(own, 'own', P);
		await ben.sync();
		right('ben', 'read');
		await ben.sync();
		expect(await move(ben, own, V)).toEqual({
			...{ key: ITEM + own, reason: 'A-NATR' },
		});
		const record = ben.seal(N, P, { title: 'x' } as BookmarkContent);
		ben.records.delete(VAULT + P);
		const entry = { key: ITEM + own, record: ben.records.get(ITEM + own)! };
		const target = { key: ITEM + N, record };
		expect(
			await client.writeMove(ben, [{ entry, target, opened: undefined }])
		).toEqual({ key: ITEM + own, reason: 'key' });
		expect(ben.marks.size).toBe(0);
	});

	it('takes along what the copies name, or stores nothing', async () => {
		const { key } = ann.vault(V)!;
		const own = id('own');
		ann.write(own, 'own', P);
		await ann.sync();
		const T = id('tag');
		const moves = [
			{
				entry: {
					key: ITEM + own,
					record: ann.records.get(ITEM + own)!,
				},
				target: {
					key: ITEM + N,
					record: ann.seal(N, V, { title: 'own' } as BookmarkContent),
				},
				opened: key,
			},
		];
		const tag = ann.seal(T, V, { title: 'tag' } as BookmarkContent);
		const wrong = { ...tag, kv: 7 };
		for (const [name, record, reason] of [
			[T, wrong, 'key'],
			[X, tag, 'exists'],
		] as const)
			expect(
				await client.writeMove(
					ann,
					moves,
					new Map([[ITEM + name, record]])
				)
			).toEqual({ key: ITEM + name, reason });
		expect(ann.marks.size).toBe(0);
		await client.writeMove(ann, moves, new Map([[ITEM + T, tag]]));
		await ann.sync();
		expect([titleThere(T), titleThere(N)]).toEqual(['tag', 'own']);
	});

	it('does not move a copy on that is on its way', async () => {
		const W = id('other');
		org.add(W, { 'member:ann': 'manage' }, newEpoch());
		await ann.sync();
		await move(ann, X, W);
		expect(await move(ann, N, P, id('third'))).toEqual({
			...{ key: ITEM + N, reason: 'moving' },
		});
		await ann.sync();
		expect(await move(ann, N, P, id('third'))).toBeUndefined();
		await ann.sync();
		expect(ann.list(ITEM).sort()).toEqual([Y, id('third')].sort());
	});

	it.each(['the same', 'changed'])(
		'ends both moves of a copy from a deleted vault, the entry %s',
		async (what) => {
			const W = id('other');
			org.add(W, { 'member:ann': 'manage' }, newEpoch());
			await ann.sync();
			await move(ann, X, W);
			Object.assign(org.vaults.get(W)!, { name: null, seq: 9 });
			expect((await ann.sync()).lostVaults).toEqual([W]);
			if (what === 'changed') ann.write(X, 'later');
			expect(await move(ann, N, P, id('third'))).toBeUndefined();
			const { unmoved } = await ann.sync();
			await ann.sync();
			const isSame = what === 'the same';
			expect(unmoved).toEqual(
				isSame ? [] : [{ key: ITEM + X, reason: 'changed' }]
			);
			expect(ann.list(ITEM).sort()).toEqual(
				[...(isSame ? [] : [X]), Y, id('third')].sort()
			);
			expect(ann.title(id('third'))).toBe('x');
			expect(ann.marks.size).toBe(0);
		}
	);

	it('names the reason if nothing was stored', async () => {
		const record = ann.records.get(ITEM + X)!;
		const target = {
			key: ITEM + N,
			record: ann.seal(N, P, contentOf(record.d!) as BookmarkContent),
		};
		const opened = ann.vault(P)!.key!;
		const entry = { key: ITEM + X, record };
		ann.write(X, 'later');
		expect(
			await client.writeMove(ann, [{ entry, target, opened }])
		).toMatchObject({ reason: 'changed' });
		ben.write(X, 'by ben');
		await ben.sync();
		await ann.sync();
		expect(mark(ann, X)!.theirs).toBeDefined();
		expect(await move(ann, X, P)).toMatchObject({ reason: 'conflict' });
	});

	it('tells once if the copy has arrived and the entry stays', async () => {
		await move(ann, X, P);
		ann.write(X, 'later');
		const unmoved = [{ key: ITEM + X, reason: 'changed' }];
		expect((await ann.sync()).unmoved).toEqual(unmoved);
		expect((await ann.sync()).unmoved).toEqual([]);
		// The copy is there already
		expect(await move(ann, X, P)).toMatchObject({ reason: 'exists' });
	});

	it('tells of it in the next sync if this one fails afterwards', async () => {
		await move(ann, X, P);
		ann.write(X, 'later');
		let isSent = false;
		ann.network = async ({ path, send }) => {
			if (isSent) throw new TypeError('offline');
			// The copy arrives, the change of X needs another round
			if (path === 'changes') {
				org.renew(V);
				isSent = true;
			}
			return send();
		};
		await expect(ann.sync()).rejects.toThrow();
		ann.network = ({ send }) => send();
		const { unmoved } = await ann.sync();
		expect(unmoved).toEqual([{ key: ITEM + X, reason: 'changed' }]);
		expect((await ann.sync()).unmoved).toEqual([]);
	});

	it('tells of it if the access goes in between', async () => {
		await move(ann, X, P);
		ann.network = async ({ path, send }) => {
			if (path === 'changes') throw new TypeError('offline');
			return send();
		};
		right('ann');
		await expect(ann.sync()).rejects.toThrow();
		ann.network = ({ send }) => send();
		const { unmoved } = await ann.sync();
		expect(unmoved).toEqual([{ key: ITEM + X, reason: 'lost' }]);
		await ann.sync();
		expect(ann.kept.size).toBe(0);
	});

	it.each(['changed', 'A-NATR'])(
		'tells of it if the server keeps the entry: %s',
		async (reason) => {
			await move(ann, X, P);
			ann.network = async ({ path, body, send }) => {
				const isRemoval =
					path === 'changes' &&
					(body as ChangesRequest).changes.some(
						({ kind }) => kind === 'deleteItem'
					);
				if (isRemoval && reason === 'changed') {
					ben.write(X, 'by ben');
					await ben.sync();
				}
				if (isRemoval && reason === 'A-NATR')
					org.change(() => {
						org.members.get('ann')!.role = 'member';
						org.vaults.get(V)!.grants.set('member:ann', 'write');
					});
				return send();
			};
			const { unmoved } = await ann.sync();
			expect(unmoved).toEqual([{ key: ITEM + X, reason }]);
			expect(ann.records.get(ITEM + X)).toBeTruthy();
			expect((await ann.sync()).unmoved).toEqual([]);
		}
	);

	it('rescues what was not sent from a deleted vault', async () => {
		ben.write(X, 'mine');
		ann.remove(X);
		ann.remove(Y);
		ann.save(VAULT + V, null);
		await ann.sync();
		await ann.sync();
		expect(org.vaults.get(V)!.name).toBeNull();
		expect(await ben.sync()).toMatchObject({ lostVaults: [V], lost: [] });
		expect(await move(ben, X, P)).toBeUndefined();
		await ben.sync();
		await ben.sync();
		expect(ben.list(ITEM)).toEqual([N]);
		expect(ben.vault(V)).toBeUndefined();
		expect(ben.marks.size).toBe(0);
	});

	it('still opens in a deleted vault once a key on its way is renewed', async () => {
		ben.write(X, 'mine');
		ann.remove(X);
		ann.remove(Y);
		ann.save(VAULT + V, null);
		await ann.sync();
		await ann.sync();
		expect((await ben.sync()).lostVaults).toEqual([V]);
		const opens = () => ben.canOpen(X, ben.records.get(ITEM + X)!);
		expect(opens()).toBe(true);
		// Nobody seals the key of a deleted vault anew
		org.renewKey('ben');
		await ben.sync();
		expect(ben.title(X)).toBe('mine');
		expect(opens()).toBe(true);
		org.members.delete('ben');
		await ben.sync();
		expect(opens()).toBe(true);
		ben.remove(X);
		await ben.sync();
		expect(ben.kept.size).toBe(0);
	});

	describe('a deleted vault takes nothing sealed for its last key', () => {
		const deleteVault = async () => {
			ann.remove(X);
			ann.remove(Y);
			ann.save(VAULT + V, null);
			await ann.sync();
			await ann.sync();
			expect(org.vaults.get(V)!.name).toBeNull();
		};

		it('not by a move', async () => {
			const own = id('own');
			ben.write(own, 'own', P);
			await ben.sync();
			ben.write(X, 'mine');
			await deleteVault();
			await ben.sync();
			await move(ben, X, P);
			await ben.sync();
			expect(ben.vault(V)).toBeDefined();
			// As a sync leaves it which had something to tell
			ben.kept.delete(V);
			expect(await move(ben, own, V, id('back'))).toMatchObject({
				reason: 'key',
			});
			expect(ben.list(ITEM).sort()).toEqual([N, own].sort());
		});

		it('not by sealing anew what waits with an older one', async () => {
			ben.write(X, 'mine');
			org.renew(V);
			ben.network = async ({ path, send }) => {
				if (path === 'changes') throw new TypeError('offline');
				return send();
			};
			await ben.sync();
			ben.network = ({ send }) => send();
			expect(ben.records.get(ITEM + X)!.kv).toBe(1);
			await ann.sync();
			await deleteVault();
			const { lostVaults, toSeal } = await ben.sync();
			expect([lostVaults, toSeal]).toEqual([[V], []]);
			expect(await sealAnew(ben, X)).toBe(false);
			expect(ben.canOpen(X, ben.records.get(ITEM + X)!)).toBe(true);
			// The last wrap hangs on a key which is another one by now
			const last = ben.vault(V)!.key!;
			org.renewKey('ben');
			await ben.sync();
			ben.rename(V, 'renamed');
			await ben.sync();
			expect(ben.kept.get(V)!.grants.map(({ kv }) => kv)).toEqual([1]);
			const key = { key: keyIn(last), version: 2 };
			const content = { title: 'late' } as BookmarkContent;
			const record = sealShared(X, V, key, content);
			const now = await ben.read();
			expect(client.isStorable(now, record, last)).toBe(false);
		});
	});

	it('stays if the copy is deleted before it was sent', async () => {
		await move(ann, X, P);
		ann.remove(N);
		await ann.sync();
		expect(titleThere(X)).toBe('x');
		expect(ann.sent).toEqual([]);
	});
});

describe('another active user key', () => {
	const publicKey = 'C'.repeat(42) + 'A';
	const offer = (keyId: number) => {
		const record = { ...accountRecord, keyId, publicKey };
		const keys = { ...ben.server.data.keys!, record, revision: 2 };
		ben.server.data.keys = keys;
		return keys;
	};

	it('is not taken by a sync, and nothing goes to it', async () => {
		ben.write(id('own'), 'own', P);
		const before = structuredClone(await ben.read());
		const keys = offer(2);
		const result = await ben.sync();
		expect(result).toMatchObject({ keys: 'recovered', offered: keys });
		expect(ben.sent).toEqual([]);
		expect(await ben.read()).toEqual(before);
	});

	it('is that of another account if it is no later one', async () => {
		offer(1);
		const result = await ben.sync();
		expect(result.keys).toBe('other');
		expect(result.offered).toBeUndefined();
	});
});

it('passes on what waits for the person', async () => {
	const recovery = {
		next: { keyId: 2, publicKey: 'C'.repeat(42) + 'A', since: 5 },
		requests: [{ id: 'r1', org: 'org-1', since: 6 }],
	};
	ben.network = async ({ path, send }) => {
		const response = await send();
		return path === 'sync'
			? Response.json({ ...(await response.json()), recovery })
			: response;
	};
	expect((await ben.sync()).recovery).toEqual(recovery);
	ben.network = ({ send }) => send();
	expect((await ben.sync()).recovery).toBeUndefined();
});

describe('after a recovery', () => {
	const sealed = { keyId: 1, record: accountRecord };
	beforeEach(async () => {
		const record = { ...accountRecord, keyId: 2 };
		ben.server.data.keys = {
			...ben.server.data.keys!,
			...{ record, revision: 2, sealed: [sealed] },
		};
		// As the host has taken it over
		ben.records.set(ACCOUNT + ACCOUNT_ID, record as object);
		await ben.sync();
		ben.requests = [];
	});

	it('names the user key of a private vault', async () => {
		ben.save(VAULT + id('new'), vaultRecord('new'));
		await ben.sync();
		expect(ben.sent).toMatchObject([{ kind: 'vault', keyId: 2 }]);
		expect(ben.sealed).toEqual([sealed]);
	});

	// Without `userKeyId`, a membership key is sealed to the active user key
	it('keeps an old record as long as a waiting change needs it', async () => {
		ann.write(Y, 'later');
		await ann.sync();
		org.renew(V);
		await ann.sync();
		ann.write(X, 'waits');
		org.renew(V);
		await ann.sync();
		const record = { ...accountRecord, keyId: 2 };
		const keys = ann.server.data.keys!;
		// The server has nothing that is sealed to the first key
		ann.server.data.keys = { ...keys, record, revision: 2 };
		ann.records.set(ACCOUNT + ACCOUNT_ID, record as object);
		ann.sealed = [sealed];
		await ann.sync();
		const [grant] = ann.kept.get(V)!.grants;
		expect(grant!.member!.userKeyId).toBe(1);
		expect(ann.sealed.map(({ keyId }) => keyId)).toEqual([1]);
		await ann.sync();
		expect(ann.sealed.map(({ keyId }) => keyId)).toEqual([1]);
		await sealAnew(ann, X);
		await ann.sync();
		await ann.sync();
		expect(ann.kept.size).toBe(0);
		expect(ann.sealed).toEqual([]);
	});

	// The private vault, and `withKey` the membership key
	const nameSealed = (
		person: Person,
		number: number | undefined,
		withKey = false
	) => {
		person.network = async ({ path, send }) => {
			const response = await send();
			if (path !== 'sync') return response;
			const body = (await response.json()) as {
				vaults: { id: string; sealed?: number }[];
				orgs: { key: { userKeyId?: number } }[];
			};
			if (number) {
				for (const vault of body.vaults)
					if (vault.id === P) vault.sealed = number;
				for (const { key } of withKey ? body.orgs : [])
					key.userKeyId = number;
			}
			return Response.json(body);
		};
		person.server.data.vaults.get(P)!.seq++;
	};
	const sealVault = (person: Person, withKey?: boolean) =>
		nameSealed(person, 1, withKey);

	it.each([
		['of this device', { ...sealed, own: true as const }],
		['which it has seen first', sealed],
	])('keeps the old record %s, whatever the server names', async (_, own) => {
		ben.sealed = [own];
		sealVault(ben);
		await ben.sync();
		for (const [revision, letter] of ['X', 'Y'].entries()) {
			const publicKey = letter.repeat(42) + 'A';
			const other = { keyId: 1, record: { ...accountRecord, publicKey } };
			ben.server.data.keys = {
				...ben.server.data.keys!,
				...{ revision: revision + 3, sealed: [other] },
			};
			await ben.sync();
			// Only the last one of the server: they must not pile up
			expect(ben.sealed).toEqual([own, other]);
		}
		const keys = { ...ben.server.data.keys!, revision: 9 };
		delete keys.sealed;
		ben.server.data.keys = keys;
		await ben.sync();
		expect(ben.sealed).toEqual([own]);
	});

	it('keeps what is sealed to the old key marked as long as it is the same wrap', async () => {
		sealVault(ben);
		await ben.sync();
		const [org] = ben.orgs;
		const { key } = org!;
		const own = { ...sealed, own: true as const };
		ben.sealed = [own];
		ben.orgs = [{ ...org!, key: { ...key!, userKeyId: 1 } }];
		ben.network = ({ send }) => send();
		ben.server.data.vaults.get(P)!.seq++;
		const keys = { ...ben.server.data.keys!, revision: 9 };
		delete keys.sealed;
		ben.server.data.keys = keys;
		await ben.sync();
		expect(ben.vault(P)!.sealed).toBe(1);
		expect(ben.orgs[0]!.key!.userKeyId).toBe(1);
		// Only a page with the key in use can tell whether that opens
		const vault = ben.server.data.vaults.get(P)!;
		const { key: wrap } = vaultRecord('new');
		const [seq, revision] = [vault.seq + 1, vault.revision + 1];
		Object.assign(vault, { key: wrap, seq, revision });
		await ben.sync();
		// The wrap here stays until such a page has opened the other one
		expect(ben.vault(P)!.sealed).toBe(1);
		expect(ben.sealed).toEqual([own]);
	});

	it.each([
		['drops it', undefined],
		['names another number', 5],
	])(
		'keeps a mark which it knows for the wrap if the server %s',
		async (_, number) => {
			sealVault(ben, true);
			await ben.sync();
			const own = { ...sealed, own: true as const };
			ben.sealed = [own];
			expect(ben.orgs[0]!.key!.userKeyId).toBe(1);
			nameSealed(ben, number, true);
			const keys = { ...ben.server.data.keys!, revision: 9 };
			delete keys.sealed;
			ben.server.data.keys = keys;
			await ben.sync();
			expect(ben.vault(P)!.sealed).toBe(1);
			expect(ben.orgs[0]!.key!.userKeyId).toBe(1);
			expect(ben.sealed).toEqual([own]);
		}
	);

	it('marks a wrap which has none as soon as the server does', async () => {
		expect(ben.vault(P)!.sealed).toBeUndefined();
		expect(ben.orgs[0]!.key!.userKeyId).toBeUndefined();
		sealVault(ben, true);
		await ben.sync();
		expect(ben.vault(P)!.sealed).toBe(1);
		expect(ben.orgs[0]!.key!.userKeyId).toBe(1);
	});

	it('keeps the old record which only the version of the server needs', async () => {
		sealVault(ben);
		const second = { keyId: 2, record: { ...accountRecord, keyId: 2 } };
		const record = { ...accountRecord, keyId: 3 };
		ben.records.set(ACCOUNT + ACCOUNT_ID, record as object);
		ben.server.data.keys = {
			...ben.server.data.keys!,
			...{ record, revision: 3, sealed: [sealed, second] },
		};
		await ben.sync();
		// Recovered and opened on another device in between
		const vault = ben.server.data.vaults.get(P)!;
		Object.assign(vault, { key: vaultRecord('new').key });
		vault.revision++;
		nameSealed(ben, 2);
		await ben.sync();
		expect(ben.vault(P)!.sealed).toBe(1);
		const keys = { ...ben.server.data.keys, revision: 4 };
		delete keys.sealed;
		ben.server.data.keys = keys;
		await ben.sync();
		expect(ben.sealed.map(({ keyId }) => keyId)).toContain(2);
	});

	it('takes no other number for the key in use', async () => {
		const keys = ben.server.data.keys!;
		const record = { ...keys.record, keyId: 9 };
		ben.server.data.keys = { ...keys, record, revision: 9 };
		expect((await ben.sync()).keys).toBe('other');
	});

	it('leaves a sealed vault alone, and drops the old record with it', async () => {
		sealVault(ben);
		await ben.sync();
		expect(ben.vault(P)!.sealed).toBe(1);
		ben.write(id('own'), 'own', P);
		const { refused } = await ben.sync();
		expect([...refused]).toEqual([[ITEM + id('own'), 'S-SL']]);
		expect(ben.sent).toEqual([]);
		ben.remove(id('own'));
		ben.save(VAULT + P, null);
		await ben.sync();
		expect(ben.server.data.vaults.get(P)!.name).toBeNull();
		await ben.sync();
		expect(ben.sealed).toEqual([]);
	});
});
