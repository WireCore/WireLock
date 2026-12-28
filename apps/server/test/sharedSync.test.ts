import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSyncAnswer } from '../../../packages/client/src/check.ts';
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import { purgeTrash } from '../src/services/ChangeService.js';
import type { SyncAnswer } from '../src/services/SyncService.js';
import { resetDb } from './helpers/db.js';
import { blocked, queued, whileLocked } from './helpers/locks.js';
import {
	addOrgKey,
	call,
	give,
	giveOrgKey,
	join,
	logOf,
	newMember,
	newOrg,
	newVault,
	postVault,
	removeMember,
	result,
	setRight,
	setRole,
	share,
	vaultOf,
	withdraw,
	wrap,
	type Member,
	type Right,
} from './helpers/orgs.js';
import {
	Device,
	dto,
	id,
	item,
	KEY,
	post,
	remove,
	removeVault,
	sealed,
	send,
	vault,
} from './helpers/sync.js';

const original = { ...env, AUTH_MODE: undefined };
afterEach(() => {
	Object.assign(env, original);
	vi.restoreAllMocks();
});

const DAY = 24 * 60 * 60_000;
let org: string;
let olga: Member;
let mia: Member;
beforeEach(async () => {
	await resetDb();
	org = await newOrg();
	olga = await newMember('olga', org, 'owner');
	mia = await newMember('mia', org);
	await newVault(olga, 'v');
});

/// `ok` or the code of each change.
const codes = async (who: Member, ...changes: object[]) =>
	(await send(who, ...changes)).map((r) => (r.ok ? 'ok' : r.code));
const rename = (name: string, revision: number, title = 'new') => ({
	kind: 'vault',
	id: id(name),
	revision,
	name: sealed(title),
});
const stored = (name: string) =>
	prisma.item.findUnique({ where: { id: id(name) } });
const revisionOf = async (name: string) => (await stored(name))!.revision;
/// What an entry has only in an org vault.
const ofOrg = { kv: 1, editedAt: expect.any(Number) as number };
const rest = (who: Member, restingAt: Date | null = new Date()) =>
	prisma.member.update({ where: { id: who.id }, data: { restingAt } });
/// Leaves out the private vaults, which are called like their owner.
const shared = ({ vaults }: SyncAnswer) => vaults.filter((v) => v.shared);

/// Lets a device drop what it has no access to any more.
function drop(device: Device, answer: SyncAnswer) {
	for (const lost of answer.lostVaults ?? []) {
		device.vaults = Object.fromEntries(
			Object.entries(device.vaults).filter(([known]) => known !== lost)
		);
		for (const { id, v } of device.items.values())
			if (v === lost) device.items.delete(id);
	}
}

describe('rights', () => {
	const NO = 'A-NATR';
	it.each<[Right, Record<string, string>]>([
		['read', { write: NO, manage: NO }],
		['write', { write: 'ok', manage: NO }],
		['manage', { write: 'ok', manage: 'ok' }],
	])('%s', async (right, expected) => {
		await give(olga, 'v', mia, right);
		await send(
			olga,
			item('x', 'v'),
			item('y', 'v', 0, 'y', 1),
			item('z', 'v')
		);
		const x = await revisionOf('x');
		const y = await revisionOf('y');
		const z = await revisionOf('z');
		const [first, change, trash, restore] = await codes(
			mia,
			item('new', 'v'),
			item('x', 'v', x, 'changed'),
			item('z', 'v', z, 'z', 5),
			item('y', 'v', y, 'y')
		);
		expect({ first, change, trash, restore }).toEqual({
			first: expected.write,
			change: expected.write,
			trash: expected.write,
			restore: expected.write,
		});
		const before = await vaultOf('v');
		expect(
			await codes(
				mia,
				remove('x', await revisionOf('x')),
				rename('v', before.revision)
			)
		).toEqual([expected.manage, expected.manage]);
		const { revision, seq } = await vaultOf('v');
		expect(await codes(mia, removeVault('v', revision, seq))).toEqual([
			expected.manage,
		]);
		if (right === 'read')
			expect([await stored('new'), (await stored('x'))!.d]).toEqual([
				null,
				sealed('x'),
			]);
	});

	it('that are too weak come without `current`', async () => {
		await give(olga, 'v', mia, 'read');
		await send(olga, item('x', 'v'));
		expect(await send(mia, item('x', 'v', 1, 'other'))).toEqual([
			{ id: id('x'), ok: false, code: 'A-NATR' },
		]);
		await setRight(olga, 'v', mia, 'write');
		const x = await revisionOf('x');
		expect(await send(mia, item('x', 'v', 1, 'other'))).toEqual([
			{
				id: id('x'),
				ok: false,
				code: 'S-CF',
				current: { ...dto(item('x', 'v'), x), ...ofOrg },
			},
		]);
	});
});

