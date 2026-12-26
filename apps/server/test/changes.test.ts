import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import prisma from '../src/database.js';
import { resetDb } from './helpers/db.js';
import {
	Device,
	dto,
	epochsOf,
	id,
	item,
	KEY,
	newUser,
	post,
	remove,
	removeVault,
	sealed,
	send,
	seqOf,
	setClock,
	vault,
	whileLocked,
	type User,
} from './helpers/sync.js';

let me: User;
beforeEach(async () => {
	await resetDb();
	setClock(1);
	me = await newUser('a@example.com', 'a', 'b');
});
afterEach(() => vi.useRealTimers());

const ok = (name: string, revision: number) => ({
	id: id(name),
	ok: true,
	revision,
});
const no = (name: string, code: string) => ({ id: id(name), ok: false, code });
const stored = (name: string) =>
	prisma.item.findUnique({ where: { id: id(name) } });

describe('the request', () => {
	it('needs a session and keys', async () => {
		const body = { epochs: {}, changes: [item('x', 'a')] };
		const out = await post('changes', body, {});
		expect([out.statusCode, out.json()]).toEqual([401, { code: 'A-UA' }]);
		await prisma.userKeys.deleteMany();
		const res = await post('changes', body, me.headers);
		expect([res.statusCode, res.json()]).toEqual([404, { code: 'K-NF' }]);
	});

	it.each([
		['no change', { epochs: {}, changes: [] }],
		[
			'201 changes',
			{ epochs: {}, changes: Array(201).fill(item('x', 'a')) },
		],
		['no epochs', { changes: [item('x', 'a')] }],
		['a change without an id', { epochs: {}, changes: [{ kind: 'item' }] }],
		['another field', { epochs: {}, changes: [item('x', 'a')], more: 1 }],
	])('refuses %s', async (_, body) => {
		const res = await post('changes', body, me.headers);
		expect([res.statusCode, res.json()]).toEqual([400, { code: 'V-IP' }]);
	});

	it('writes nothing if the keys have changed since', async () => {
		const { revision } = await prisma.userKeys.findFirstOrThrow();
		const send = (keys: number) =>
			post(
				'changes',
				{ epochs: me.epochs, changes: [item('x', 'a')], keys },
				me.headers
			);
		const refused = await send(revision - 1);
		expect([refused.statusCode, refused.json()]).toEqual([
			409,
			{ code: 'S-CF' },
		]);
		expect(await stored('x')).toBeNull();
		expect((await send(revision)).json()).toMatchObject({
			results: [{ ok: true }],
		});
	});

	it('takes 4 MB, other routes 1 MB', async () => {
		const body = (mb: number) => ({ x: 'x'.repeat(mb * 1024 * 1024 - 8) });
		const status = async (path: string, mb: number) =>
			(await post(path, body(mb), me.headers)).statusCode;
		expect(await status('changes', 4)).toBe(400);
		expect(await status('changes', 4.01)).toBe(413);
		expect(await status('sync', 1.01)).toBe(413);
	});
});

