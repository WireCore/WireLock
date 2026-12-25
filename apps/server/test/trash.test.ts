import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import prisma from '../src/database.js';
import { startDaily } from '../src/lib/scheduler.js';
import { purgeTrash } from '../src/services/ChangeService.js';
import { resetDb } from './helpers/db.js';
import {
	Device,
	id,
	item,
	newUser,
	sealed,
	send,
	seqOf,
	setClock,
	whileLocked,
	type User,
} from './helpers/sync.js';

const DAY = 24 * 60 * 60_000;

describe('purgeTrash', () => {
	let me: User;
	beforeEach(async () => {
		await resetDb();
		setClock(1);
		me = await newUser('a@example.com', 'a', 'b');
	});
	afterEach(() => vi.useRealTimers());

	const inDays = (days: number) => new Date(Date.now() + days * DAY);
	const stored = (name: string) =>
		prisma.item.findUniqueOrThrow({ where: { id: id(name) } });
	/// Lets the server have learned of all deletions `days` ago.
	const age = (days: number) =>
		prisma.item.updateMany({
			where: { deletedAt: { not: null } },
			data: { deletedAt: inDays(-days) },
		});

	it('counts 30 days from when the server learned of it', async () => {
		// The clocks of the devices are far off
		await send(
			me,
			item('old', 'a', 0, 'old', 1),
			item('future', 'a', 0, 'future', 8e15),
			item('kept', 'a')
		);
		expect(await purgeTrash(inDays(29.99))).toBe(0);
		const now = inDays(30.01);
		expect(await purgeTrash(now)).toBe(2);
		expect(await stored('old')).toMatchObject({
			k: null,
			d: null,
			purgedAt: now,
			revision: 2,
		});
		expect(await stored('kept')).toMatchObject({ revision: 1 });
		expect(await purgeTrash(now)).toBe(0);
	});

	it('is a change that other devices learn of', async () => {
		await send(
			me,
			item('x', 'a', 0, 'x', 1),
			item('y', 'a', 0, 'y', 1),
			item('z', 'b', 0, 'z', 1)
		);
		const device = new Device(me);
		await device.sync();
		await purgeTrash(inDays(31));
		const [answer] = await device.sync();
		const items = answer!.vaults.flatMap((v) => v.items);
		expect(items.map((i) => [i.id, i.k, i.d, i.revision]).sort()).toEqual(
			['x', 'y', 'z'].map((name) => [id(name), null, null, 2])
		);
		expect(await seqOf('a')).toBe(5);
		const seqs = await prisma.item.findMany({
			where: { vaultId: id('a') },
		});
		expect(seqs.map(({ seq }) => seq).sort()).toEqual([4, 5]);
	});

	it('sets the revision to the clock', async () => {
		await send(me, item('x', 'a', 0, 'x', 1));
		setClock(100);
		await purgeTrash(inDays(31));
		expect(await stored('x')).toMatchObject({ k: null, revision: 100 });
	});

	it('leaves what was changed or restored just before', async () => {
		await send(
			me,
			item('x', 'a', 0, 'x', 1),
			item('y', 'a', 0, 'y', 1),
			item('z', 'a', 0, 'z', 1)
		);
		await age(31);
		await send(me, item('x', 'a', 1, 'edited', 1), item('y', 'a', 1));
		expect(await purgeTrash()).toBe(1);
		expect(await stored('x')).toMatchObject({ d: sealed('edited') });
		expect(await stored('y')).toMatchObject({ d: sealed('y') });
		expect(await stored('z')).toMatchObject({ d: null });
	});

	it('leaves what another server changes while it waits', async () => {
		await send(me, item('x', 'a', 0, 'x', 1));
		await age(31);
		const count = await whileLocked(
			'UserKeys',
			me,
			() => purgeTrash(),
			(tx) => tx.item.updateMany({ data: { t: null, deletedAt: null } })
		);
		expect(count).toBe(0);
		expect(await stored('x')).toMatchObject({ d: sealed('x') });
	});

	it('purges everything once, by several jobs at once', async () => {
		const other = await newUser('b@example.com', 'theirs');
		await prisma.item.createMany({
			data: Array.from({ length: 1_500 }, (_, i) => ({
				id: id(`x${i}`),
				vaultId: id(i % 3 ? 'a' : 'theirs'),
				d: sealed(),
				seq: 1,
				deletedAt: inDays(-31),
			})),
		});
		await send(other, item('live', 'theirs'));
		const counts = await Promise.all([
			purgeTrash(),
			purgeTrash(),
			purgeTrash(),
		]);
		expect(counts.reduce((a, b) => a + b)).toBe(1_500);
		expect(await prisma.item.count({ where: { d: null } })).toBe(1_500);
		expect(await prisma.item.count({ where: { revision: 2 } })).toBe(1_500);
		expect([await seqOf('a'), await seqOf('theirs')]).toEqual([1_001, 502]);
	}, 30_000);
});

describe('startDaily', () => {
	afterEach(() => vi.useRealTimers());

	it('runs at once and every day, also after an error', async () => {
		vi.useFakeTimers();
		const errors: unknown[] = [];
		const job = vi.fn(() => Promise.reject(new Error('no database')));
		startDaily(job, (error) => errors.push(error));
		expect(job).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(2 * DAY);
		expect(job).toHaveBeenCalledTimes(3);
		expect(errors).toHaveLength(3);
	});
});