describe('changes', () => {
	it('of private and org vaults go together, in two organisations', async () => {
		const there = await join(mia, await newOrg('B'), 'owner');
		await give(olga, 'v', mia, 'write');
		await newVault(there, 'w');
		expect(
			await codes(
				mia,
				item('p', 'mia'),
				vault('second'),
				item('q', 'second'),
				item('x', 'v'),
				rename('v', 1),
				item('y', 'w'),
				item('z', 'olga'),
				item('u', 'none')
			)
		).toEqual(['ok', 'ok', 'ok', 'ok', 'A-NATR', 'ok', 'NF', 'NF']);
		const vaults = await prisma.item.findMany({ orderBy: { id: 'asc' } });
		expect(vaults.map((i) => [i.id, i.vaultId, i.kv])).toEqual(
			[
				['p', 'mia'],
				['q', 'second'],
				['x', 'v'],
				['y', 'w'],
			].map(([entry, name]) => [id(entry!), id(name!), 1])
		);
		// Each organisation hears of its own only
		expect(await logOf(org, 'entry.')).toEqual([
			{
				actorId: mia.userId,
				action: 'entry.create',
				data: { vaultId: id('v'), entryId: id('x') },
			},
		]);
		expect(await logOf(there.org, 'entry.')).toHaveLength(1);
	});

	it('never move an entry into, out of or between org vaults', async () => {
		await newVault(olga, 'w');
		await send(olga, item('x', 'v'), item('p', 'olga'), item('g', 'olga'));
		await send(olga, remove('g', await revisionOf('g')));
		const x = await revisionOf('x');
		const p = await revisionOf('p');
		const g = await revisionOf('g');
		const before = await prisma.item.findMany();
		expect(
			await codes(
				olga,
				item('x', 'w', x),
				item('x', 'olga', x),
				item('p', 'v', p),
				item('g', 'v', g)
			)
		).toEqual(Array(4).fill('V-IP'));
		expect(await prisma.item.findMany()).toEqual(before);
		expect(before.some((i) => i.moved)).toBe(false);
	});

	it('rename an org vault without a key, a private one only with it', async () => {
		const { revision } = await vaultOf('v');
		const mine = await vaultOf('olga');
		const { name } = mine;
		expect(
			await codes(
				olga,
				{ ...rename('v', revision), key: KEY },
				rename('olga', mine.revision),
				rename('fresh', 0),
				rename('v', revision - 1),
				rename('v', revision),
				// Sent again
				rename('v', revision)
			)
		).toEqual(['V-IP', 'V-IP', 'V-IP', 'S-CF', 'ok', 'ok']);
		expect(await vaultOf('v')).toMatchObject({
			key: null,
			name: sealed('new'),
		});
		expect((await vaultOf('olga')).name).toBe(name);
		expect(await prisma.vault.count()).toBe(3);
		expect(await logOf(org, 'vault.rename')).toEqual([
			{
				actorId: olga.userId,
				action: 'vault.rename',
				data: { vaultId: id('v') },
			},
		]);
	});

	it('answer for a vault without access like for an unknown one', async () => {
		await send(olga, item('x', 'v'));
		const x = await revisionOf('x');
		const { revision, seq } = await vaultOf('v');
		mia.epochs[id('v')] = olga.epochs[id('v')]!;
		mia.epochs[id('_')] = id('e');
		/// The same changes of a vault and an entry
		const all = (v: string, i: string) => [
			item('new', v),
			item(i, v, x),
			item(i, v),
			item(i, 'mia', x),
			remove(i, x),
			rename(v, revision),
			{ ...vault(v, revision), key: KEY },
			removeVault(v, revision, seq),
		];
		const answers = async (who: Member, v: string, i: string) =>
			(await send(who, ...all(v, i))).map((answer) => ({
				...answer,
				id: '',
			}));
		const unknown = await answers(mia, '_', '_');
		expect(unknown).toEqual(
			Array(8).fill({ id: '', ok: false, code: 'NF' })
		);
		expect(await answers(mia, 'v', 'x')).toEqual(unknown);
		await give(olga, 'v', mia, 'manage');
		await rest(mia);
		expect(await answers(mia, 'v', 'x')).toEqual(unknown);
		// A new one with an id that is taken, like that of a private one
		expect(
			await send(mia, item('x', 'mia'), vault('v'), vault('olga'))
		).toEqual(
			['x', 'v', 'olga'].map((name) => ({
				id: id(name),
				ok: false,
				code: 'EX',
			}))
		);
	});

	it('delete an org vault without leaving anything in another', async () => {
		await newVault(olga, 'w');
		await send(olga, item('x', 'v'), item('y', 'v'));
		await give(olga, 'v', mia, 'read');
		const device = new Device(mia);
		await device.sync();
		const known = await vaultOf('v');
		const gone = removeVault('v', known.revision, known.seq);
		expect(
			await codes(
				olga,
				removeVault('v', known.revision, known.seq - 1),
				gone,
				gone,
				item('z', 'v'),
				// Its id is free again
				item('x', 'w')
			)
		).toEqual(['S-CF', 'ok', 'ok', 'NF', 'ok']);
		expect(await vaultOf('v')).toMatchObject({ key: null, name: null });
		expect(await prisma.item.count()).toBe(1);
		const wraps = await prisma.vaultGrant.findMany({
			where: { vaultId: id('v') },
		});
		expect(wraps.map((g) => g.wrap)).toEqual(['', '']);
		expect(await logOf(org, 'vault.delete')).toHaveLength(1);

		// Those who had access hear of it, for others it is lost
		const answer = await device.page();
		expect(answer.deletedVaults).toEqual([id('v')]);
		expect(answer.lostVaults).toBeUndefined();
		const max = new Device(await newMember('max', org));
		max.vaults[id('v')] = { seq: 1, epoch: known.epoch };
		const other = await max.page();
		expect([other.deletedVaults, other.lostVaults]).toEqual([
			[],
			[id('v')],
		]);
	});

	it('are logged once for each entry, by what happened', async () => {
		await send(olga, item('x', 'v'), item('y', 'v'));
		let x = await revisionOf('x');
		const steps = [
			(r: number) => item('x', 'v', r, 'two'),
			(r: number) => item('x', 'v', r, 'two', 5),
			(r: number) => item('x', 'v', r, 'three', 5),
			(r: number) => item('x', 'v', r, 'three'),
			(r: number) => remove('x', r),
			(r: number) => item('x', 'v', r, 'four'),
		];
		for (const step of steps) {
			const change = step(x);
			// Sent twice, the second time nothing changes
			expect(await codes(olga, change)).toEqual(['ok']);
			expect(await codes(olga, change)).toEqual(['ok']);
			x = await revisionOf('x');
		}
		const events = await logOf(org, 'entry.');
		expect(events.map((e) => e.action)).toEqual([
			'entry.create',
			'entry.create',
			'entry.change',
			'entry.trash',
			'entry.change',
			'entry.restore',
			'entry.delete',
			'entry.restore',
		]);
		expect(JSON.stringify(events)).not.toContain('wl1');
	});

	it('are logged with one statement for a batch', async () => {
		const status = async () => {
			const [row] = await prisma.$queryRaw<{ Value: string }[]>`
				SHOW GLOBAL STATUS LIKE 'Com_insert'`;
			return Number(row!.Value);
		};
		const count = async (names: string[]) => {
			const before = await status();
			await send(olga, ...names.map((name) => item(name, 'v')));
			return (await status()) - before;
		};
		// One for each entry and one for the log
		expect(await count(['a'])).toBe(2);
		expect(await count(Array.from({ length: 20 }, (_, i) => `b${i}`))).toBe(
			21
		);
		expect(await logOf(org, 'entry.create')).toHaveLength(21);
	});
});

