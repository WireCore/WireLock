import {
	createMembershipKey,
	createSharedVault,
	openItem,
	openMembershipKey,
	openVaultKey,
	openVaultName,
	sealItem,
	randomId,
	wrapVaultKey,
} from '@wirelock/core';
import { beforeEach, describe, expect, it } from 'vitest';
import prisma from '../src/database.js';
import type { SyncAnswer } from '../src/services/SyncService.js';
import { bearerOf, signIn } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { queued } from './helpers/locks.js';
import {
	addOrgKey,
	base64,
	call,
	give,
	giveOrgKey,
	join,
	logOf,
	memberGrant,
	newMember,
	newOrg,
	newVault,
	orgGrant,
	postVault,
	proof,
	proofWith,
	prove,
	removeMember,
	result,
	setPolicy,
	setRight,
	setRole,
	share,
	userKey,
	vaultOf,
	withdraw,
	wrap,
	type Member,
	type Right,
} from './helpers/orgs.js';
import {
	Device,
	id,
	KEY,
	post,
	removeVault,
	sealed,
	send,
} from './helpers/sync.js';

let org: string;
let olga: Member;
beforeEach(async () => {
	await resetDb();
	org = await newOrg();
	olga = await newMember('olga', org, 'owner');
});

/// `mia manage` for each grant of a vault, `org manage` for that of the org.
async function grantsOf(vault: string) {
	const names = new Map(
		(await prisma.member.findMany({ include: { user: true } })).map((m) => [
			m.id,
			m.user.email.split('@')[0]!,
		])
	);
	const grants = await prisma.vaultGrant.findMany({
		where: { vaultId: id(vault) },
	});
	return grants
		.map((g) => `${names.get(g.granteeId) ?? g.granteeType} ${g.right}`)
		.sort();
}

/// Which vaults have to get a new key, and which of them somebody may have the key
/// of who is out.
async function marked() {
	const vaults = await prisma.vault.findMany({ orderBy: { id: 'asc' } });
	const ids = (those: typeof vaults) => those.map((v) => v.id);
	return {
		stale: ids(vaults.filter((v) => v.keyStale)),
		exposed: ids(vaults.filter((v) => v.exposedAt)),
	};
}
const marks = (stale: string[], exposed = stale) => ({
	stale: stale.map(id),
	exposed: exposed.map(id),
});

/// Refused with `O-LM`, which names these vaults.
async function refusedFor(
	answer: ReturnType<typeof call>,
	...vaults: string[]
) {
	const res = await answer;
	expect([res.statusCode, res.json()]).toEqual([
		409,
		{ code: 'O-LM', vaultIds: vaults.map(id) },
	]);
}
const removal = (by: Member, who: Member) =>
	call('DELETE', `orgs/${org}/members/${who.id}`, by.headers);

it('opens a shared vault and its entry for the second person, with real keys', async () => {
	const create = async (who: Member) => {
		const { record, key } = await createMembershipKey(
			who.userId,
			org,
			userKey
		);
		who.key = record.publicKey;
		await prisma.membershipKey.update({
			where: { memberId: who.id },
			data: record,
		});
		return key;
	};
	const mia = await newMember('mia', org);
	const mine = await create(olga);
	await create(mia);

	const made = await createSharedVault('Marketing');
	const seal = (to: Member) =>
		wrapVaultKey(made.id, 1, made.raw, mine, to.key);
	const own = {
		...memberGrant(olga, olga, 'manage'),
		wrap: await seal(olga),
	};
	const { id: vaultId, name } = made;
	const res = await postVault(olga, '', [own], { id: vaultId, name });
	expect(res.statusCode).toBe(201);
	olga.epochs[vaultId] = res.json<{ epoch: string }>().epoch;
	const given = {
		...memberGrant(olga, mia, 'read'),
		wrap: await seal(mia),
	};
	const path = `vaults/${vaultId}/grants`;
	expect(await result(call('POST', path, olga.headers, given))).toBe(204);
	const content = {
		type: 'note',
		parentId: null,
		createdAt: 1,
		content: 'Hello',
	} as const;
	const itemId = randomId();
	const sent = await sealItem(vaultId, made.key, itemId, content);
	const change = { kind: 'item', id: itemId, revision: 0, t: null, ...sent };
	expect(await send(olga, change)).toMatchObject([{ ok: true }]);

	// Only from what the sync has for her
	const answer = await new Device(mia).page();
	const { key: record } = answer.orgs[0]!;
	const key = await openMembershipKey(mia.userId, org, record!, userKey);
	const vault = answer.vaults.find((v) => v.id === vaultId)!;
	const { from, version } = vault.shared!;
	expect(from).toBe(olga.key);
	const opened = await openVaultKey(
		vaultId,
		{ from, version, key: vault.key },
		key
	);
	expect(await openVaultName(vaultId, version, opened.key, vault.name)).toBe(
		'Marketing'
	);
	const [entry] = vault.items;
	expect(entry!.kv).toBe(1);
	const { v, k, d } = entry!;
	const plain = await openItem(
		entry!.id,
		{ v, k: k!, d: d! },
		opened.key,
		entry!.kv
	);
	expect(plain).toMatchObject(content);

	// From now on without the sender
	const sealedAnew = await wrapVaultKey(
		vaultId,
		1,
		opened.raw,
		key,
		key.publicKey
	);
	const adopted = {
		...{ keyVersion: 1, from: mia.key, wrap: sealedAnew },
		proof: proof(),
	};
	expect(
		await result(call('PUT', `${path}/mine`, mia.headers, adopted))
	).toBe(204);
	const again = (await new Device(mia).page()).vaults.find(
		(v) => v.id === vaultId
	)!;
	expect(again.shared!.from).toBe(mia.key);
	await openVaultKey(
		vaultId,
		{ from: mia.key, version: 1, key: again.key },
		key
	);
});

