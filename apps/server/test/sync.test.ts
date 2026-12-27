import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import prisma from '../src/database.js';
import type { SyncAnswer } from '../src/services/SyncService.js';
import { ageSessions } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { inject } from './helpers/http.js';
import {
	Device,
	dto,
	epochsOf,
	id,
	item,
	KEY,
	NAME,
	newUser,
	post,
	remove,
	removeVault,
	sealed,
	send,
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

const NOTHING = {
	vaults: [],
	deletedVaults: [],
	unknownVaults: [],
	orgs: [],
	more: false,
};

/// A synced device.
async function device(user = me) {
	const result = new Device(user);
	await result.sync();
	return result;
}

/// `count` entries in a vault, as if sent one by one.
async function fill(name: string, count: number, d = sealed()) {
	const { seq } = await prisma.vault.findUniqueOrThrow({
		where: { id: id(name) },
	});
	const rows = Array.from({ length: count }, (_, i) => ({
		id: id(`${name}${i}`),
		vaultId: id(name),
		k: sealed(),
		d,
		seq: seq + 1 + i,
	}));
	// The database takes 16 MB per statement
	const step = Math.ceil(8_000_000 / d.length);
	for (let i = 0; i < count; i += step) {
		await prisma.item.createMany({ data: rows.slice(i, i + step) });
	}
	await prisma.vault.update({
		where: { id: id(name) },
		data: { seq: seq + count },
	});
}

const ids = (answer: SyncAnswer) =>
	answer.vaults.flatMap((v) => v.items.map((i) => i.id));

describe('the request', () => {
	it('needs a session, but no fresh one', async () => {
		const body = { keys: 0, vaults: {} };
		const res = await post('sync', body, {});
		expect([res.statusCode, res.json()]).toEqual([401, { code: 'A-UA' }]);
		await ageSessions(60);
		expect((await post('sync', body, me.headers)).statusCode).toBe(200);
	});

	it.each([
		['no keys', { vaults: {} }],
		[
			'a short vault id',
			{ keys: 0, vaults: { a: { seq: 1, epoch: id('e') } } },
		],
		['no epoch', { keys: 0, vaults: { [id('a')]: { seq: 1 } } }],
		['a short account id', { keys: 0, vaults: {}, accountId: 'a' }],
	])('refuses %s', async (_, body) => {
		const res = await post('sync', body, me.headers);
		expect([res.statusCode, res.json()]).toEqual([400, { code: 'V-IP' }]);
	});
});

describe('an answer', () => {
	it('has everything for a new device, then only what is newer', async () => {
		await send(me, item('x', 'a'), item('y', 'a', 0, 'y', 7));
		const mine = new Device(me);
		const first = await mine.page();
		const keys = await inject({
			url: '/api/v1/keys/me',
			headers: me.headers,
		});
		const base = { key: KEY, name: NAME, revision: 1, full: true };
		const x = dto(item('x', 'a'), 1);
		const y = dto(item('y', 'a', 0, 'y', 7), 1);
		expect(first).toEqual({
			...NOTHING,
			keys: keys.json(),
			vaults: [
				{
					...base,
					id: id('a'),
					seq: 3,
					epoch: me.epochs[id('a')],
					items: [x, y],
				},
				{
					...base,
					id: id('b'),
					seq: 1,
					epoch: me.epochs[id('b')],
					items: [],
				},
			],
		});
		expect(await mine.page()).toEqual(NOTHING);

		await send(me, item('y', 'a', 1, 'new'), vault('b', 1, sealed('b')));
		const next = await mine.page();
		expect(next.vaults).toMatchObject([
			{ id: id('a'), seq: 4, full: false, items: [{ id: id('y') }] },
			{ id: id('b'), seq: 2, full: false, items: [], name: sealed('b') },
		]);
		expect(next).not.toHaveProperty('keys');
	});

	it('has an unknown vault as a whole', async () => {
		const mine = await device();
		await send(me, vault('new'), item('x', 'new'));
		expect((await mine.page()).vaults).toMatchObject([
			{ id: id('new'), full: true, items: [{ id: id('x') }] },
		]);
	});

	it('tells of a moved and of a deleted entry', async () => {
		await send(me, item('x', 'a'), item('y', 'a'));
		const mine = await device();
		await send(me, item('x', 'b', 1), remove('y', 1));
		const answer = await mine.page();
		expect(answer.vaults).toMatchObject([
			{ id: id('a'), seq: 5, items: [{ id: id('y'), k: null, d: null }] },
			{ id: id('b'), seq: 2, items: [{ id: id('x'), v: id('b') }] },
		]);
	});

	it('names deleted vaults and those it does not know', async () => {
		const mine = await device();
		const other = await newUser('b@example.com', 'theirs');
		mine.vaults[id('none')] = { seq: 1, epoch: id('e') };
		mine.vaults[id('theirs')] = {
			seq: 1,
			epoch: other.epochs[id('theirs')]!,
		};
		await send(me, removeVault('a', 1, 1));
		expect(await mine.page()).toEqual({
			...NOTHING,
			deletedVaults: [id('a')],
			unknownVaults: [id('none'), id('theirs')],
		});
		// Who never had it does not hear of it
		const answer = await new Device(me).page();
		expect(answer.deletedVaults).toEqual([]);
		expect(answer.vaults.map((v) => v.id)).toEqual([id('b')]);
	});

	it("has nothing of another user's", async () => {
		const other = await newUser('b@example.com', 'theirs');
		await send(other, item('secret', 'theirs'));
		expect(ids(await new Device(me).page())).toEqual([]);
	});
});

describe('the keys', () => {
	it('come when the revision or the account is another one', async () => {
		const mine = await device();
		const { keys } = mine;
		for (const known of [keys - 1, keys + 1]) {
			mine.keys = known;
			expect((await mine.page()).keys?.revision).toBe(keys);
		}
		const res = await post(
			'sync',
			{ accountId: id('other'), keys, vaults: {} },
			me.headers
		);
		expect(res.json<SyncAnswer>().keys?.accountId).toBe(me.accountId);
	});

	it('are null without any, and `reset` only for the deleted account', async () => {
		const mine = await device();
		await inject({
			method: 'DELETE',
			url: '/api/v1/keys/me',
			headers: me.headers,
		});
		expect(await mine.page()).toEqual({
			...NOTHING,
			reset: true,
			keys: null,
			unknownVaults: [id('a'), id('b')],
		});
		const others = [
			{ accountId: id('other'), keys: 1, vaults: {} },
			{ keys: 0, vaults: {} },
		];
		for (const body of others) {
			const res = await post('sync', body, me.headers);
			expect(res.json()).toEqual({ ...NOTHING, keys: null });
		}
		// Another user with the same account id
		const other = await newUser('b@example.com', 'c');
		const res = await post(
			'sync',
			{ accountId: me.accountId, keys: 1, vaults: {} },
			other.headers
		);
		expect(res.json()).not.toHaveProperty('reset');
	});

	it('are no reset when they are only missing', async () => {
		const mine = await device();
		await prisma.vault.deleteMany();
		await prisma.userKeys.deleteMany();
		expect(await mine.page()).toEqual({
			...NOTHING,
			keys: null,
			unknownVaults: [id('a'), id('b')],
		});
	});
});

describe('pages', () => {
	it('have at most 1,000 entries, over all vaults', async () => {
		await fill('a', 1_000);
		await fill('b', 1_500);
		const mine = new Device(me);
		const answers = await mine.sync();
		expect(answers.map((a) => ids(a).length)).toEqual([1_000, 1_000, 500]);
		expect(answers.map((a) => a.more)).toEqual([true, true, false]);
		expect(new Set(answers.flatMap(ids)).size).toBe(2_500);
		// Only the first part starts a vault anew
		expect(
			answers.map((a) => a.vaults.map((v) => [v.id, v.full, v.seq]))
		).toEqual([
			[[id('a'), true, 1_001]],
			[[id('b'), true, 1_001]],
			[[id('b'), false, 1_501]],
		]);
		expect(await mine.page()).toEqual(NOTHING);
	});

	it('end earlier when the entries are large', async () => {
		await fill('a', 60, sealed('x'.repeat(700_000)));
		const mine = new Device(me);
		const answers = await mine.sync();
		// Each has 933,363 characters: the fifth passes 4 MB
		expect(answers.map((a) => ids(a).length)).toEqual([
			...Array<number>(12).fill(5),
			// The other vault
			0,
		]);
		expect(answers[0]!.vaults[0]!.seq).toBe(6);
		expect(answers.flatMap(ids)).toHaveLength(60);
		expect(mine.items.size).toBe(60);
	}, 30_000);

	it('miss nothing that is written between them', async () => {
		await fill('a', 1_500);
		await fill('b', 1_500);
		const mine = new Device(me);
		await mine.page();
		await send(
			me,
			// Already sent, not sent yet, and moves in both directions
			item('a1', 'a', 1, 'new'),
			item('a1400', 'a', 1, 'new'),
			item('a2', 'b', 1),
			item('b1400', 'a', 1),
			remove('a3', 1),
			remove('b1300', 1),
			item('new', 'a')
		);
		await mine.sync();
		const fresh = await device();
		expect(mine.items).toEqual(
			new Map([...mine.items.keys()].map((k) => [k, fresh.items.get(k)]))
		);
		expect(mine.items.size).toBe(3_001);
		expect(mine.vaults).toEqual(fresh.vaults);
	});
});

it('shows one state, whatever is written while it is read', async () => {
	await send(me, item('x', 'a'));
	const mine = new Device(me);
	let answer: Promise<SyncAnswer>;
	await prisma.$transaction(async (tx) => {
		// The vaults can be read meanwhile, the entries cannot
		await tx.$executeRawUnsafe('LOCK TABLES Item WRITE, Vault READ');
		answer = mine.page();
		await new Promise((resolve) => setTimeout(resolve, 500));
		await tx.item.createMany({
			data: [{ id: id('later'), vaultId: id('a'), seq: 3 }],
		});
		await tx.$executeRawUnsafe('UNLOCK TABLES');
	});
	expect(ids(await answer!)).toEqual([id('x')]);
});

describe('a server with an older backup', () => {
	/// The whole database as it is now, to be put back later.
	async function backup() {
		const vaults = await prisma.vault.findMany();
		const items = await prisma.item.findMany();
		return async () => {
			await prisma.vault.deleteMany();
			await prisma.vault.createMany({ data: vaults });
			await prisma.item.createMany({ data: items });
		};
	}
	const isFull = (answer: SyncAnswer) =>
		answer.vaults.map((v) => [v.id, v.full]);

	it('gives a device that knows more everything, once', async () => {
		await send(me, item('x', 'a'));
		const restore = await backup();
		await send(me, item('x', 'a', 1, 'lost'), item('y', 'a'));
		const first = await device();
		const next = await device();
		const second = await device();
		// Has seen as much as the server will have after the next change
		const third = await device();
		third.vaults[id('a')]!.seq = 3;
		await restore();

		const answer = await first.page();
		expect(isFull(answer)).toEqual([[id('a'), true]]);
		expect(ids(answer)).toEqual([id('x')]);
		const { epoch } = answer.vaults[0]!;
		expect(epoch).not.toBe(me.epochs[id('a')]);
		expect(await first.page()).toEqual(NOTHING);
		// One that still knows more than the server, by the old epoch
		const early = await next.page();
		expect(isFull(early)).toEqual([[id('a'), true]]);
		expect(early.vaults[0]!.epoch).toBe(epoch);

		// It overtakes the numbers of the others
		me.epochs = await epochsOf(me.userId);
		await send(me, item('z', 'a'), item('w', 'a'), item('v', 'a'));
		for (const late of [second, third]) {
			const all = await late.page();
			expect(isFull(all)).toEqual([[id('a'), true]]);
			expect(ids(all)).toHaveLength(4);
			// The old epoch does not make a new one again
			expect(all.vaults[0]!.epoch).toBe(epoch);
		}
		expect((await first.page()).vaults).toMatchObject([
			{ full: false, epoch },
		]);
	});

	it('notices it also when others write at the same moment', async () => {
		await send(me, ...['x', 'y', 'z'].map((name) => item(name, 'a')));
		const mine = await device();
		mine.vaults[id('a')]!.seq = 5;
		mine.items.clear();
		const answer = await whileLocked(
			'UserKeys',
			me,
			() => mine.page(),
			// Past what the device knows
			async (tx) => {
				const vaultId = id('a');
				await tx.item.createMany({
					data: [{ id: id('w'), vaultId, seq: 6 }],
				});
				await tx.vault.update({
					where: { id: vaultId },
					data: { seq: 6 },
				});
			}
		);
		expect(isFull(answer)).toEqual([[id('a'), true]]);
		expect(ids(answer)).toHaveLength(4);
		expect(answer.vaults[0]!.epoch).not.toBe(me.epochs[id('a')]);
	});

	it('makes one new epoch for several devices at once', async () => {
		const mine = await device();
		for (const known of Object.values(mine.vaults)) known.seq = 99;
		const { vaults, user } = mine;
		const answers = await Promise.all(
			Array.from({ length: 8 }, () => {
				const other = new Device(user);
				other.vaults = structuredClone(vaults);
				return other.page();
			})
		);
		const epochs = answers.flatMap((a) => a.vaults.map((v) => v.epoch));
		expect(epochs).toHaveLength(16);
		expect(new Set(epochs).size).toBe(2);
		expect(Object.values(await epochsOf(me.userId)).sort()).toEqual(
			[...new Set(epochs)].sort()
		);
	});

	it("does not touch the epoch of another user's vault", async () => {
		const other = await newUser('b@example.com', 'theirs');
		const mine = new Device(me);
		const epoch = other.epochs[id('theirs')]!;
		mine.vaults = { [id('theirs')]: { seq: 99, epoch } };
		expect((await mine.page()).unknownVaults).toEqual([id('theirs')]);
		expect(await epochsOf(other.userId)).toEqual(other.epochs);
	});
});

it('leaves no client without an entry of 20 writers', async () => {
	const readers = [new Device(me), new Device(me), new Device(me)];
	let writing = true;
	const reading = readers.map(async (reader) => {
		while (writing) await reader.page();
	});
	await Promise.all(
		Array.from({ length: 20 }, async (_, w) => {
			for (let i = 0; i < 5; i++) {
				const results = await send(
					me,
					item(`w${w}-${i}`, i % 2 ? 'a' : 'b'),
					// Moves the one before into the other vault
					...(i ? [item(`w${w}-${i - 1}`, i % 2 ? 'a' : 'b', 1)] : [])
				);
				expect(results.every((r) => r.ok)).toBe(true);
			}
		})
	);
	writing = false;
	await Promise.all(reading);
	const fresh = await device();
	expect(fresh.items.size).toBe(100);
	for (const reader of readers) {
		await reader.sync();
		expect(reader.items).toEqual(
			new Map(
				[...reader.items.keys()].map((k) => [k, fresh.items.get(k)])
			)
		);
		expect(reader.items.size).toBe(100);
	}
}, 30_000);