describe('sync', () => {
	it('brings the vault with the way to it, and the entries with `kv`', async () => {
		await send(olga, item('x', 'v'));
		const sent = wrap(48);
		await share(olga, 'v', mia, 'read', { wrap: sent });
		// `newMember` stores none, which the client refuses
		await prisma.membershipKey.update({
			where: { memberId: mia.id },
			data: { wrap: wrap(48) },
		});
		const device = new Device(mia);
		const answer = await device.page();
		const { revision, seq, epoch, name } = await vaultOf('v');
		expect(shared(answer)).toEqual([
			{
				id: id('v'),
				key: sent,
				name,
				revision,
				seq,
				epoch,
				full: true,
				items: [
					{ ...dto(item('x', 'v'), await revisionOf('x')), ...ofOrg },
				],
				shared: {
					org,
					right: 'read',
					via: 'member',
					from: olga.key,
					version: 1,
					stale: false,
				},
			},
		]);
		expect(isSyncAnswer(answer)).toBe(true);
		expect(shared(await device.page())).toEqual([]);

		// Again when the right is another one, or the key stale
		await setRight(olga, 'v', mia, 'manage');
		expect(shared(await device.page())).toMatchObject([
			{ items: [], full: false, shared: { right: 'manage' } },
		]);
		const max = await newMember('max', org);
		await give(olga, 'v', max, 'read');
		await withdraw(olga, 'v', max);
		expect(shared(await device.page())).toMatchObject([
			{ shared: { stale: true } },
		]);
	});

	it('names what is lost, and brings all of it back', async () => {
		await send(olga, item('x', 'v'));
		await give(olga, 'v', mia, 'write');
		const device = new Device(mia);
		await device.sync();
		device.vaults[id('none')] = { seq: 1, epoch: id('e') };
		device.vaults[id('olga')] = { seq: 1, epoch: id('e') };
		await withdraw(olga, 'v', mia);
		const lost = await device.page();
		expect(lost).toMatchObject({
			vaults: [],
			deletedVaults: [],
			lostVaults: [id('v')],
			// A private one of somebody else too
			unknownVaults: [id('none'), id('olga')],
		});
		drop(device, lost);
		expect(device.live()).toEqual([]);
		expect((await device.page()).lostVaults).toBeUndefined();
		await send(olga, item('y', 'v'));
		await give(olga, 'v', mia, 'read');
		expect(shared(await device.page())).toMatchObject([{ full: true }]);
		expect(device.live().sort()).toEqual([id('x'), id('y')]);
	});

	it('says so if the last organisation is gone', async () => {
		const device = new Device(mia);
		expect((await device.page()).orgs).toMatchObject([{ id: org }]);
		await removeMember(olga, mia);
		const answer = await device.page();
		expect(answer.orgs).toEqual([]);
		expect(isSyncAnswer(answer)).toBe(true);
	});

	it('has nothing while the membership rests or the company is suspended', async () => {
		await give(olga, 'v', mia, 'write');
		await addOrgKey(olga);
		const there = await join(mia, await newOrg('B'), 'owner');
		await newVault(there, 'w');
		const device = new Device(mia);
		await device.sync();
		const before = await prisma.vaultGrant.findMany();
		const only = async (ends: () => Promise<unknown>) => {
			const answer = await device.page();
			expect(answer.lostVaults).toEqual([id('v')]);
			expect(answer.orgs.map((o) => [o.id, o.resting])).toEqual(
				expect.arrayContaining([
					[org, true],
					[there.org, false],
				])
			);
			expect(answer.orgs.find((o) => o.id === org)).toEqual({
				id: org,
				name: 'Acme',
				role: 'member',
				memberId: mia.id,
				resting: true,
			});
			expect(await codes(mia, item('x', 'v'), item(`y`, 'w'))).toEqual([
				'NF',
				'ok',
			]);
			await prisma.item.deleteMany();
			drop(device, answer);
			await ends();
			expect(shared(await device.page()).map((v) => v.id)).toContain(
				id('v')
			);
			expect(await prisma.vaultGrant.findMany()).toEqual(before);
		};
		await rest(mia);
		await only(() => rest(mia, null));

		const ownerKey = `o:${org}`;
		await prisma.suspension.create({ data: { ownerKey } });
		// The mark counts only in that mode
		expect((await device.page()).lostVaults).toBeUndefined();
		Object.assign(env, { AUTH_MODE: 'wirecloud' });
		expect(await result(postVault(mia, 'n'))).toBe('404 NF');
		expect(
			await result(call('GET', `vaults/${id('v')}/grants`, olga.headers))
		).toBe('404 NF');
		await only(() => prisma.suspension.deleteMany());
	});

	it('takes the best way: the higher right, then the own grant', async () => {
		const adam = await newMember('adam', org, 'admin');
		await addOrgKey(olga);
		await newVault(olga, 'w', true);
		await give(olga, 'w', adam, 'write');
		const device = new Device(adam);
		const way = async () =>
			shared(await device.page()).map(({ shared }) => shared!);
		expect(await way()).toMatchObject([{ right: 'write', via: 'member' }]);
		// The org key changes it without anybody touching the vault
		await giveOrgKey(olga, adam.id);
		expect(await way()).toMatchObject([{ right: 'manage', via: 'org' }]);
		await setRight(olga, 'w', adam, 'manage');
		expect(await way()).toMatchObject([{ right: 'manage', via: 'member' }]);
		await setRight(olga, 'w', adam, 'read');
		expect(await way()).toMatchObject([{ right: 'manage', via: 'org' }]);
		await setRole(olga, adam, 'member');
		expect(await way()).toMatchObject([
			{ right: 'read', via: 'member', stale: false },
		]);
	});

	it('describes the organisations of the person', async () => {
		const adam = await newMember('adam', org, 'admin');
		const orgOf = async (who: Member, pins?: object) => {
			const res = await post(
				'sync',
				{ keys: 0, vaults: {}, ...(pins && { pins }) },
				who.headers
			);
			return res.json<SyncAnswer>().orgs[0]!;
		};
		const own = { keyId: 1, publicKey: adam.key, wrap: '', stale: false };
		const basis = {
			id: org,
			name: 'Acme',
			role: 'admin',
			memberId: adam.id,
			resting: false,
			key: own,
			nextKeyId: 2,
			pinsRevision: 0,
			adminsSeeAll: true,
			requests: 0,
		};
		expect(await orgOf(adam)).toEqual({ ...basis, orgKey: null });
		await addOrgKey(olga);
		const { publicKey } = await prisma.orgKey.findFirstOrThrow();
		const orgKey = { keyId: 1, publicKey, stale: false, own: null };
		expect(await orgOf(adam)).toEqual({ ...basis, orgKey });
		// Two for `olga`: the org key for `adam`, and `v` for the org
		expect((await orgOf(olga)).requests).toBe(2);
		await giveOrgKey(olga, adam.id);
		const grant = await prisma.orgKeyGrant.findFirstOrThrow({
			where: { memberId: adam.id },
		});
		const { from, wrap: sent } = grant;
		expect((await orgOf(adam)).orgKey).toEqual({
			...orgKey,
			own: { from, wrap: sent },
		});

		const pins = wrap();
		const path = `orgs/${org}/membership-key/pins`;
		const put = await call('PUT', path, adam.headers, {
			revision: 0,
			pins,
		});
		const { revision } = put.json<{ revision: number }>();
		// Only for who does not have them
		for (const known of [undefined, { [org]: 0 }])
			expect(await orgOf(adam, known)).toMatchObject({
				pinsRevision: revision,
				pins,
			});
		const known = await orgOf(adam, { [org]: revision });
		expect(known.pinsRevision).toBe(revision);
		expect(known).not.toHaveProperty('pins');

		await prisma.membershipKey.delete({ where: { memberId: adam.id } });
		expect(await orgOf(adam)).toMatchObject({ key: null, nextKeyId: 2 });
	});

	it('of a person without an organisation has nothing of all this', async () => {
		await removeMember(olga, mia);
		const answer = await new Device(mia).page();
		const always = ['orgs', 'keys', 'more', 'vaults'];
		expect(Object.keys(answer).sort()).toEqual(
			[...always, 'deletedVaults', 'unknownVaults'].sort()
		);
		expect(answer.vaults[0]).not.toHaveProperty('shared');
	});

	it('gives an org vault a new epoch after a restored backup', async () => {
		await give(olga, 'v', mia, 'write');
		const device = new Device(mia);
		await device.sync();
		const { epoch, seq } = await vaultOf('v');
		const ahead = { seq: seq + 5, epoch };
		// Not for somebody without access
		const max = new Device(await newMember('max', org));
		max.vaults[id('v')] = { ...ahead };
		expect((await max.page()).lostVaults).toEqual([id('v')]);
		expect((await vaultOf('v')).epoch).toBe(epoch);

		device.vaults[id('v')] = { ...ahead };
		const [vault] = await queued({ id: org }, async () =>
			shared(await device.page())
		);
		expect(vault).toMatchObject([{ full: true }]);
		expect((await vaultOf('v')).epoch).not.toBe(epoch);
		expect(vault![0]!.epoch).toBe((await vaultOf('v')).epoch);
	});

	it('leaves the epoch to who can write, and a reader catches up', async () => {
		await give(olga, 'v', mia, 'read');
		// More than one answer
		await prisma.item.createMany({
			data: Array.from({ length: 1_100 }, (_, i) => ({
				id: id(`e${i}`),
				vaultId: id('v'),
				seq: i + 10,
				revision: 1,
				k: sealed(),
				d: sealed(),
			})),
		});
		await prisma.vault.update({
			where: { id: id('v') },
			data: { seq: 1_109 },
		});
		const before = await vaultOf('v');
		const { epoch, seq } = before;
		const device = new Device(mia);
		for (let i = 1; i <= 3; i++) {
			device.vaults[id('v')] = { seq: seq + i, epoch };
			device.items.clear();
			const answers = await device.sync();
			expect(answers.map((a) => shared(a)[0]!.full)).toEqual([
				true,
				false,
			]);
			expect(device.live()).toHaveLength(1_100);
			expect(device.vaults[id('v')]).toEqual({ seq, epoch });
			// It is done
			expect(shared(await device.page())).toEqual([]);
		}
		expect(await vaultOf('v')).toEqual(before);

		expect(await codes(olga, item('x', 'v'))).toEqual(['ok']);
		expect(shared(await device.page())).toMatchObject([
			{ full: false, epoch, items: [{ id: id('x') }] },
		]);
	});

	it('gives no new epoch to who may only read by the time of the lock', async () => {
		await give(olga, 'v', mia, 'write');
		const device = new Device(mia);
		await device.sync();
		const { epoch, seq } = await vaultOf('v');
		device.vaults[id('v')] = { seq: seq + 5, epoch };
		const [, answer] = await queued<unknown>(
			{ id: org },
			() => setRight(olga, 'v', mia, 'read'),
			async () => shared(await device.page())
		);
		expect(answer).toMatchObject([{ full: true, epoch }]);
		expect((await vaultOf('v')).epoch).toBe(epoch);
	});
});