describe('creating a vault', () => {
	it('is for every member with a membership key', async () => {
		const mia = await newMember('mia', org);
		const res = await postVault(mia, 'v');
		expect([res.statusCode, res.json()]).toEqual([
			201,
			{
				revision: expect.any(Number) as number,
				epoch: expect.any(String) as string,
			},
		]);
		expect(await vaultOf('v')).toMatchObject({
			organizationId: org,
			userId: null,
			key: null,
			keyVersion: 1,
			keyStale: false,
			exposedAt: null,
		});
		expect(await grantsOf('v')).toEqual(['mia manage']);
		expect(await logOf(org, 'vault.', 'grant.')).toEqual([
			{
				actorId: mia.userId,
				action: 'vault.create',
				data: { vaultId: id('v') },
			},
		]);

		await prisma.membershipKey.deleteMany();
		expect(await result(postVault(mia, 'w'))).toBe('409 M-NF');
		await prisma.member.update({
			where: { id: mia.id },
			data: { restingAt: new Date() },
		});
		expect(await result(postVault(mia, 'w'))).toBe('404 NF');
		const other = await newMember('eve', await newOrg('B'));
		expect(await result(postVault({ ...other, org }, 'w'))).toBe('404 NF');
	});

	it('needs exactly the own grant, in the right form', async () => {
		const mia = await newMember('mia', org);
		const own = memberGrant(olga, olga, 'manage');
		for (const grants of [
			[],
			[{ ...own, right: 'write' }],
			[{ ...own, granteeId: mia.id }],
			[{ ...own, from: mia.key }],
			[{ ...own, keyVersion: 2 }],
			[{ ...own, wrap: wrap(64) }],
			[{ ...own, more: 1 }],
			[{ ...own, proof: undefined }],
			[{ ...own, proof: proof('team') }],
			[own, own],
			[own, memberGrant(olga, mia, 'read')],
		])
			expect(
				await result(postVault(olga, 'v', grants)),
				JSON.stringify(grants)
			).toBe('400 V-IP');
		expect(await result(postVault(olga, 'v', [own], { id: 'v' }))).toBe(
			'400 V-IP'
		);
		expect(await result(postVault(olga, 'v', [own], { name: KEY }))).toBe(
			'400 V-IP'
		);
		const old = [{ ...own, keyId: 2 }];
		expect(await result(postVault(olga, 'v', old))).toBe('409 M-VER');
		expect(await prisma.vault.count({ where: { userId: null } })).toBe(0);
	});

	it('takes no id that is taken, whoever has it', async () => {
		const mia = await newMember('mia', org);
		await newVault(olga, 'v');
		expect(await result(postVault(mia, 'v'))).toBe('409 EX');
		expect(await result(postVault(mia, 'olga'))).toBe('409 EX');
	});

	it('takes a grant for the org only while managers see all vaults', async () => {
		const own = memberGrant(olga, olga, 'manage');
		const both = [own, orgGrant(olga)];
		expect(await result(postVault(olga, 'v', both))).toBe('409 O-VER');
		await addOrgKey(olga);
		const bad = (over: object) =>
			result(postVault(olga, 'v', [own, { ...orgGrant(olga), ...over }]));
		expect(await bad({ keyId: 2 })).toBe('409 O-VER');
		expect(await bad({ granteeId: await newOrg('B') })).toBe('400 V-IP');
		expect(await bad({ from: base64(32) })).toBe('400 V-IP');
		expect(await bad({ right: 'read' })).toBe('400 V-IP');
		expect(await bad({ proof: proof() })).toBe('400 V-IP');
		expect(await result(postVault(olga, 'v', both))).toBe(201);
		expect(await grantsOf('v')).toEqual(['olga manage', 'org manage']);
		expect(await setPolicy(olga, false)).toBe(204);
		expect(await result(postVault(olga, 'w', both))).toBe('409 O-VER');
		expect(await result(postVault(olga, 'w'))).toBe(201);
	});

	it('asks for the grant of the org if it does not come along', async () => {
		await addOrgKey(olga);
		expect(await result(postVault(olga, 'v'))).toBe(201);
		expect(await grantsOf('v')).toEqual(['olga manage']);
		expect(await prisma.keyRequest.findMany()).toMatchObject([
			{ kind: 'vault_org', vaultId: id('v') },
		]);
	});

	it('does not regard a plan, which only WireCloud has', async () => {
		const ownerKey = `o:${org}`;
		await prisma.planLimit.create({
			data: { ownerKey, planKey: 'p', limits: { vaults: 0 } },
		});
		expect(await result(postVault(olga, 'x'))).toBe(201);
	});

	it('stops at 200 living vaults, also of two at once', async () => {
		const mia = await newMember('mia', org);
		await prisma.vault.createMany({
			data: Array.from({ length: 200 }, (_, i) => ({
				id: id(`v${i}`),
				organizationId: org,
				// One is deleted
				name: i ? sealed() : null,
				epoch: id('e'),
			})),
		});
		expect(
			await queued(
				{ id: org },
				() => result(postVault(olga, 'x')),
				() => result(postVault(mia, 'y'))
			)
		).toEqual([201, '409 S-FL']);
	});
});