describe('entries', () => {
	it('creates, changes and refuses what is out of date', async () => {
		expect(await send(me, item('x', 'a'))).toEqual([ok('x', 1)]);
		expect(await seqOf('a')).toBe(2);
		const second = item('x', 'a', 1, 'second', 5);
		expect(await send(me, second)).toEqual([ok('x', 2)]);
		expect(await seqOf('a')).toBe(3);
		for (const revision of [0, 1, 3]) {
			expect(await send(me, item('x', 'a', revision, 'other'))).toEqual([
				{ ...no('x', 'S-CF'), current: dto(second, 2) },
			]);
		}
		expect(await seqOf('a')).toBe(3);
		expect(await stored('x')).toMatchObject({ d: second.d, seq: 3 });
	});

	it('answers a repeated change with the stored revision', async () => {
		for (const change of [
			item('x', 'a'),
			item('x', 'a', 1, 'new'),
			item('x', 'a', 2, 'new', 1_766_600_000_000.5),
			item('x', 'b', 3, 'moved'),
		]) {
			const result = [ok('x', change.revision + 1)];
			expect(await send(me, change)).toEqual(result);
			const before = [
				await seqOf('a'),
				await seqOf('b'),
				await stored('x'),
			];
			expect(await send(me, change)).toEqual(result);
			expect([
				await seqOf('a'),
				await seqOf('b'),
				await stored('x'),
			]).toEqual(before);
		}
	});

	it('takes no change for a repeated one that differs in anything', async () => {
		const first = item('x', 'a');
		await send(me, first);
		for (const other of [
			{ v: id('b') },
			{ k: sealed('k') },
			{ d: sealed('d') },
			{ t: 1 },
		]) {
			expect(await send(me, { ...first, ...other })).toEqual([
				{ ...no('x', 'S-CF'), current: dto(first, 1) },
			]);
		}
	});

	it('does not find what the server does not know', async () => {
		expect(
			await send(
				me,
				item('x', 'a', 3),
				item('y', 'none'),
				remove('x', 1),
				removeVault('none', 1, 1),
				vault('none', 1)
			)
		).toEqual([
			no('x', 'NF'),
			no('y', 'NF'),
			no('x', 'NF'),
			no('none', 'NF'),
			no('none', 'NF'),
		]);
	});

	it("does not reveal or touch another user's vaults and entries", async () => {
		const other = await newUser('b@example.com', 'theirs');
		await send(other, item('secret', 'theirs'));
		const before = await prisma.vault.findMany();
		me.epochs = { ...me.epochs, ...other.epochs };
		expect(
			await send(
				me,
				item('x', 'theirs'),
				item('secret', 'theirs', 1),
				item('secret', 'a', 1),
				remove('secret', 1),
				removeVault('theirs', 1, 2),
				vault('theirs', 1),
				// Taken
				item('secret', 'a'),
				vault('theirs')
			)
		).toEqual([
			no('x', 'NF'),
			no('secret', 'NF'),
			no('secret', 'NF'),
			no('secret', 'NF'),
			no('theirs', 'NF'),
			no('theirs', 'NF'),
			no('secret', 'EX'),
			no('theirs', 'EX'),
		]);
		expect(await prisma.vault.findMany()).toEqual(before);
	});

	it('keeps ids apart that differ only in upper and lower case', async () => {
		expect(await send(me, item('x', 'a'), item('X', 'a'))).toEqual([
			ok('x', 1),
			ok('X', 1),
		]);
		expect(await send(me, vault('A'), item('y', 'A'))).toEqual([
			{ ...ok('A', 1), epoch: expect.any(String) as string },
			ok('y', 1),
		]);
		expect((await stored('X'))?.d).toBe(sealed('X'));
	});

	it('raises the seq of both vaults when an entry moves', async () => {
		await send(me, item('x', 'a'));
		expect([await seqOf('a'), await seqOf('b')]).toEqual([2, 1]);
		expect(await send(me, item('x', 'b', 1))).toEqual([ok('x', 2)]);
		expect([await seqOf('a'), await seqOf('b')]).toEqual([3, 2]);
		expect(await stored('x')).toMatchObject({ vaultId: id('b'), seq: 2 });
	});

	it('applies the rest beside one bad change of 200', async () => {
		const changes: object[] = Array.from({ length: 200 }, (_, i) =>
			item(`x${i}`, 'a')
		);
		changes[7] = { ...item('x7', 'a'), d: 'plain text' };
		const results = await send(me, ...changes);
		expect(results[7]).toEqual(no('x7', 'V-IP'));
		expect(results.filter((r) => r.ok)).toHaveLength(199);
		expect(await prisma.item.count()).toBe(199);
		expect(await seqOf('a')).toBe(200);
		const seqs = await prisma.item.findMany({ select: { seq: true } });
		expect(new Set(seqs.map(({ seq }) => seq)).size).toBe(199);
	});

	it.each([
		['an unknown kind', { kind: 'other' }],
		['a short id', { id: 'x' }],
		['an id of other characters', { id: 'é😀'.repeat(8) }],
		['another field', { title: 'x' }],
		['a negative revision', { revision: -1 }],
		['no t', { t: undefined }],
		['a plain key', { k: 'key' }],
		['more than 1 MB', { d: sealed('x'.repeat(800_000)) }],
	])('refuses %s', async (_, wrong) => {
		const bad = { ...item('x', 'a'), ...wrong };
		expect(await send(me, bad, item('y', 'a'))).toEqual([
			{ id: bad.id, ok: false, code: 'V-IP' },
			ok('y', 1),
		]);
	});

	it('takes the same id several times in one request', async () => {
		const last = item('x', 'b', 2, 'third');
		expect(
			await send(
				me,
				item('x', 'a'),
				item('x', 'a'),
				item('x', 'a', 1, 'second'),
				last,
				item('x', 'a', 1, 'late'),
				remove('x', 3),
				item('x', 'a', 4, 'back')
			)
		).toEqual([
			ok('x', 1),
			ok('x', 1),
			ok('x', 2),
			ok('x', 3),
			{ ...no('x', 'S-CF'), current: dto(last, 3) },
			ok('x', 4),
			ok('x', 5),
		]);
		expect(await stored('x')).toMatchObject({
			vaultId: id('a'),
			d: sealed('back'),
			purgedAt: null,
		});
	});

	it('goes on when someone else takes an id at the same moment', async () => {
		await newUser('b@example.com', 'theirs');
		// The insert of the other one is not committed when ours comes
		let mine: ReturnType<typeof send>;
		await prisma.$transaction(async (tx) => {
			await tx.item.create({
				data: { id: id('z'), vaultId: id('theirs'), seq: 9 },
			});
			mine = send(me, item('v', 'a'), item('z', 'a'), item('u', 'a'));
			await new Promise((resolve) => setTimeout(resolve, 300));
		});
		expect(await mine!).toEqual([ok('v', 1), no('z', 'EX'), ok('u', 1)]);
		expect(await stored('u')).toMatchObject({ seq: 3 });
	});
});