describe('limits', () => {
	const fill = async (name: string, count: number) => {
		for (let from = 0; from < count; from += 10_000)
			await prisma.item.createMany({
				data: Array.from(
					{ length: Math.min(10_000, count - from) },
					(_, i) => ({
						id: id(`${name}${from + i}`),
						vaultId: id(name),
						seq: 1,
						// The trash counts too
						deletedAt: i % 2 ? new Date() : null,
					})
				),
			});
	};

	it('count the entries of the organisation and of the account apart', async () => {
		await give(olga, 'v', mia, 'write');
		await newVault(olga, 'w');
		await fill('w', 49_999);
		expect(
			await codes(
				mia,
				item('x', 'v'),
				item('y', 'v'),
				item('p', 'mia'),
				remove('x', 1)
			)
		).toEqual(['ok', 'S-FL', 'ok', 'A-NATR']);
		await prisma.item.deleteMany();
		await fill('mia', 50_000);
		expect(await codes(mia, item('p', 'mia'), item('x', 'v'))).toEqual([
			'S-FL',
			'ok',
		]);
	}, 60_000);

	it('count the vaults of an account without those of organisations', async () => {
		await prisma.vault.createMany({
			data: Array.from({ length: 198 }, (_, i) => ({
				id: id(`v${i}`),
				userId: olga.userId,
				key: KEY,
				name: sealed(),
				epoch: id('e'),
			})),
		});
		// With `olga`, and `v` of the organisation
		expect(await codes(olga, vault('x'), vault('y'))).toEqual([
			'ok',
			'S-FL',
		]);
	});
});