describe('rights', () => {
	/// Every route of a vault by the weakest right it needs.
	const routes = (who: Member, to: Member) => {
		const { headers } = who;
		const path = `vaults/${id('v')}/grants`;
		return [
			['read', () => call('GET', path, headers)],
			[
				'read',
				() =>
					call('PUT', `${path}/mine`, headers, {
						keyVersion: 1,
						from: who.key,
						wrap: wrap(48),
						proof: proof(),
					}),
			],
			[
				'manage',
				() => call('POST', path, headers, memberGrant(who, to, 'read')),
			],
			[
				'manage',
				() =>
					call('PATCH', `${path}/${to.id}`, headers, {
						right: 'write',
					}),
			],
			['manage', () => call('DELETE', `${path}/${to.id}`, headers)],
			// The own one
			['read', () => call('DELETE', `${path}/${who.id}`, headers)],
		] as const;
	};

	it.each(['read', 'write', 'manage'] as Right[])(
		'%s does what it may',
		async (right) => {
			await newVault(olga, 'v');
			const mia = await newMember('mia', org);
			const max = await newMember('max', org);
			await give(olga, 'v', mia, right);
			for (const [needed, run] of routes(mia, max)) {
				const answer = await result(run());
				if (needed === 'read' || right === 'manage')
					expect(answer, run.toString()).toBeTypeOf('number');
				else expect(answer, run.toString()).toBe('403 A-NATR');
			}
			expect(await grantsOf('v')).toEqual(['olga manage']);
		}
	);

	it('are none for others, who get the answer for an unknown vault', async () => {
		await newVault(olga, 'v');
		const mia = await newMember('mia', org);
		const eve = await newMember('eve', await newOrg('B'), 'owner');
		const all = async (who: Member) => {
			const answers: unknown[] = [];
			for (const [, run] of routes(who, olga)) {
				const res = await run();
				answers.push([res.statusCode, res.json()]);
			}
			return answers;
		};
		const nothing = Array(6).fill([404, { code: 'NF' }]);
		expect(await all(mia)).toEqual(nothing);
		expect(await all(eve)).toEqual(nothing);
		await give(olga, 'v', mia, 'manage');
		await prisma.member.update({
			where: { id: mia.id },
			data: { restingAt: new Date() },
		});
		expect(await all(mia)).toEqual(nothing);
		await prisma.vault.delete({ where: { id: id('v') } });
		expect(await all(eve)).toEqual(nothing);
		// A private vault has no grants, for its owner neither
		const path = `vaults/${id('olga')}/grants`;
		expect(await result(call('GET', path, olga.headers))).toBe('404 NF');
	});

	it('come from the org grant only with an own wrap of the org key', async () => {
		const adam = await newMember('adam', org, 'admin');
		await addOrgKey(olga);
		await newVault(olga, 'v', true);
		const path = `vaults/${id('v')}/grants`;
		expect(await result(call('GET', path, adam.headers))).toBe('404 NF');
		await giveOrgKey(olga, adam.id);
		expect(await result(call('GET', path, adam.headers))).toBe(200);
		expect(await share(adam, 'v', adam, 'read')).toBe(204);
		// The higher one counts
		const mia = await newMember('mia', org);
		expect(await share(adam, 'v', mia, 'read')).toBe(204);
		// An older org key, or no manager any more
		await prisma.vaultGrant.deleteMany({ where: { granteeId: adam.id } });
		await prisma.member.update({
			where: { id: adam.id },
			data: { role: 'member' },
		});
		expect(await result(call('GET', path, adam.headers))).toBe('404 NF');
		await prisma.member.update({
			where: { id: adam.id },
			data: { role: 'admin' },
		});
		await prisma.orgKey.updateMany({ data: { keyId: 2 } });
		expect(await result(call('GET', path, adam.headers))).toBe('404 NF');
	});

	it('need a session and, except for the list, a proof of it', async () => {
		await newVault(olga, 'v');
		const headers = bearerOf(await signIn('olga@example.com'));
		const answers = async (headers: Record<string, string>) => {
			const all: unknown[] = [];
			for (const [, run] of routes({ ...olga, headers }, olga))
				all.push(await result(run()));
			all.push(await result(postVault({ ...olga, headers }, 'w')));
			return all;
		};
		expect(await answers({})).toEqual(Array(7).fill('401 A-UA'));
		expect(await answers(headers)).toEqual([
			200,
			...Array<string>(6).fill('403 K-PR'),
		]);
	});
});