describe('vaults', () => {
	it('creates one with entries, also when the answer was lost', async () => {
		const request = [vault('new'), item('x', 'new'), item('y', 'new')];
		const first = await send(me, ...request);
		const { epoch } = await prisma.vault.findUniqueOrThrow({
			where: { id: id('new') },
		});
		expect(first).toEqual([
			{ ...ok('new', 1), epoch },
			ok('x', 1),
			ok('y', 1),
		]);
		expect(await seqOf('new')).toBe(3);
		// The client cannot name the epoch: it never heard of it
		expect(await send(me, ...request)).toEqual(first);
		expect(await seqOf('new')).toBe(3);
	});

	it('moves an entry into a vault of the same request, also twice', async () => {
		await send(me, item('x', 'a'));
		const request = [vault('new'), item('x', 'new', 1)];
		const first = await send(me, ...request);
		expect(first[1]).toEqual(ok('x', 2));
		expect(await send(me, ...request)).toEqual(first);
	});

	it('does not put entries into a vault that was refused', async () => {
		const bad = { ...vault('new'), name: 'plain text' };
		expect(await send(me, bad, item('x', 'new'), item('y', 'a'))).toEqual([
			no('new', 'V-IP'),
			no('x', 'NF'),
			ok('y', 1),
		]);
	});

	it('renames, and answers the same again', async () => {
		const renamed = vault('a', 1, sealed('other'));
		const result = [{ ...ok('a', 2), epoch: me.epochs[id('a')] }];
		expect(await send(me, renamed)).toEqual(result);
		expect(await seqOf('a')).toBe(2);
		expect(await send(me, renamed)).toEqual(result);
		expect(await seqOf('a')).toBe(2);
		expect(await send(me, vault('a', 1, sealed('late')))).toEqual([
			no('a', 'S-CF'),
		]);
		expect(await send(me, vault('a', 0, sealed('late')))).toEqual([
			no('a', 'S-CF'),
		]);
	});

	it('removes a vault with its entries and keeps a tombstone', async () => {
		await send(me, item('x', 'a'), item('y', 'b'));
		const gone = removeVault('a', 1, 2);
		expect(
			await send(
				me,
				removeVault('a', 2, 2),
				// Something has come that the user did not see
				removeVault('a', 1, 1),
				removeVault('a', 1, 3)
			)
		).toEqual([no('a', 'S-CF'), no('a', 'S-CF'), no('a', 'S-CF')]);
		expect(await send(me, gone)).toEqual([ok('a', 2)]);
		expect(await prisma.item.findMany({ select: { id: true } })).toEqual([
			{ id: id('y') },
		]);
		const tombstone = await prisma.vault.findUniqueOrThrow({
			where: { id: id('a') },
		});
		expect(tombstone).toMatchObject({ key: null, name: null, revision: 2 });
		expect(await send(me, gone)).toEqual([ok('a', 2)]);
		expect(await seqOf('a')).toBe(tombstone.seq);
		// Nothing goes into it any more, and it does not come back
		expect(
			await send(
				me,
				item('z', 'a'),
				item('y', 'a', 1),
				vault('a', 2),
				vault('a')
			)
		).toEqual([no('z', 'NF'), no('y', 'NF'), no('a', 'NF'), no('a', 'EX')]);
	});

	it('knows in the same request that a vault is gone', async () => {
		await send(me, item('x', 'a'));
		expect(
			await send(
				me,
				removeVault('a', 1, 2),
				item('x', 'b', 1),
				item('x', 'b')
			)
		).toEqual([ok('a', 2), no('x', 'NF'), ok('x', 3)]);
	});
});