describe('the trash', () => {
	const age = () =>
		prisma.item.updateMany({
			where: { deletedAt: { not: null } },
			data: { deletedAt: new Date(Date.now() - 31 * DAY) },
		});

	it('of an org vault empties after 30 days, for all devices', async () => {
		await give(olga, 'v', mia, 'read');
		await send(olga, item('x', 'v', 0, 'x', 1), item('y', 'v'));
		const device = new Device(mia);
		await device.sync();
		expect(await purgeTrash()).toBe(0);
		await age();
		expect(await purgeTrash()).toBe(1);
		await device.sync();
		expect(device.live()).toEqual([id('y')]);
		expect(await stored('x')).toMatchObject({ k: null, d: null });
		expect(await logOf(org, 'entry.delete')).toEqual([]);
	});

	it('leaves what is restored while it waits for the lock', async () => {
		await send(olga, item('x', 'v', 0, 'x', 1));
		await age();
		const [count] = await queued({ id: org }, () => purgeTrash());
		expect(count).toBe(1);
		await send(olga, item('y', 'v', 0, 'y', 1));
		await age();
		const purged = whileLocked('Organization', org, async (tx) => {
			const answer = purgeTrash();
			await blocked(1);
			await tx.item.updateMany({ data: { t: null, deletedAt: null } });
			return { answer };
		});
		expect(await (await purged).answer).toBe(0);
	});

	it('of one broken vault does not stop the others', async () => {
		const other = await newMember('omar', await newOrg('B'), 'owner');
		await newVault(other, 'a');
		await newVault(other, 'z');
		await send(other, item('z1', 'z', 0, 'z1', 1));
		await send(other, item('a1', 'a', 0, 'a1', 1));
		await send(olga, item('x', 'v', 0, 'x', 1));
		await age();
		// It has no room for the next number
		await prisma.item.update({
			where: { id: id('a1') },
			data: { revision: 2 ** 31 - 1 },
		});
		await expect(purgeTrash()).rejects.toThrow();
		expect((await stored('x'))!.d).toBeNull();
		expect((await stored('z1'))!.d).toBeNull();
		expect((await stored('a1'))!.d).not.toBeNull();
	});
});