describe('sharing', () => {
	let mia: Member;
	beforeEach(async () => {
		await newVault(olga, 'v');
		mia = await newMember('mia', org);
	});

	it('gives one grant to each member, for the current keys', async () => {
		const refused = (over: object) => share(olga, 'v', mia, 'read', over);
		const toTeam = { granteeType: 'team', proof: proof('team') };
		expect(await refused(toTeam)).toBe('404 NF');
		for (const bad of [undefined, 'x', proofWith(17), wrap(48)]) {
			expect(await refused({ proof: bad })).toBe('400 V-IP');
			expect(await refused({ ...toTeam, proof: bad })).toBe('400 V-IP');
		}
		expect(await refused({ proof: toTeam.proof })).toBe('400 V-IP');
		expect(await refused({ ...toTeam, proof: proof() })).toBe('400 V-IP');
		expect(await refused(orgGrant(olga))).toBe('400 V-IP');
		expect(await refused({ right: 'all' })).toBe('400 V-IP');
		expect(await refused({ from: mia.key })).toBe('400 V-IP');
		expect(await refused({ wrap: wrap(47) })).toBe('400 V-IP');
		expect(await refused({ keyId: 2 })).toBe('409 M-VER');
		expect(await refused({ keyVersion: 2 })).toBe('409 V-VER');
		const eve = await newMember('eve', await newOrg('B'));
		expect(await refused({ granteeId: eve.id })).toBe('404 NF');
		expect(await refused({ granteeId: id('nobody') })).toBe('404 NF');
		expect(await grantsOf('v')).toEqual(['olga manage']);

		const before = await vaultOf('v');
		const sent = { wrap: wrap(48), proof: proof() };
		expect(await share(olga, 'v', mia, 'read', sent)).toBe(204);
		expect(
			await prisma.vaultGrant.findFirst({ where: { granteeId: mia.id } })
		).toEqual({
			vaultId: id('v'),
			granteeType: 'member',
			granteeId: mia.id,
			right: 'read',
			from: olga.key,
			...sent,
			keyVersion: 1,
		});
		const after = await vaultOf('v');
		expect(after.seq).toBe(before.seq + 1);
		expect(after.revision).toBeGreaterThan(before.revision);
		expect(await share(olga, 'v', mia, 'write')).toBe('409 G-EX');
		expect(await grantsOf('v')).toEqual(['mia read', 'olga manage']);

		await prisma.membershipKey.delete({ where: { memberId: mia.id } });
		await prisma.vaultGrant.deleteMany({ where: { granteeId: mia.id } });
		expect(await share(olga, 'v', mia, 'read')).toBe('409 M-VER');
	});

	it('is shown to everyone with access', async () => {
		await give(olga, 'v', mia, 'read');
		await addOrgKey(olga);
		const [request] = await prisma.keyRequest.findMany();
		const body = {
			keyId: 1,
			keyVersion: 1,
			from: olga.key,
			wrap: wrap(48),
		};
		const path = `key-requests/${request!.id}/fulfill`;
		expect(await result(call('POST', path, olga.headers, body))).toBe(204);
		// Left behind by an event of WireCloud
		await prisma.vaultGrant.create({
			data: {
				vaultId: id('v'),
				granteeType: 'member',
				granteeId: id('gone'),
				right: 'read',
				from: '',
				wrap: 'wrap',
				keyVersion: 1,
			},
		});
		const res = await call('GET', `vaults/${id('v')}/grants`, mia.headers);
		const grants = res.json<{ granteeType: string }[]>();
		expect(grants).toHaveLength(3);
		expect(grants).toEqual(
			expect.arrayContaining([
				{ granteeType: 'member', granteeId: olga.id, right: 'manage' },
				{ granteeType: 'member', granteeId: mia.id, right: 'read' },
				{ granteeType: 'org', granteeId: org, right: 'manage' },
			])
		);
	});

	it('changes a right, and logs and writes only what changes', async () => {
		await give(olga, 'v', mia, 'read');
		const { seq } = await vaultOf('v');
		expect(await setRight(olga, 'v', mia, 'read')).toBe(204);
		expect((await vaultOf('v')).seq).toBe(seq);
		expect(await setRight(olga, 'v', mia, 'write')).toBe(204);
		expect((await vaultOf('v')).seq).toBe(seq + 1);
		expect(await setRight(olga, 'v', mia, 'read')).toBe(204);
		// Not for a lowered right
		expect(await marked()).toEqual(marks([]));
		const max = await newMember('max', org);
		expect(await setRight(olga, 'v', max, 'read')).toBe('404 NF');
		expect(await withdraw(olga, 'v', max)).toBe('404 NF');
		expect(await withdraw(olga, 'v', mia)).toBe(204);
		const vaultId = id('v');
		const to = { vaultId, granteeType: 'member', granteeId: mia.id };
		expect(
			(await logOf(org, 'grant.')).map(({ action, data }) => [
				action,
				data,
			])
		).toEqual([
			['grant.give', { ...to, right: 'read' }],
			['grant.change', { ...to, from: 'read', to: 'write' }],
			['grant.change', { ...to, from: 'write', to: 'read' }],
			['grant.withdraw', to],
		]);
	});

	it('is adopted by who has the grant, for the current key', async () => {
		await give(olga, 'v', mia, 'read');
		const put = (who: Member, over: object = {}) =>
			result(
				call('PUT', `vaults/${id('v')}/grants/mine`, who.headers, {
					keyVersion: 1,
					from: who.key,
					wrap: wrap(48),
					proof: proof(),
					...over,
				})
			);
		expect(await put(mia, { from: olga.key })).toBe('400 V-IP');
		for (const bad of [undefined, 'x', proofWith(17), proof('team')])
			expect(await put(mia, { proof: bad })).toBe('400 V-IP');
		expect(await put(mia, { keyVersion: 2 })).toBe('409 V-VER');
		const own = { from: mia.key, wrap: wrap(48), proof: proof() };
		const { seq } = await vaultOf('v');
		expect(await put(mia, own)).toBe(204);
		expect((await vaultOf('v')).seq).toBe(seq + 1);
		const grants = await prisma.vaultGrant.findMany({ where: own });
		expect(grants.map((g) => [g.granteeId, g.right])).toEqual([
			[mia.id, 'read'],
		]);
		// Access through the org is no own grant
		await addOrgKey(olga);
		const adam = await newMember('adam', org, 'admin');
		await prisma.vaultGrant.create({
			data: {
				vaultId: id('v'),
				granteeType: 'org',
				granteeId: org,
				right: 'manage',
				from: olga.key,
				wrap: 'wrap',
				keyVersion: 1,
			},
		});
		await prisma.orgKeyGrant.create({
			data: {
				organizationId: org,
				keyId: 1,
				memberId: adam.id,
				from: olga.key,
				wrap: 'wrap',
			},
		});
		expect(await put(adam)).toBe('404 NF');
		expect(await withdraw(adam, 'v', adam)).toBe('404 NF');
	});
});