describe('deleting a vault', () => {
	const change = (name: string, revision = 1) =>
		seqOf(name).then((seq) => removeVault(name, revision, seq));
	const devices = async () => {
		const device = new Device(me);
		await device.sync();
		return device;
	};

	it('needs the seq', async () => {
		const { seq: _, ...rest } = removeVault('a', 1, 1);
		expect(_).toBe(1);
		expect(await send(me, rest)).toEqual([no('a', 'V-IP')]);
	});

	it('refuses after a move into it that the device has not seen', async () => {
		const seen = await change('b');
		await send(me, item('x', 'a'), item('x', 'b', 1));
		expect(await send(me, seen)).toEqual([no('b', 'S-CF')]);
		expect(await stored('x')).toMatchObject({ vaultId: id('b') });
		// Nor after a change in the same request
		const again = await change('b');
		expect(await send(me, item('y', 'b'), again)).toEqual([
			ok('y', 1),
			no('b', 'S-CF'),
		]);
	});

	it.each([
		['does not know the new vault', false],
		['knows both vaults', true],
	])('takes a moved entry from a device that %s', async (_, knows) => {
		await send(me, item('x', 'a'), item('stays', 'a'));
		const other = await devices();
		if (!knows) delete other.vaults[id('b')];
		await send(me, item('x', 'b', 1), item('never', 'b'));
		expect(await send(me, await change('b'))).toEqual([ok('b', 2)]);
		const all = await prisma.item.findMany({ orderBy: { id: 'asc' } });
		expect(all).toMatchObject([
			{ id: id('stays'), revision: 1 },
			{
				id: id('x'),
				vaultId: id('a'),
				k: null,
				d: null,
				revision: 3,
				seq: await seqOf('a'),
			},
		]);
		await other.sync();
		expect(other.live()).toEqual([id('stays')]);
		expect(other.items.get(id('x'))?.revision).toBe(3);
	});

	it('hands the tombstones on when their vault goes, too', async () => {
		await send(
			me,
			vault('c'),
			item('x', 'c'),
			item('y', 'c'),
			item('gone', 'c')
		);
		const other = await devices();
		me.epochs = await epochsOf(me.userId);
		await send(
			me,
			item('x', 'b', 1),
			item('y', 'b', 1),
			item('gone', 'b', 1),
			remove('gone', 2)
		);
		const purgedAt = (await stored('gone'))?.purgedAt;
		await send(me, await change('b'));
		// With the first one left, by id
		expect(await stored('x')).toMatchObject({ vaultId: id('a') });
		expect(await send(me, await change('a'))).toEqual([ok('a', 2)]);
		const all = await prisma.item.findMany({ orderBy: { seq: 'asc' } });
		expect(
			all.map((i) => [i.id, i.vaultId, i.d, i.revision, i.seq])
		).toEqual(
			['gone', 'x', 'y'].map((name, i) => [
				id(name),
				id('c'),
				null,
				name === 'gone' ? 5 : 4,
				8 + i,
			])
		);
		expect(await seqOf('c')).toBe(10);
		expect((await stored('gone'))?.purgedAt).toEqual(purgedAt);
		const now = (await stored('x'))!.purgedAt!.getTime();
		await other.sync();
		expect(other.live()).toEqual([]);
		// Without any vault left, they go
		expect(await send(me, await change('c'))).toEqual([ok('c', 6)]);
		expect(await prisma.item.count()).toBe(0);
		// The time of the database
		vi.useRealTimers();
		expect(Math.abs(Date.now() - now)).toBeLessThan(10_000);
	});

	it('knows the tombstone in the rest of the request', async () => {
		await send(me, item('x', 'a'), item('x', 'b', 1));
		expect(
			await send(me, await change('b'), item('x', 'a', 3, 'back'))
		).toEqual([ok('b', 2), ok('x', 4)]);
		expect(await stored('x')).toMatchObject({
			d: sealed('back'),
			purgedAt: null,
		});
	});
});