describe('at the same moment', () => {
	it.each([
		['withdrawal', () => withdraw(olga, 'v', mia), 'NF'],
		['removal', () => removeMember(olga, mia), 'NF'],
		['a lower right', () => setRight(olga, 'v', mia, 'read'), 'A-NATR'],
	])('a batch and %s: one after the other', async (_, end, code) => {
		await give(olga, 'v', mia, 'write');
		const batch = (name: string) => () =>
			codes(
				mia,
				...Array.from({ length: 50 }, (_, i) =>
					item(`${name}${i}`, 'v')
				),
				item(`${name}p`, 'mia')
			);
		// The writer waits: nothing of it gets in
		const [, late] = await queued<unknown>({ id: org }, end, batch('a'));
		expect(late).toEqual([...Array<string>(50).fill(code), 'ok']);
		expect(await prisma.item.count({ where: { vaultId: id('v') } })).toBe(
			0
		);
		// The writer was first: all of it does, then the access ends
		await prisma.member.deleteMany({ where: { id: mia.id } });
		await prisma.vaultGrant.deleteMany({ where: { granteeId: mia.id } });
		Object.assign(mia, await join(mia, org));
		await give(olga, 'v', mia, 'write');
		const [early, ended] = await queued<unknown>(
			{ id: org },
			batch('b'),
			end
		);
		expect([early, ended]).toEqual([Array(51).fill('ok'), 204]);
		expect(await prisma.item.count({ where: { vaultId: id('v') } })).toBe(
			50
		);
	});

	it('two members write into one vault, each with numbers of their own', async () => {
		await give(olga, 'v', mia, 'write');
		const { seq } = await vaultOf('v');
		const write = (who: Member) =>
			codes(
				who,
				...Array.from({ length: 30 }, (_, i) =>
					item(`${who.name}${i}`, 'v')
				)
			);
		await Promise.all([write(olga), write(mia)]);
		expect((await vaultOf('v')).seq).toBe(seq + 60);
		const items = await prisma.item.findMany();
		expect(new Set(items.map((i) => i.seq)).size).toBe(60);
	});

	it('a new private vault and the removal of its owner do not block each other', async () => {
		await give(olga, 'v', mia, 'write');
		// One of the two would be repeated, which no answer tells
		const deadlocks = () =>
			prisma.$queryRaw`SHOW GLOBAL STATUS LIKE 'Innodb_deadlocks'`;
		const before = await deadlocks();
		expect(before).toHaveLength(1);
		const answers = await queued<unknown>(
			{ id: org },
			() => codes(mia, vault('n'), item('x', 'v')),
			() => removeMember(olga, mia)
		);
		expect(answers).toEqual([['ok', 'ok'], 204]);
		expect(await deadlocks()).toEqual(before);
	});

	it('waits only for the organisations and vaults of the request', async () => {
		const there = await join(mia, await newOrg('B'), 'owner');
		await give(olga, 'v', mia, 'write');
		await newVault(there, 'w');
		await newVault(there, 'w2');
		await whileLocked('Organization', org, async (tx) => {
			await tx.$queryRaw`
				SELECT id FROM Vault WHERE id IN (${id('w2')}, ${id('v')})
				FOR UPDATE`;
			expect(await codes(mia, item('p', 'mia'), item('x', 'w'))).toEqual([
				'ok',
				'ok',
			]);
			// Nor for one that belongs to others
			const eve = await newMember('eve', await newOrg('C'));
			eve.epochs[id('v')] = olga.epochs[id('v')]!;
			expect(await codes(eve, item('y', 'v'))).toEqual(['NF']);
			const device = new Device(eve);
			device.vaults[id('v')] = { seq: 99, epoch: eve.epochs[id('v')]! };
			expect((await device.page()).lostVaults).toEqual([id('v')]);
		});
	});
});