describe('the last one who can manage a vault', () => {
	let mia: Member;
	beforeEach(async () => {
		mia = await newMember('mia', org);
		await newVault(mia, 'v');
		await newVault(mia, 'w');
	});
	const grantOf = (who: Member, vault = 'v') =>
		`vaults/${id(vault)}/grants/${who.id}`;

	it('stays, however it would go', async () => {
		const max = await newMember('max', org);
		await give(mia, 'v', max, 'write');
		await refusedFor(call('DELETE', grantOf(mia), mia.headers), 'v');
		await refusedFor(
			call('PATCH', grantOf(mia), mia.headers, { right: 'write' }),
			'v'
		);
		await refusedFor(removal(mia, mia), 'v', 'w');
		await refusedFor(removal(olga, mia), 'v', 'w');
		expect(await setRight(mia, 'v', max, 'manage')).toBe(204);
		await refusedFor(removal(olga, mia), 'w');
		expect(await grantsOf('v')).toEqual(['max manage', 'mia manage']);
		expect(await marked()).toEqual(marks([]));
		expect(await prisma.member.count({ where: { id: mia.id } })).toBe(1);

		// One who rests counts, and a deleted vault needs nobody
		await prisma.member.update({
			where: { id: max.id },
			data: { restingAt: new Date() },
		});
		const { revision, seq } = await vaultOf('w');
		expect(await send(mia, removeVault('w', revision, seq))).toMatchObject([
			{ ok: true },
		]);
		expect(await removeMember(olga, mia)).toBe(204);
		expect(await grantsOf('v')).toEqual(['max manage']);
	});

	it('may go if the org can manage it, by who holds its key', async () => {
		const adam = await newMember('adam', org, 'admin');
		await addOrgKey(olga, adam);
		await prisma.vaultGrant.create({
			data: {
				vaultId: id('v'),
				granteeType: 'org',
				granteeId: org,
				right: 'manage',
				from: mia.key,
				wrap: 'wrap',
				keyVersion: 1,
			},
		});
		await refusedFor(removal(olga, mia), 'w');
		expect(await withdraw(mia, 'v', mia)).toBe(204);
		// Then the policy cannot take that away
		const policy = { adminsSeeAll: false };
		await refusedFor(
			call('PATCH', `orgs/${org}/policy`, olga.headers, policy),
			'v'
		);
		expect(await prisma.orgKey.findFirst()).toMatchObject({
			adminsSeeAll: true,
		});
		// Another one still holds the key
		expect(await setRole(olga, adam, 'member')).toBe(204);
		await give(olga, 'v', mia, 'manage');
		expect(await setPolicy(olga, false)).toBe(204);
		expect(await grantsOf('v')).toEqual(['mia manage']);
	});

	it('is not made up by an org key that nobody holds', async () => {
		await addOrgKey(olga);
		await prisma.vaultGrant.create({
			data: {
				vaultId: id('v'),
				granteeType: 'org',
				granteeId: org,
				right: 'manage',
				from: mia.key,
				wrap: 'wrap',
				keyVersion: 1,
			},
		});
		await prisma.orgKeyGrant.deleteMany();
		await refusedFor(call('DELETE', grantOf(mia), mia.headers), 'v');
	});

	it('is one of two who remove each other at once', async () => {
		await give(mia, 'v', olga, 'manage');
		await newVault(olga, 'x');
		await give(olga, 'x', mia, 'manage');
		expect(
			await queued(
				{ id: org },
				() => withdraw(olga, 'v', mia),
				() => withdraw(mia, 'v', olga)
			)
		).toEqual([204, '404 NF']);
		expect(await grantsOf('v')).toEqual(['olga manage']);
		expect(
			await queued(
				{ id: org },
				() => withdraw(olga, 'x', olga),
				() => withdraw(mia, 'x', mia)
			)
		).toEqual([204, '409 O-LM']);
		expect(await grantsOf('x')).toEqual(['mia manage']);
	});

	it('is one of two owners who remove each other at once', async () => {
		const oda = await newMember('oda', org, 'owner');
		await newVault(oda, 'x');
		await give(oda, 'x', olga, 'manage');
		expect(
			await queued(
				{ id: org },
				() => removeMember(olga, oda),
				() => removeMember(oda, olga)
			)
		).toEqual([204, '404 NF']);
		expect(await grantsOf('x')).toEqual(['olga manage']);
	});
});