describe('revisions', () => {
	const vaultOf = (name: string) =>
		prisma.vault.findUniqueOrThrow({ where: { id: id(name) } });

	it('start at the clock and follow it with every change', async () => {
		expect((await vaultOf('a')).revision).toBe(1);
		setClock(100);
		const [created, x] = await send(me, vault('c'), item('x', 'a'));
		expect([created, x]).toMatchObject([ok('c', 100), ok('x', 100)]);
		// Twice in one second
		expect(await send(me, item('x', 'a', 100, 'new'))).toEqual([
			ok('x', 101),
		]);
		setClock(200);
		expect(await send(me, item('x', 'b', 101, 'new'))).toEqual([
			ok('x', 200),
		]);
		expect(await send(me, vault('b', 1, sealed('b')))).toMatchObject([
			ok('b', 200),
		]);
		setClock(300);
		expect(await send(me, item('y', 'a'), remove('y', 300))).toEqual([
			ok('y', 300),
			ok('y', 301),
		]);
		setClock(400);
		// The entry was moved, so its tombstone goes to another vault
		const seq = await seqOf('b');
		expect(await send(me, removeVault('b', 200, seq))).toEqual([
			ok('b', 400),
		]);
		expect(await stored('x')).toMatchObject({ k: null, revision: 400 });
	});

	// A move got stuck in the network. Meanwhile the vault was deleted with the
	// entry, and the device has created it again.
	it.each([
		['later', 50],
		['in the same second', 1],
	])('refuse a late request for an earlier life, %s', async (_, second) => {
		await send(me, item('x', 'a'));
		const late = item('x', 'b', 1, 'old');
		// Not moved yet, so nothing is left of it
		expect(await send(me, removeVault('a', 1, 2))).toMatchObject([
			{ ok: true },
		]);
		expect(await stored('x')).toBe(null);
		setClock(second);
		const again = item('x', 'b', 0, 'newer');
		const [created] = await send(me, again);
		expect(created).toMatchObject({ ok: true });
		expect(await send(me, late)).toMatchObject([no('x', 'S-CF')]);
		expect((await stored('x'))!.d).toBe(again.d);
	});

	it('do not matter if the content is the stored one', async () => {
		await send(me, item('x', 'a'), item('x', 'a', 1, 'new', 5));
		const before = [
			await seqOf('a'),
			await stored('x'),
			await vaultOf('a'),
		];
		setClock(100);
		for (const revision of [0, 1, 2, 7]) {
			expect(
				await send(
					me,
					item('x', 'a', revision, 'new', 5),
					vault('a', revision)
				)
			).toEqual([
				ok('x', 2),
				{ ...ok('a', 1), epoch: me.epochs[id('a')] },
			]);
		}
		const after = [await seqOf('a'), await stored('x'), await vaultOf('a')];
		expect(after).toEqual(before);
		// The epoch counts all the same
		const old = { ...me, epochs: { [id('a')]: id('old') } };
		expect(await send(old, item('x', 'a', 2, 'new', 5))).toEqual([
			no('x', 'S-EP'),
		]);
		expect(await send(old, vault('a'))).toEqual([no('a', 'S-EP')]);
	});
});

