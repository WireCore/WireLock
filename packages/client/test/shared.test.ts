import type { BookmarkContent } from '@wirelock/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { ITEM, VAULT } from '../src/draft.ts';
import * as client from '../src/index.ts';
import type { StoredRecord, SyncRequest } from '../src/types.ts';
import {
	accountRecord,
	contentOf,
	id,
	keyIn,
	nameIn,
	rewrap,
	sealName,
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
	return client.writeSealed(who, key, seen, rewrap(item, { v, d, t }, to));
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

	it('does not turn into a private one, nor the other way round', async () => {
		ben.network = async ({ path, send }) => {
			const response = await send();
			if (path !== 'sync') return response;
			const body = (await response.json()) as {
				vaults: { shared?: unknown; items: unknown[] }[];
			};
			for (const vault of body.vaults) {
				delete vault.shared;
				vault.items = [];
			}
			return Response.json(body);
		};
		right('ben', 'read');
		const before = await ben.read();
		await expect(ben.sync()).rejects.toMatchObject({ code: 'invalid' });
		expect(await ben.read()).toEqual(before);
	});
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
		await client.writeMerge(ann, VAULT + V, seen, { ...rest, name });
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
		const { vaults, items } = structuredClone(org);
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

	it('refuses what is sealed with a key the device has no more', async () => {
		const old = ben.records.get(ITEM + X)!;
		org.renew(V);
		await ben.sync();
		const now = await ben.read();
		expect(client.isStorable(now, old)).toBe(false);
		expect(client.isStorable(now, ben.records.get(ITEM + X)!)).toBe(true);
		expect(client.isStorable(now, { v: P, k: 'k', d: 'd' })).toBe(true);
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
			},
		]);
	};

	it('creates the copy first, and deletes once that is confirmed', async () => {
		expect(await move(ann, X, P)).toBe(true);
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
			expect(await move(ann, X, P, id('second'))).toBe(false);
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
		expect(await move(ben, X, P)).toBe(false);
	});

	it('rescues what was not sent from a deleted vault', async () => {
		ben.write(X, 'mine');
		ann.remove(X);
		ann.remove(Y);
		ann.save(VAULT + V, null);
		await ann.sync();
		await ann.sync();
		expect(org.vaults.get(V)!.name).toBeNull();
		expect(await ben.sync()).toMatchObject({ lostVaults: [V], lost: [] });
		expect(await move(ben, X, P)).toBe(true);
		await ben.sync();
		await ben.sync();
		expect(ben.list(ITEM)).toEqual([N]);
		expect(ben.vault(V)).toBeUndefined();
		expect(ben.marks.size).toBe(0);
	});

	it('stays if the copy is deleted before it was sent', async () => {
		await move(ann, X, P);
		ann.remove(N);
		await ann.sync();
		expect(titleThere(X)).toBe('x');
		expect(ann.sent).toEqual([]);
	});
});

describe('after a recovery', () => {
	const sealed = { keyId: 1, record: accountRecord };
	beforeEach(async () => {
		const record = { ...accountRecord, keyId: 2 };
		ben.server.data.keys = {
			...ben.server.data.keys!,
			...{ record, revision: 2, sealed: [sealed] },
		};
		await ben.sync();
		ben.requests = [];
	});

	it('names the user key of a private vault', async () => {
		ben.save(VAULT + id('new'), vaultRecord('new'));
		await ben.sync();
		expect(ben.sent).toMatchObject([{ kind: 'vault', keyId: 2 }]);
		expect(ben.sealed).toEqual([sealed]);
	});

	it('leaves a sealed vault alone, and drops the old record with it', async () => {
		ben.network = async ({ path, send }) => {
			const response = await send();
			if (path !== 'sync') return response;
			const body = (await response.json()) as {
				vaults: { id: string; sealed?: number }[];
			};
			for (const vault of body.vaults)
				if (vault.id === P) vault.sealed = 1;
			return Response.json(body);
		};
		ben.server.data.vaults.get(P)!.seq++;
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