describe('who loses access', () => {
	/// `adam` reads `a` by himself, `b` through the org and `c` by both.
	async function withAdam() {
		const adam = await newMember('adam', org, 'admin');
		await newVault(olga, 'a');
		await addOrgKey(olga, adam);
		await newVault(olga, 'b', true);
		await newVault(olga, 'c', true);
		await newVault(olga, 'd', true);
		await prisma.vaultGrant.deleteMany({
			where: { vaultId: id('d'), granteeType: 'org' },
		});
		await give(olga, 'a', adam, 'read');
		await give(olga, 'c', adam, 'read');
		return adam;
	}

	it.each(['removed', 'leaving', 'removed while resting'])(
		'leaves a stale key in all vaults they could read: %s',
		async (how) => {
			const adam = await withAdam();
			if (how === 'removed while resting')
				await prisma.member.update({
					where: { id: adam.id },
					data: { restingAt: new Date() },
				});
			const seqs = [(await vaultOf('a')).seq, (await vaultOf('d')).seq];
			const by = how === 'leaving' ? adam : olga;
			expect(await removeMember(by, adam)).toBe(204);
			expect(await marked()).toEqual(marks(['a', 'b', 'c']));
			expect(await grantsOf('a')).toEqual(['olga manage']);
			expect([
				(await vaultOf('a')).seq,
				(await vaultOf('d')).seq,
			]).toEqual([seqs[0]! + 1, seqs[1]]);
			expect(await logOf(org, 'grant.withdraw')).toHaveLength(2);
		}
	);

	it('counts what stays readable after a demotion or withdrawal', async () => {
		const adam = await withAdam();
		// Still through the org
		expect(await withdraw(olga, 'c', adam)).toBe(204);
		expect(await marked()).toEqual(marks([]));
		await give(olga, 'c', adam, 'write');
		const { seq } = await vaultOf('c');
		expect(await setRole(olga, adam, 'member')).toBe(204);
		expect(await marked()).toEqual(marks(['b']));
		// The way to it is another one, which a device has to learn
		expect((await vaultOf('c')).seq).toBe(seq + 1);
		expect(await withdraw(adam, 'a', adam)).toBe(204);
		expect(await marked()).toEqual(marks(['a', 'b']));
	});

	it('is never kept by a vault when the account is reset', async () => {
		const mia = await newMember('mia', org);
		const there = await join(mia, await newOrg('B'), 'owner');
		await newVault(mia, 'v');
		await newVault(there, 'w');
		await give(mia, 'v', olga, 'read');
		const path = 'keys/me';
		expect(await result(call('DELETE', path, mia.headers))).toBe(204);
		expect(await grantsOf('v')).toEqual(['olga read']);
		expect(await grantsOf('w')).toEqual([]);
		// They are still a member
		expect(await marked()).toEqual(marks(['v', 'w'], []));
		const names = await prisma.vault.findMany({ select: { id: true } });
		// The private one is gone
		expect(names.map((v) => v.id).sort()).toEqual(
			['olga', 'v', 'w'].map(id)
		);
	});

	it('and a reset at the same moment as a grant leaves none', async () => {
		const mia = await newMember('mia', org);
		await newVault(olga, 'v');
		expect(
			await queued(
				{ id: org },
				() => share(olga, 'v', mia, 'read'),
				() => result(call('DELETE', 'keys/me', mia.headers))
			)
		).toEqual([204, 204]);
		expect(await grantsOf('v')).toEqual(['olga manage']);
	});
});