describe('the reading of a person with 20 org vaults', () => {
	const NAMES = Array.from({ length: 20 }, (_, i) => `own${i}`);

	/// Vaults with a grant and 5 entries each, for a member.
	async function fill(organizationId: string, to: string, names: string[]) {
		await prisma.vault.createMany({
			data: names.map((name) => ({
				id: id(name),
				organizationId,
				name: sealed(),
				epoch: id('e'),
			})),
		});
		await prisma.vaultGrant.createMany({
			data: names.map((name) => ({
				vaultId: id(name),
				granteeType: 'member',
				granteeId: to,
				right: 'read',
				from: '',
				wrap: 'wrap',
				keyVersion: 1,
			})),
		});
		await prisma.item.createMany({
			data: names.flatMap((name) =>
				Array.from({ length: 5 }, (_, i) => ({
					id: id(`${name}-${i}`),
					vaultId: id(name),
					k: sealed(),
					d: sealed(),
					seq: 1,
				}))
			),
		});
	}

	/// How many rows the server reads for one sync, whatever is read beside it.
	async function rowsRead() {
		const status = async () => {
			const rows = await prisma.$queryRaw<
				{ Variable_name: string; Value: string }[]
			>`SHOW GLOBAL STATUS LIKE 'Handler_read%'`;
			return rows.reduce((sum, row) => sum + Number(row.Value), 0);
		};
		// Once before, so that nothing is opened for the first time
		await new Device(mia).page();
		const before = await status();
		const answer = await new Device(mia).page();
		const read = (await status()) - before;
		expect(shared(answer)).toHaveLength(20);
		return read;
	}

	it('reads no row of others', async () => {
		await fill(org, mia.id, NAMES);
		await prisma.$queryRaw`ANALYZE TABLE Vault, VaultGrant, Item, Member`;
		const alone = await rowsRead();
		const other = await newOrg('B');
		for (const [i, of] of [org, other].entries())
			await fill(
				of,
				i ? id('stranger') : olga.id,
				Array.from({ length: 1_000 }, (_, n) => `${i ? 's' : 'o'}${n}`)
			);
		await prisma.$queryRaw`ANALYZE TABLE Vault, VaultGrant, Item, Member`;
		const beside = await rowsRead();
		expect(beside).toBeLessThanOrEqual(alone + 5);

		const [plan] = await prisma.$queryRaw<
			{ key: string; rows: bigint; type: string }[]
		>`EXPLAIN SELECT * FROM VaultGrant WHERE
			(granteeType = 'member' AND granteeId IN (${mia.id}))
			OR (granteeType = 'org' AND granteeId IN (${org}))`;
		expect(plan).toMatchObject({
			type: 'range',
			key: 'VaultGrant_granteeType_granteeId_idx',
		});
		expect(Number(plan!.rows)).toBeLessThanOrEqual(21);
	}, 60_000);
});