describe('deleting an entry', () => {
	it('leaves only id, vault, revision and times', async () => {
		await send(me, item('x', 'a', 0, 'text', 5));
		const gone = remove('x', 1);
		expect(await send(me, gone)).toEqual([ok('x', 2)]);
		expect(await stored('x')).toEqual({
			id: id('x'),
			vaultId: id('a'),
			k: null,
			d: null,
			kv: 1,
			t: 5,
			deletedAt: expect.any(Date) as Date,
			purgedAt: expect.any(Date) as Date,
			moved: false,
			revision: 2,
			seq: 3,
			editedAt: expect.any(Date) as Date,
		});
		expect(await send(me, gone)).toEqual([ok('x', 2)]);
		expect(await seqOf('a')).toBe(3);
	});

	it('loses against a change', async () => {
		await send(me, item('x', 'a'), item('y', 'a'));
		const newer = item('x', 'a', 1, 'newer');
		await send(me, newer);
		expect(await send(me, remove('x', 1))).toEqual([
			{ ...no('x', 'S-CF'), current: dto(newer, 2) },
		]);
		// The other way round: the change comes after the deletion
		await send(me, remove('y', 1));
		expect(await send(me, item('y', 'a', 1, 'newer'))).toEqual([
			{
				...no('y', 'S-CF'),
				current: { ...dto(item('y', 'a'), 2), k: null, d: null },
			},
		]);
		expect(await send(me, item('y', 'a', 2, 'newer'))).toEqual([
			ok('y', 3),
		]);
		expect(await stored('y')).toMatchObject({
			d: sealed('newer'),
			purgedAt: null,
			deletedAt: null,
		});
	});
});

describe('epochs', () => {
	const stale = id('stale');

	it('writes nothing with an old or missing one', async () => {
		await send(me, item('x', 'a'), item('y', 'b'));
		const before = [
			await prisma.vault.findMany(),
			await prisma.item.findMany(),
		];
		const missing = { [id('b')]: me.epochs[id('b')]! };
		for (const epochs of [missing, { ...me.epochs, [id('a')]: stale }]) {
			expect(
				await send(
					{ ...me, epochs },
					item('new', 'a'),
					// The revision is the stored one, by chance
					item('x', 'a', 1, 'other'),
					// Even the same again
					item('x', 'a'),
					remove('x', 1),
					vault('a', 1, sealed('other')),
					removeVault('a', 1, 1),
					// Out of it and into it
					item('x', 'b', 1),
					item('y', 'a', 1)
				)
			).toEqual(
				['new', 'x', 'x', 'x', 'a', 'a', 'x', 'y'].map((name) =>
					no(name, 'S-EP')
				)
			);
		}
		expect([
			await prisma.vault.findMany(),
			await prisma.item.findMany(),
		]).toEqual(before);
	});

	it('refuses only what belongs to that vault', async () => {
		me.epochs[id('a')] = stale;
		expect(await send(me, item('x', 'a'), item('y', 'b'))).toEqual([
			no('x', 'S-EP'),
			ok('y', 1),
		]);
	});

	it('is checked under the lock of the vault', async () => {
		const result = await whileLocked(
			'Vault',
			me,
			() => send(me, item('x', 'a')),
			(tx) => tx.vault.updateMany({ data: { epoch: stale } })
		);
		expect(result).toEqual([no('x', 'S-EP')]);
	});
});