describe('requests for the org', () => {
	interface Request {
		id: string;
		kind: string;
		vaultId?: string;
		memberId?: string;
		keyId: number;
	}
	const requestsFor = async (who: Member, after?: string) => {
		const query = after ? `?after=${after}` : '';
		const res = await call(
			'GET',
			`orgs/${org}/key-requests${query}`,
			who.headers
		);
		expect(res.statusCode).toBe(200);
		return res.json<Request[]>();
	};
	const fulfill = (who: Member, request: Request, over: object = {}) =>
		result(
			call('POST', `key-requests/${request.id}/fulfill`, who.headers, {
				keyId: 1,
				keyVersion: 1,
				from: who.key,
				wrap: wrap(48),
				...over,
			})
		);
	const asked = async () =>
		(await prisma.keyRequest.findMany({ where: { kind: 'vault_org' } }))
			.map((r) => r.vaultId)
			.sort();

	it('come with the org key and the policy, and go with it', async () => {
		await newVault(olga, 'v');
		await newVault(olga, 'w');
		const { revision, seq } = await vaultOf('w');
		await send(olga, removeVault('w', revision, seq));
		await addOrgKey(olga);
		expect(await asked()).toEqual([id('v')]);
		await newVault(olga, 'x', true);
		expect(await setPolicy(olga, false)).toBe(204);
		expect(await asked()).toEqual([]);
		expect(await grantsOf('x')).toEqual(['olga manage']);
		// The managers could read it, but none of them has left
		expect(await marked()).toEqual(marks(['x'], []));
		expect(await setPolicy(olga, true)).toBe(204);
		expect(await asked()).toEqual([id('v'), id('x')]);
		const left = await vaultOf('x');
		await send(olga, removeVault('x', left.revision, left.seq));
		expect(await asked()).toEqual([id('v')]);
	});

	it('are for who manages the vault, also without the org key', async () => {
		const [mia, max, adam] = [
			await newMember('mia', org),
			await newMember('max', org),
			await newMember('adam', org, 'admin'),
		];
		await newVault(mia, 'v');
		await give(mia, 'v', max, 'write');
		await addOrgKey(olga, adam);
		expect(await requestsFor(olga)).toEqual([]);
		expect(await requestsFor(max)).toEqual([]);
		const [request, ...others] = await requestsFor(mia);
		expect(others).toEqual([]);
		const { publicKey } = await prisma.orgKey.findFirstOrThrow();
		expect(request).toEqual({
			id: expect.any(String) as string,
			kind: 'vault_org',
			vaultId: id('v'),
			keyVersion: 1,
			keyId: 1,
			publicKey,
		});
		expect(await fulfill(olga, request!)).toBe('404 NF');
		expect(await fulfill(max, request!)).toBe('403 A-NATR');
		expect(await fulfill(mia, request!, { from: olga.key })).toBe(
			'400 V-IP'
		);
		expect(await fulfill(mia, request!, { wrap: wrap() })).toBe('400 V-IP');
		// The form of the other kind
		expect(
			await result(
				call(
					'POST',
					`key-requests/${request!.id}/fulfill`,
					mia.headers,
					{ keyId: 1, from: mia.key, wrap: wrap() }
				)
			)
		).toBe('400 V-IP');
		expect(await fulfill(mia, request!, { keyId: 2 })).toBe('409 O-VER');
		expect(await fulfill(mia, request!, { keyVersion: 2 })).toBe(
			'409 V-VER'
		);
		expect(await fulfill(mia, request!)).toBe(204);
		expect(await fulfill(mia, request!)).toBe('404 NF');
		expect(await grantsOf('v')).toEqual([
			'max write',
			'mia manage',
			'org manage',
		]);
		const { vaults } = await new Device(adam).page();
		expect(vaults.map((v) => v.id)).toEqual([id('adam'), id('v')]);
		expect((await logOf(org, 'grant.give')).at(-1)).toEqual({
			actorId: mia.userId,
			action: 'grant.give',
			data: {
				vaultId: id('v'),
				granteeType: 'org',
				granteeId: org,
				right: 'manage',
			},
		});
	});

	it('come in pages of 50, both kinds together', async () => {
		await newVault(olga, 'v');
		await addOrgKey(olga);
		for (let i = 0; i < 60; i++) {
			const vaultId = id(`v${i}`);
			await prisma.vault.create({
				data: {
					id: vaultId,
					organizationId: org,
					name: sealed(),
					epoch: id('e'),
					grants: {
						create: {
							granteeType: 'member',
							granteeId: olga.id,
							right: 'manage',
							from: olga.key,
							wrap: 'wrap',
							keyVersion: 1,
						},
					},
				},
			});
			await prisma.keyRequest.create({
				data: {
					kind: 'vault_org',
					organizationId: org,
					vaultId,
					keyId: 1,
				},
			});
		}
		const adam = await newMember('adam', org, 'admin');
		await prisma.keyRequest.create({
			data: {
				kind: 'org_key',
				organizationId: org,
				memberId: adam.id,
				keyId: 1,
			},
		});
		const first = await requestsFor(olga);
		const rest = await requestsFor(olga, first.at(-1)!.id);
		expect([first.length, rest.length]).toEqual([50, 12]);
		const all = [...first, ...rest];
		expect(new Set(all.map((r) => r.vaultId ?? r.memberId)).size).toBe(62);
		expect(await requestsFor(olga, all.at(-1)!.id)).toEqual([]);
		const bad = `orgs/${org}/key-requests?after=x`;
		expect(await result(call('GET', bad, olga.headers))).toBe('400 V-IP');
		const { orgs } = await new Device(olga).page();
		expect(orgs[0]!.requests).toBe(62);
	});
});