describe('at the same time', () => {
	it('counts on from what another server has just written', async () => {
		for (const lock of ['Vault', 'UserKeys'] as const) {
			const seq = await seqOf('a');
			const theirs = id(`theirs-${lock}`);
			await whileLocked(
				lock,
				me,
				() => send(me, item(`mine-${lock}`, 'a')),
				async (tx) => {
					await tx.item.create({
						data: { id: theirs, vaultId: id('a'), seq: seq + 1 },
					});
					await tx.vault.update({
						where: { id: id('a') },
						data: { seq: seq + 1 },
					});
				}
			);
			expect((await stored(`mine-${lock}`))?.seq).toBe(seq + 2);
			expect(await seqOf('a')).toBe(seq + 2);
		}
	});

	it('creates no vault beside a deletion of the keys', async () => {
		const res = await whileLocked(
			'UserKeys',
			me,
			() =>
				post(
					'changes',
					{ epochs: {}, changes: [vault('new'), item('x', 'new')] },
					me.headers
				),
			async (tx) => {
				await tx.vault.deleteMany();
				await tx.userKeys.deleteMany();
			}
		);
		expect([res.statusCode, res.json()]).toEqual([404, { code: 'K-NF' }]);
		expect(await prisma.vault.count()).toBe(0);
	});

	it('lets 20 writers wait longer than for a connection', async () => {
		const names = Array.from({ length: 20 }, (_, i) => `x${i}`);
		const all = await whileLocked(
			'UserKeys',
			me,
			() => Promise.all(names.map((name) => send(me, item(name, 'a')))),
			undefined,
			3_000
		);
		expect(all).toEqual(names.map((name) => [ok(name, 1)]));
		expect(await seqOf('a')).toBe(21);
	}, 15_000);

	it('lets 30 requests of one account wait, not more', async () => {
		const other = await newUser('b@example.com', 'c');
		const body = (i: number) => ({
			epochs: me.epochs,
			changes: [item(`x${i}`, 'a')],
		});
		const all = await whileLocked('UserKeys', me, async () => {
			const sent = Array.from({ length: 33 }, (_, i) =>
				post('changes', body(i), me.headers)
			);
			await send(other, item('y', 'c'));
			return Promise.all(sent);
		});
		// One holds a connection for the lock, 30 wait for their turn
		const refused = all.filter((res) => res.statusCode !== 200);
		expect(refused.map((r) => [r.statusCode, r.json()])).toEqual([
			[429, { code: 'RL' }],
			[429, { code: 'RL' }],
		]);
		expect(Number(refused[0]!.headers['retry-after'])).toBeGreaterThan(0);
		expect(await prisma.item.count()).toBe(32);
		expect(await send(me, item('later', 'a'))).toEqual([ok('later', 1)]);
	});

	it('answers one sync of an account at a time, after 30 waiting `RL`', async () => {
		const other = await newUser('b@example.com', 'c');
		const sync = (user: User) =>
			post('sync', { keys: 0, vaults: {} }, user.headers);
		const all = await whileLocked('UserKeys', me, async () => {
			// It has the turn until the lock is gone.
			const writing = send(me, item('x', 'a'));
			await new Promise((resolve) => setTimeout(resolve, 100));
			const waiting = Array.from({ length: 33 }, () => sync(me));
			expect((await sync(other)).statusCode).toBe(200);
			await writing;
			return Promise.all(waiting);
		});
		const refused = all.filter((res) => res.statusCode !== 200);
		expect(refused.map((r) => [r.statusCode, r.json()])).toEqual(
			Array.from({ length: 3 }, () => [429, { code: 'RL' }])
		);
		expect(Number(refused[0]!.headers['retry-after'])).toBeGreaterThan(0);
		expect((await sync(me)).statusCode).toBe(200);
	});

	it('renews an epoch while other syncs of the account wait', async () => {
		const known = { [id('a')]: { seq: 9, epoch: me.epochs[id('a')] } };
		const all = await Promise.all(
			Array.from({ length: 10 }, () =>
				post('sync', { keys: 0, vaults: known }, me.headers)
			)
		);
		expect(all.map((res) => res.statusCode)).toEqual(all.map(() => 200));
		expect((await epochsOf(me.userId))[id('a')]).not.toBe(
			me.epochs[id('a')]
		);
	});

	it('leaves connections for others while 20 accounts wait', async () => {
		const users: User[] = [];
		for (let i = 0; i < 20; i++) {
			users.push(await newUser(`u${i}@example.com`, `u${i}`));
		}
		let writing: Promise<unknown>[] = [];
		await prisma.$transaction(
			async (tx) => {
				await tx.$queryRaw`SELECT userId FROM UserKeys FOR UPDATE`;
				writing = users.map((user, i) =>
					send(user, item(`x${i}`, `u${i}`))
				);
				await new Promise((resolve) => setTimeout(resolve, 3_000));
				const start = performance.now();
				const res = await post(
					'sync',
					{ keys: 0, vaults: {} },
					me.headers
				);
				expect(res.statusCode).toBe(200);
				expect(performance.now() - start).toBeLessThan(1_000);
			},
			{ timeout: 30_000 }
		);
		expect(await Promise.all(writing)).toEqual(
			users.map((_, i) => [ok(`x${i}`, 1)])
		);
	}, 20_000);

	it('tries once more after a deadlock in the database', async () => {
		await prisma.item.createMany({
			data: Array.from({ length: 50 }, (_, i) => ({
				id: id(`y${i}`),
				vaultId: id('b'),
				seq: 1,
			})),
		});
		const result = await whileLocked(
			'Vault',
			me,
			() => send(me, item('x', 'a')),
			async (tx) => {
				// Heavier than the other one, which the database then ends
				await tx.item.updateMany({ data: { t: 1 } });
				await tx.$queryRaw`SELECT userId FROM UserKeys FOR UPDATE`;
			}
		);
		expect(result).toEqual([ok('x', 1)]);
	});
});

describe('limits', () => {
	it('leaves out what is stored once the answer has 4 MB', async () => {
		const names = Array.from({ length: 8 }, (_, i) => `x${i}`);
		const large = sealed('x'.repeat(780_000));
		for (const name of names) {
			await prisma.item.create({
				data: { id: id(name), vaultId: id('a'), d: large, seq: 1 },
			});
		}
		const results = await send(
			me,
			...names.slice(0, 7).map((name) => item(name, 'a', 5)),
			remove('x7', 5)
		);
		expect(results.map((r) => !r.ok && r.code)).toEqual(
			names.map(() => 'S-CF')
		);
		// The fifth passes the limit
		expect(results.map((r) => 'current' in r)).toEqual(
			names.map((_, i) => i < 5)
		);
	});

	it('holds 200 vaults', async () => {
		await prisma.vault.createMany({
			data: Array.from({ length: 197 }, (_, i) => ({
				id: id(`v${i}`),
				userId: me.userId,
				key: KEY,
				name: sealed(),
				epoch: id('e'),
			})),
		});
		const results = await send(
			me,
			vault('x'),
			vault('y'),
			removeVault('a', 1, 1),
			vault('y')
		);
		expect(results.map((r) => r.ok || r.code)).toEqual([
			true,
			'S-FL',
			true,
			true,
		]);
	});

	it('holds 50,000 entries, deleted ones not counted', async () => {
		for (let from = 0; from < 49_999; from += 10_000) {
			await prisma.item.createMany({
				data: Array.from(
					{ length: Math.min(10_000, 49_999 - from) },
					(_, i) => ({
						id: id(`x${from + i}`),
						vaultId: id('b'),
						seq: 1,
					})
				),
			});
		}
		await prisma.item.create({
			data: {
				id: id('gone'),
				vaultId: id('a'),
				seq: 1,
				purgedAt: new Date(),
			},
		});
		expect(
			await send(
				me,
				item('y', 'a'),
				item('z', 'a'),
				item('gone', 'a', 1),
				item('x1', 'a', 1),
				remove('x1', 2),
				item('gone', 'a', 1),
				item('z', 'a')
			)
		).toEqual([
			ok('y', 1),
			no('z', 'S-FL'),
			no('gone', 'S-FL'),
			ok('x1', 2),
			ok('x1', 3),
			ok('gone', 2),
			no('z', 'S-FL'),
		]);
	}, 30_000);
});