describe('at the same moment', () => {
	it('a vault is deleted or shared, not both', async () => {
		const mia = await newMember('mia', org);
		const max = await newMember('max', org);
		for (const name of ['v', 'w']) {
			await newVault(olga, name);
			await give(olga, name, mia, 'manage');
		}
		const remove = async (name: string) => {
			const { revision, seq } = await vaultOf(name);
			return async () => {
				const change = removeVault(name, revision, seq);
				const [answer] = await send(olga, change);
				return answer!.ok ? 204 : answer!.code;
			};
		};
		expect(
			await queued({ id: org }, await remove('v'), () =>
				share(mia, 'v', max, 'read')
			)
		).toEqual([204, '404 NF']);
		expect(await grantsOf('v')).toEqual(['mia manage', 'olga manage']);
		// The other way round there is something the person has not seen
		expect(
			await queued(
				{ id: org },
				() => share(mia, 'w', max, 'read'),
				await remove('w')
			)
		).toEqual([204, 'S-CF']);
	});

	it('one person gets one grant from two managers', async () => {
		const mia = await newMember('mia', org);
		const max = await newMember('max', org);
		await newVault(olga, 'v');
		await give(olga, 'v', mia, 'manage');
		expect(
			await queued(
				{ id: org },
				() => share(olga, 'v', max, 'read'),
				() => share(mia, 'v', max, 'write')
			)
		).toEqual([204, '409 G-EX']);
		expect(await grantsOf('v')).toContain('max read');
	});

	it('nobody shares any more after losing the right', async () => {
		const mia = await newMember('mia', org);
		const max = await newMember('max', org);
		await newVault(olga, 'v');
		for (const end of [
			() => setRight(olga, 'v', mia, 'write'),
			() => withdraw(olga, 'v', mia),
			() => removeMember(olga, mia),
		]) {
			await prisma.vaultGrant.deleteMany({
				where: { granteeId: mia.id },
			});
			await give(olga, 'v', mia, 'manage');
			const [first, second] = await queued({ id: org }, end, () =>
				share(mia, 'v', max, 'read')
			);
			expect(first).toBe(204);
			expect(second).toMatch(/A-NATR|NF/);
		}
		expect(await grantsOf('v')).toEqual(['olga manage']);
	});

	it('nobody who is removed gets a grant', async () => {
		const mia = await newMember('mia', org);
		const max = await newMember('max', org);
		await newVault(max, 'v');
		expect(
			await queued(
				{ id: org },
				() => removeMember(olga, mia),
				() => share(max, 'v', mia, 'read')
			)
		).toEqual([204, '404 NF']);
		expect(await grantsOf('v')).toEqual(['max manage']);
	});
});

describe('deleting the organisation', () => {
	const remove = () => result(call('DELETE', `orgs/${org}`, olga.headers));

	it('needs all vaults deleted that somebody could open', async () => {
		const mia = await newMember('mia', org);
		await newVault(mia, 'v');
		expect(await remove()).toBe('409 O-VE');
		expect(await prisma.organization.count()).toBe(1);
		const { revision, seq } = await vaultOf('v');
		await send(mia, removeVault('v', revision, seq));
		// One that nobody can open goes along
		await newVault(mia, 'w');
		expect(await result(call('DELETE', 'keys/me', mia.headers))).toBe(204);
		expect(await remove()).toBe(204);
		expect(await prisma.vault.findMany({ select: { id: true } })).toEqual([
			{ id: id('olga') },
		]);
		expect(await prisma.vaultGrant.count()).toBe(0);
	});

	it('loses no vault that is made at the same moment', async () => {
		const mia = await newMember('mia', org);
		expect(
			await queued({ id: org }, () => result(postVault(mia, 'v')), remove)
		).toEqual([201, '409 O-VE']);
	});

	it('waits for who writes into a vault, and the other way round', async () => {
		const mia = await newMember('mia', org);
		await newVault(mia, 'v');
		const { epochs } = mia;
		await prisma.vaultGrant.deleteMany();
		const write = async () => {
			const change = removeVault('v', 1, 1);
			const res = await post(
				'changes',
				{ epochs, changes: [change] },
				mia.headers
			);
			return res.json<{ results: { code: string }[] }>().results[0]!.code;
		};
		expect(await queued({ id: org }, remove, write)).toEqual([204, 'NF']);
	});
});

it('names the vaults of an answer with a proof in another organisation', async () => {
	// One person, two memberships, each with a key of its own
	const there = await join(olga, await newOrg('B'), 'member');
	await prove(olga.headers);
	await newVault(olga, 'v');
	await newVault(there, 'w');
	expect(await share({ ...olga, key: there.key }, 'v', olga, 'read')).toBe(
		'400 V-IP'
	);
	const answer: SyncAnswer = await new Device(olga).page();
	expect(
		answer.vaults
			.filter((v) => v.shared)
			.map((v) => [v.id, v.shared!.org, v.shared!.from])
	).toEqual([
		[id('v'), org, olga.key],
		[id('w'), there.org, there.key],
	]);
});
