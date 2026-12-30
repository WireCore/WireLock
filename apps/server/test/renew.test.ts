import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import {
	createMembershipKey,
	createOrgKey,
	createSharedVault,
	createTeamKey,
	openItem,
	openMembershipKey,
	openOrgKey,
	openTeamKey,
	openVaultKey,
	openVaultName,
	openVouch,
	randomId,
	rewrapItemKey,
	sealItem,
	sealVaultName,
	vouch,
	wrapOrgKey,
	wrapTeamKey,
	wrapVaultKey,
	type KeyPair,
} from '@wirelock/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import prisma from '../src/database.js';
import { buildApp } from '../src/server.js';
import type { ItemDto } from '../src/services/ChangeService.js';
import type { OrgDto } from '../src/services/SyncService.js';
import { dump, resetDb } from './helpers/db.js';
import { blocked, queued, queuedAt, whileLocked } from './helpers/locks.js';
import {
	addOrgKey,
	addToTeam,
	base64,
	call,
	give,
	giveOrgKey,
	giveTeamKey,
	join,
	logOf,
	newMember,
	newOrg,
	newTeam,
	newVault,
	orgGrant,
	postTeam,
	postVault,
	proof,
	proofWith,
	memberGrant,
	removeFromTeam,
	removeMember,
	result,
	setPolicy,
	setRole,
	share,
	shareTeam,
	teamGrant,
	userKey,
	vaultOf,
	withdraw,
	wrap,
	type Member,
} from './helpers/orgs.js';
import {
	Device,
	id,
	item,
	remove,
	sealed,
	send,
	setClock,
} from './helpers/sync.js';

afterEach(() => void vi.useRealTimers());

let org: string;
let olga: Member;
let adam: Member;
let mia: Member;
beforeEach(async () => {
	await resetDb();
	org = await newOrg();
	olga = await newMember('olga', org, 'owner');
	adam = await newMember('adam', org, 'admin');
	mia = await newMember('mia', org);
});

const rest = (who: Member) =>
	prisma.member.update({
		where: { id: who.id },
		data: { restingAt: new Date() },
	});
const short = (name: string) => name.replace(/-+$/, '');
const codeOf = async (who: Member, ...changes: object[]) =>
	(await send(who, ...changes)).map((r) => (r.ok ? 'ok' : r.code));

const membershipKeyOf = (who: Member) =>
	prisma.membershipKey.findUniqueOrThrow({ where: { memberId: who.id } });
const teamKeyOf = (name: string) =>
	prisma.teamKey.findUniqueOrThrow({ where: { teamId: id(name) } });
const orgKeyOf = () =>
	prisma.orgKey.findUniqueOrThrow({ where: { organizationId: org } });

// What a client sends, for exactly those that the test names. The ids of their keys are
// the current ones.
const forTeams = (from: string, names: string[]) =>
	Promise.all(
		names.map(async (name) => ({
			teamId: id(name),
			keyId: (await teamKeyOf(name)).keyId,
			from,
			wrap: wrap(),
		}))
	);
const forVaults = (from: string, names: string[]) =>
	Promise.all(
		names.map(async (name) => ({
			vaultId: id(name),
			keyVersion: (await vaultOf(name)).keyVersion,
			from,
			wrap: wrap(48),
		}))
	);
const forMembers = <T extends object>(who: Member[], sent: () => T) =>
	Promise.all(
		who.map(async (member) => ({
			memberId: member.id,
			keyId: (await membershipKeyOf(member)).keyId,
			...sent(),
		}))
	);
const vouchesFor = (who: Member[]) =>
	forMembers(who, () => ({ wrap: wrap(48) }));

type Over = Record<string, unknown>;

async function membershipBody(
	who: Member,
	holds: { org?: boolean; teams?: string[]; vaults?: string[] },
	others: Member[]
) {
	const { keyId, pinsRevision } = await membershipKeyOf(who);
	const publicKey = base64(32);
	const sent = { from: publicKey, wrap: wrap() };
	return {
		keyId: keyId + 1,
		publicKey,
		wrap: wrap(),
		pinsRevision,
		pins: wrap(),
		...(holds.org && {
			org: { keyId: (await orgKeyOf()).keyId, ...sent },
		}),
		teams: await forTeams(publicKey, holds.teams ?? []),
		vaults: (await forVaults(publicKey, holds.vaults ?? [])).map((one) => ({
			...one,
			proof: proof(),
		})),
		vouches: await vouchesFor(others),
	};
}
async function postMembership(who: Member, body: Over) {
	const path = `orgs/${who.org}/membership-key/renew`;
	const answer = await result(call('POST', path, who.headers, body));
	if (answer === 204) who.key = body.publicKey as string;
	return answer;
}

async function orgBody(
	by: Member,
	managers: Member[],
	others: Member[],
	{ teams = [], vaults = [] }: { teams?: string[]; vaults?: string[] } = {}
) {
	const sent = () => ({ from: by.key, wrap: wrap() });
	// Only then it can be renewed.
	await prisma.orgKey.updateMany({ data: { stale: true } });
	return {
		keyId: (await orgKeyOf()).keyId + 1,
		publicKey: base64(32),
		grants: await forMembers(managers, sent),
		teams: await forTeams(by.key, teams),
		vaults: await forVaults(by.key, vaults),
		vouches: await vouchesFor(others),
	};
}
const postOrg = (by: Member, body: object) =>
	result(call('POST', `orgs/${org}/keys/renew`, by.headers, body));

async function granteeOf(by: Member, to: Member | string, length: number) {
	const sent = { from: by.key, wrap: wrap(length) };
	const proven = (type: 'member' | 'team') =>
		length === 48 && { proof: proof(type) };
	if (to === 'org') {
		const { keyId } = await orgKeyOf();
		return { granteeType: 'org', granteeId: org, keyId, ...sent };
	}
	if (typeof to === 'string') {
		const { keyId } = await teamKeyOf(to);
		return {
			...{ granteeType: 'team', granteeId: id(to), keyId, ...sent },
			...proven('team'),
		};
	}
	const { keyId } = await membershipKeyOf(to);
	return {
		...{ granteeType: 'member', granteeId: to.id, keyId, ...sent },
		...proven('member'),
	};
}
const grantsFor = (by: Member, to: (Member | string)[], length: number) =>
	Promise.all(to.map((one) => granteeOf(by, one, length)));

const teamBody = async (
	by: Member,
	team: string,
	to: (Member | 'org')[],
	vaults: string[] = []
) => ({
	keyId: (await teamKeyOf(team)).keyId + 1,
	publicKey: base64(32),
	grants: await grantsFor(by, to, 64),
	vaults: await forVaults(by.key, vaults),
});
const postTeamKey = (by: Member, team: string, body: object) =>
	result(call('POST', `teams/${id(team)}/keys/renew`, by.headers, body));

/// `to`: members, names of teams, and `org`. `items`: with new keys called `new`
async function vaultBody(
	by: Member,
	vault: string,
	to: (Member | string)[],
	items: string[] = []
) {
	const { epoch, seq, keyVersion } = await vaultOf(vault);
	return {
		epoch,
		seq,
		version: keyVersion + 1,
		name: sealed('renewed'),
		lineage: sealed('lineage'),
		grants: await grantsFor(by, to, 48),
		items: items.map((name) => ({ id: id(name), k: sealed('new') })),
	};
}
const postRenewal = (by: Member, vault: string, body: object) =>
	result(call('POST', `vaults/${id(vault)}/renew`, by.headers, body));
const renewVault = async (
	by: Member,
	vault: string,
	to: (Member | string)[],
	items: string[] = []
) => postRenewal(by, vault, await vaultBody(by, vault, to, items));

interface Vouch {
	id: string;
	subject: string;
	keyId: number;
	from: string;
	wrap: string;
}
async function vouchesOf(who: Member) {
	const res = await call('GET', `orgs/${who.org}/vouches`, who.headers);
	expect(res.statusCode).toBe(200);
	return res.json<Vouch[]>();
}
const dropVouch = (who: Member, { id }: { id: string }) =>
	result(call('DELETE', `orgs/${who.org}/vouches/${id}`, who.headers));
async function readVouches(...who: Member[]) {
	for (const member of who)
		for (const found of await vouchesOf(member))
			expect(await dropVouch(member, found)).toBe(204);
}
const orgOf = async (who: Member): Promise<OrgDto> =>
	(await new Device(who).page()).orgs[0]!;

/// What is stale, by name.
async function stale() {
	const where = { stale: true };
	const vaults = await prisma.vault.findMany({
		where: { keyStale: true },
		orderBy: { id: 'asc' },
	});
	const teams = await prisma.teamKey.findMany({
		where,
		orderBy: { teamId: 'asc' },
	});
	return {
		org: (await prisma.orgKey.count({ where })) > 0,
		teams: teams.map((t) => short(t.teamId)),
		vaults: vaults.map((v) => short(v.id)),
	};
}

/// Every way that `list` can be another one than the current one, each `R-SET`, and
/// nothing is stored.
async function refusesOtherSets<T extends object>(
	body: Over,
	list: string,
	foreign: object,
	post: (body: Over) => Promise<unknown>
) {
	const [first, ...others] = body[list] as T[];
	expect(first).toBeDefined();
	const version = 'keyVersion' in first! ? 'keyVersion' : 'keyId';
	const before = await dump();
	const sets = {
		missing: others,
		twice: [first, first, ...others],
		surplus: [first, ...others, { ...first, ...foreign }],
		foreign: [{ ...first, ...foreign }, ...others],
		outdated: [{ ...first, [version]: 9 }, ...others],
	};
	for (const [name, set] of Object.entries(sets))
		expect([list, name, await post({ ...body, [list]: set })]).toEqual([
			list,
			name,
			'409 R-SET',
		]);
	expect(await dump()).toBe(before);
}

describe('the routes', () => {
	it('need a session, a proof and access', async () => {
		await addOrgKey(olga);
		await newTeam(olga, 't', [], true);
		await newVault(olga, 'v', true);
		const eve = await newMember('eve', await newOrg('B'), 'owner');
		const some = randomId();
		const routes = [
			[
				'POST',
				`orgs/${org}/membership-key/renew`,
				await membershipBody(
					olga,
					{ org: true, teams: ['t'], vaults: ['v'] },
					[adam, mia]
				),
			],
			[
				'POST',
				`orgs/${org}/keys/renew`,
				await orgBody(olga, [olga, adam], [adam, mia], {
					teams: ['t'],
					vaults: ['v'],
				}),
			],
			[
				'POST',
				`teams/${id('t')}/keys/renew`,
				await teamBody(olga, 't', [olga, 'org']),
			],
			[
				'POST',
				`vaults/${id('v')}/renew`,
				await vaultBody(olga, 'v', [olga, 'org']),
			],
			['GET', `orgs/${org}/membership-key/renew`, undefined],
			['GET', `orgs/${org}/keys/renew`, undefined],
			['GET', `teams/${id('t')}/keys/renew`, undefined],
			['GET', `vaults/${id('v')}/renew`, undefined],
			['DELETE', `vaults/${id('v')}/exposure`, { exposedAt: 1 }],
			['GET', `orgs/${org}/vouches`, undefined],
			['DELETE', `orgs/${org}/vouches/${some}`, undefined],
		] as const;
		const before = await dump();
		for (const [method, path, body] of routes) {
			expect(await result(call(method, path, {}, body))).toBe('401 A-UA');
			const answer = await result(call(method, path, eve.headers, body));
			expect([path, answer]).toEqual([path, '404 NF']);
		}
		expect(await dump()).toBe(before);
		await prisma.sessionKeyProof.deleteMany();
		for (const [method, path, body] of routes) {
			const answer = await result(call(method, path, olga.headers, body));
			expect([path, answer]).toEqual([path, '403 K-PR']);
		}
	});
});

describe('renewing the membership key', () => {
	const holds = { org: true, teams: ['own'], vaults: ['direct'] };

	it('makes the own wraps anew, and what the old key knew is stale', async () => {
		// `newTeam` without the wrap for the org is only possible before the org key
		await newTeam(adam, 'own', [mia]);
		await newTeam(olga, 'other');
		await addOrgKey(adam, olga);
		await prisma.keyRequest.deleteMany({ where: { kind: 'team_org' } });
		await newTeam(olga, 'byorg', [mia], true);
		await newVault(adam, 'direct', true);
		await newVault(olga, 'all', true);
		// Beyond the reach of `adam`
		await newVault(mia, 'far', true);
		await prisma.vaultGrant.deleteMany({
			where: { vaultId: id('far'), granteeType: 'org' },
		});
		// He made this one and has no access any more
		await newVault(adam, 'left', true);
		await prisma.vaultGrant.deleteMany({
			where: { vaultId: id('left'), granteeType: 'org' },
		});
		await give(adam, 'left', mia, 'manage');
		expect(await withdraw(adam, 'left', adam)).toBe(204);
		await prisma.vault.updateMany({
			data: { keyStale: false, exposedAt: null },
		});
		await rest(mia);

		const old = adam.key;
		const wraps = async () => ({
			org: await prisma.orgKeyGrant.findMany(),
			teams: await prisma.teamKeyGrant.findMany(),
			vaults: await prisma.vaultGrant.findMany(),
		});
		const before = await wraps();
		const seqs = async () =>
			Object.fromEntries(
				(
					await prisma.vault.findMany({
						where: { organizationId: org },
					})
				).map((v) => [short(v.id), v.seq + v.revision])
			);
		const counted = await seqs();
		const body = await membershipBody(adam, holds, [olga, mia]);
		expect(await postMembership(adam, body)).toBe(204);

		expect(await membershipKeyOf(adam)).toEqual({
			memberId: adam.id,
			keyId: 2,
			publicKey: body.publicKey,
			wrap: body.wrap,
			pins: body.pins,
			pinsRevision: expect.any(Number) as number,
			stale: false,
			userKeyId: 1,
			releasedBy: null,
			recoveryWrap: null,
			recoveryOrgKeyId: null,
			escrowed: false,
		});
		expect((await orgOf(adam)).nextKeyId).toBe(3);
		// Only his own are others, and they keep their right
		const after = await wraps();
		const mine = (g: { granteeId?: string; memberId?: string }) =>
			(g.granteeId ?? g.memberId) === adam.id;
		for (const kind of ['org', 'teams', 'vaults'] as const) {
			expect(after[kind].filter((g) => !mine(g))).toEqual(
				before[kind].filter((g) => !mine(g))
			);
			expect(after[kind].filter(mine).map((g) => g.from)).toEqual([
				adam.key,
			]);
		}
		expect(after.vaults.find(mine)).toMatchObject({
			right: 'manage',
			wrap: body.vaults[0]!.wrap,
		});
		expect(after.org.find(mine)!.wrap).toBe(body.org!.wrap);
		expect(after.teams.find(mine)!.wrap).toBe(body.teams[0]!.wrap);

		// `far` and `other` have nothing to do with him
		expect(await stale()).toEqual({
			org: true,
			teams: ['byorg', 'own'],
			vaults: ['all', 'direct', 'left'],
		});
		expect(await prisma.vault.count({ where: { exposedAt: null } })).toBe(
			await prisma.vault.count()
		);
		const now = await seqs();
		expect(
			Object.keys(now)
				.filter((name) => now[name] !== counted[name])
				.sort()
		).toEqual(['all', 'direct', 'left']);

		// From the old key, which the others have pinned
		const [first, ...more] = await vouchesOf(olga);
		expect(more).toEqual([]);
		expect(first).toEqual({
			id: expect.any(String) as string,
			subject: adam.id,
			keyId: 2,
			from: old,
			wrap: body.vouches[0]!.wrap,
		});
		expect(
			await prisma.keyVouch.count({ where: { recipientId: mia.id } })
		).toBe(1);
		expect((await logOf(org, 'member.renew')).at(-1)).toEqual({
			actorId: adam.userId,
			action: 'member.renew',
			data: { memberId: adam.id, keyId: 2 },
		});
	});

	async function withAll() {
		await newTeam(adam, 'own');
		await newTeam(olga, 'other');
		await addOrgKey(adam);
		await newVault(adam, 'direct', true);
		await newVault(olga, 'far', true);
		return membershipBody(adam, holds, [olga, mia]);
	}

	// Each for another account: ten are an hour's worth
	it.each(['teams', 'vaults', 'vouches'])(
		'takes exactly the %s there are',
		async (list) => {
			const body = await withAll();
			const foreign = {
				teamId: id('other'),
				vaultId: id('far'),
				// Not for oneself
				memberId: adam.id,
			};
			const [one] = body[list as 'teams' | 'vaults' | 'vouches'];
			const other = Object.entries(foreign).filter(
				([key]) => key in one!
			);
			await refusesOtherSets(
				body,
				list,
				Object.fromEntries(other),
				(sent) => postMembership(adam, sent)
			);
			expect(await postMembership(adam, body)).toBe(204);
		}
	);

	it('takes the wrap of the org key exactly from who holds it', async () => {
		const body = await withAll();
		const post = (sent: Over) => postMembership(adam, sent);
		const { org: own, ...without } = body;
		expect(await post(without)).toBe('409 R-SET');
		expect(await post({ ...body, org: { ...own, keyId: 2 } })).toBe(
			'409 R-SET'
		);
		const minimal = await membershipBody(mia, { org: true }, [olga, adam]);
		expect(await postMembership(mia, minimal)).toBe('409 R-SET');
		expect(await post(body)).toBe(204);
	});

	it('is based on the current key and pins, and comes from the new key', async () => {
		await newVault(mia, 'v');
		const body = await membershipBody(mia, { vaults: ['v'] }, [olga, adam]);
		const post = (over: Over) => postMembership(mia, { ...body, ...over });
		const before = await dump();
		for (const keyId of [1, 3])
			expect(await post({ keyId })).toBe('409 R-VER');
		expect(await post({ pinsRevision: 5 })).toBe('409 S-CF');
		expect(await post({ publicKey: mia.key })).toBe('400 V-IP');
		const [grant] = body.vaults;
		expect(await post({ vaults: [{ ...grant, from: mia.key }] })).toBe(
			'400 V-IP'
		);
		expect(await dump()).toBe(before);
		expect(await post({})).toBe(204);
		// The answer got lost
		expect(await post({})).toBe('409 R-VER');
		await prisma.membershipKey.delete({ where: { memberId: mia.id } });
		expect(await post({})).toBe('409 M-NF');
	});

	it('works with a stale key, which only its owner hears of', async () => {
		await prisma.membershipKey.update({
			where: { memberId: mia.id },
			data: { stale: true },
		});
		expect((await orgOf(mia)).key).toMatchObject({ stale: true });
		const res = await call('GET', `orgs/${org}/members`, olga.headers);
		expect(res.body).not.toContain('stale');
		const body = await membershipBody(mia, {}, [olga, adam]);
		expect(await postMembership(mia, body)).toBe(204);
		expect((await orgOf(mia)).key).toMatchObject({ stale: false });
	});

	it('waits until the vouches for the old key are read', async () => {
		const first = await membershipBody(olga, {}, [adam, mia]);
		expect(await postMembership(olga, first)).toBe(204);
		const body = await membershipBody(mia, {}, [olga, adam]);
		expect(await postMembership(mia, body)).toBe('409 R-ORD');
		await readVouches(mia);
		expect(await postMembership(mia, body)).toBe(204);
	});

	it('is possible ten times an hour for each account and organisation', async () => {
		const body = await membershipBody(mia, {}, [olga, adam]);
		for (let i = 0; i < 10; i++)
			expect(await postMembership(mia, { ...body, keyId: 9 })).toBe(
				'409 R-VER'
			);
		const path = `orgs/${org}/membership-key/renew`;
		const res = await call('POST', path, mia.headers, body);
		expect([res.statusCode, res.json()]).toEqual([429, { code: 'RL' }]);
		expect(Number(res.headers['retry-after'])).toBeGreaterThan(3_000);
		// To look is no renewal, and others go on
		expect(await result(call('GET', path, mia.headers))).toBe(200);
		const his = await membershipBody(adam, {}, [olga, mia]);
		expect(await postMembership(adam, his)).toBe(204);
		// So does the same person in another organisation
		const there = await join(mia, await newOrg('B'));
		const other = await membershipBody(there, {}, []);
		expect(await postMembership(there, other)).toBe(204);
		// For the database it is the same id
		const same = `orgs/${org.toUpperCase()}/membership-key/renew`;
		expect(await result(call('POST', same, mia.headers, body))).toBe(
			'429 RL'
		);
	});
});

describe('renewing the org key', () => {
	it('reaches all managers, team keys, vaults and pins', async () => {
		await newTeam(olga, 'before');
		await addOrgKey(olga);
		await newTeam(olga, 't', [mia], true);
		await newVault(olga, 'v', true);
		await newVault(mia, 'w', true);
		await newVault(mia, 'gone', true);
		await prisma.vault.update({
			where: { id: id('gone') },
			data: { name: null },
		});
		await prisma.orgKey.updateMany({ data: { stale: true } });
		await rest(adam);
		const { seq } = await vaultOf('w');
		const old = await orgKeyOf();
		const body = await orgBody(olga, [olga, adam], [adam, mia], {
			teams: ['t'],
			vaults: ['v', 'w'],
		});
		expect(await postOrg(olga, body)).toBe(204);
		expect(await orgKeyOf()).toEqual({
			organizationId: org,
			keyId: 2,
			publicKey: body.publicKey,
			stale: false,
			adminsSeeAll: true,
			recovery: false,
		});
		const grants = await prisma.orgKeyGrant.findMany();
		expect(grants.map((g) => [g.memberId, g.keyId]).sort()).toEqual(
			[
				[olga.id, 2],
				[adam.id, 2],
			].sort()
		);
		const ofOrg = { where: { granteeType: 'org' } };
		expect(await prisma.teamKeyGrant.findMany(ofOrg)).toMatchObject([
			{ teamId: id('t'), keyId: 1, wrap: body.teams[0]!.wrap },
		]);
		const living = { ...ofOrg.where, vault: { name: { not: null } } };
		expect(
			(
				await prisma.vaultGrant.findMany({
					where: living,
					orderBy: { vaultId: 'asc' },
				})
			).map((g) => [g.right, g.wrap])
		).toEqual(body.vaults.map((v) => ['manage', v.wrap]));
		// `adam` waited for the old key, `before` for a wrap of the org
		const requests = await prisma.keyRequest.findMany();
		expect(requests.map((r) => [r.kind, r.teamId, r.keyId])).toEqual([
			['team_org', id('before'), 2],
		]);
		expect((await vaultOf('w')).seq).toBeGreaterThan(seq);
		// Whoever renews it, only the old org key counts for the others
		expect(await vouchesOf(mia)).toMatchObject([
			{ subject: 'org', keyId: 2, from: old.publicKey },
		]);
		expect(await vouchesOf(olga)).toEqual([]);

		// Whoever only waited for it now reaches the vaults
		await prisma.member.update({
			where: { id: adam.id },
			data: { restingAt: null },
		});
		const { vaults } = await new Device(adam).page();
		expect(
			vaults.flatMap((v) =>
				v.shared ? [[short(v.id), v.shared.via]] : []
			)
		).toEqual([
			['v', 'org'],
			['w', 'org'],
		]);
		expect((await logOf(org, 'orgkey.renew'))[0]!.data).toEqual({
			keyId: 2,
		});
	});

	it('takes exactly the current recipients', async () => {
		await addOrgKey(olga);
		await newTeam(olga, 't', [], true);
		await newTeam(olga, 'u', [], true);
		await newVault(olga, 'v', true);
		await prisma.teamKeyGrant.deleteMany({
			where: { teamId: id('u'), granteeType: 'org' },
		});
		const body = await orgBody(olga, [olga, adam], [adam, mia], {
			teams: ['t'],
			vaults: ['v'],
		});
		const post = (sent: Over) => postOrg(olga, sent);
		await refusesOtherSets(body, 'grants', { memberId: mia.id }, post);
		await refusesOtherSets(body, 'teams', { teamId: id('u') }, post);
		await refusesOtherSets(body, 'vaults', { vaultId: id('olga') }, post);
		await refusesOtherSets(body, 'vouches', { memberId: olga.id }, post);
		expect(await post(body)).toBe(204);
	});

	it('is for who holds the key, with a membership key that is not stale', async () => {
		await addOrgKey(olga);
		const body = await orgBody(olga, [olga, adam], [adam, mia]);
		const his = await orgBody(adam, [olga, adam], [olga, mia]);
		expect(await postOrg(adam, his)).toBe('403 A-NATR');
		expect(await postOrg(mia, his)).toBe('403 A-NATR');
		for (const keyId of [1, 3])
			expect(await postOrg(olga, { ...body, keyId })).toBe('409 R-VER');
		const [first, second] = body.grants;
		const foreign = [first, { ...second, from: adam.key }];
		expect(await postOrg(olga, { ...body, grants: foreign })).toBe(
			'400 V-IP'
		);
		const mark = (who: Member, stale: boolean) =>
			prisma.membershipKey.update({
				where: { memberId: who.id },
				data: { stale },
			});
		const { publicKey } = await orgKeyOf();
		expect(await postOrg(olga, { ...body, publicKey })).toBe('400 V-IP');
		await mark(olga, true);
		expect(await postOrg(olga, body)).toBe('409 R-ORD');
		await mark(olga, false);
		// Somebody else's does not stop it
		await mark(adam, true);
		expect(await postOrg(olga, body)).toBe(204);
	});

	it('is one, also if two managers do it at once', async () => {
		await addOrgKey(olga, adam);
		const first = await orgBody(olga, [olga, adam], [adam, mia]);
		const second = await orgBody(adam, [olga, adam], [olga, mia]);
		expect(
			await queued(
				{ id: org },
				() => postOrg(olga, first),
				() => postOrg(adam, second)
			)
		).toEqual([204, '409 R-NS']);
		expect((await orgKeyOf()).publicKey).toBe(first.publicKey);
	});
});

describe('an org key that nobody holds', () => {
	const put = (by: Member, over: object = {}) =>
		result(
			call('PUT', `orgs/${org}/keys`, by.headers, {
				publicKey: base64(32),
				from: by.key,
				wrap: wrap(),
				...over,
			})
		);

	it('is replaced by any manager', async () => {
		await addOrgKey(olga);
		await newTeam(adam, 't', [], true);
		await newVault(mia, 'v', true);
		const next = { keyId: 2 };
		expect(await put(adam, next)).toBe('409 O-KE');
		expect(await result(call('DELETE', 'keys/me', olga.headers))).toBe(204);

		expect(await put(mia, next)).toBe('403 A-NATR');
		for (const keyId of [undefined, 1, 3])
			expect(await put(adam, { ...next, keyId })).toBe('409 O-VER');
		const { publicKey } = await orgKeyOf();
		expect(await put(adam, { ...next, publicKey })).toBe('400 V-IP');
		await prisma.membershipKey.update({
			where: { memberId: adam.id },
			data: { stale: true },
		});
		expect(await put(adam, next)).toBe('409 R-ORD');
		await prisma.membershipKey.updateMany({ data: { stale: false } });
		expect(await put(adam, next)).toBe(204);

		expect(await orgKeyOf()).toMatchObject({ keyId: 2, stale: false });
		expect(await prisma.orgKeyGrant.findMany()).toMatchObject([
			{ memberId: adam.id, keyId: 2 },
		]);
		const ofOrg = { where: { granteeType: 'org' } };
		expect(await prisma.vaultGrant.count(ofOrg)).toBe(0);
		expect(await prisma.teamKeyGrant.count(ofOrg)).toBe(0);
		const requests = await prisma.keyRequest.findMany({
			orderBy: { kind: 'asc' },
		});
		expect(requests.map((r) => [r.kind, r.keyId])).toEqual([
			['team_org', 2],
			['vault_org', 2],
		]);
		// Nobody can prove it, so each member has to decide
		expect(await vouchesOf(mia)).toEqual([]);
		expect(await put(adam, { ...next, keyId: 3 })).toBe('409 O-KE');
	});

	it('is asked for as far as the policy goes', async () => {
		await addOrgKey(olga);
		await newVault(mia, 'v', true);
		expect(await setPolicy(olga, false)).toBe(204);
		await result(call('DELETE', 'keys/me', olga.headers));
		expect(await put(adam, { keyId: 2 })).toBe(204);
		expect(await prisma.keyRequest.count()).toBe(0);
		expect(await orgKeyOf()).toMatchObject({ adminsSeeAll: false });
	});

	it('takes no vouches', async () => {
		const vouches = await vouchesFor([adam, mia]);
		expect(await put(olga, { vouches })).toBe('400 V-IP');
		expect(await put(olga, { keyId: 1 })).toBe(204);
	});
});

describe('renewing the key of a team', () => {
	it('reaches its members, the org and its vaults', async () => {
		await addOrgKey(olga);
		await newTeam(olga, 't', [mia], true);
		// `adam` is in it and waits for the key
		expect(await addToTeam(olga, 't', adam)).toBe(204);
		await newVault(olga, 'v', true);
		await shareTeam(olga, 'v', 't', 'write');
		await rest(mia);
		await prisma.teamKey.updateMany({ data: { stale: true } });
		const body = await teamBody(olga, 't', [olga, mia, adam, 'org'], ['v']);
		expect(await postTeamKey(olga, 't', body)).toBe(204);
		expect(await teamKeyOf('t')).toEqual({
			teamId: id('t'),
			keyId: 2,
			publicKey: body.publicKey,
			stale: false,
		});
		const wraps = await prisma.teamKeyGrant.findMany();
		expect(wraps.map((w) => w.wrap).sort()).toEqual(
			body.grants.map((g) => g.wrap).sort()
		);
		expect(wraps.every((w) => w.keyId === 2)).toBe(true);
		expect(
			await prisma.vaultGrant.findFirst({
				where: { granteeType: 'team' },
			})
		).toMatchObject({ right: 'write', wrap: body.vaults[0]!.wrap });
		expect(
			await prisma.keyRequest.count({ where: { kind: 'team_key' } })
		).toBe(0);
		const { vaults } = await new Device(adam).page();
		expect(vaults.find((v) => v.shared)!.shared).toMatchObject({
			via: 'team',
			right: 'write',
		});
		expect(await prisma.keyVouch.count()).toBe(0);
		expect((await logOf(org, 'teamkey.renew'))[0]!.data).toEqual({
			teamId: id('t'),
			keyId: 2,
		});
	});

	it('takes exactly the current recipients', async () => {
		await addOrgKey(olga);
		await newTeam(olga, 't', [mia], true);
		await newVault(olga, 'v', true);
		await newVault(olga, 'w', true);
		await shareTeam(olga, 'v', 't', 'write');
		const body = await teamBody(olga, 't', [olga, mia, 'org'], ['v']);
		const post = (sent: Over) => postTeamKey(olga, 't', sent);
		await refusesOtherSets(body, 'grants', { granteeId: adam.id }, post);
		await refusesOtherSets(body, 'vaults', { vaultId: id('w') }, post);
		const without = body.grants.filter((g) => g.granteeType !== 'org');
		expect(await post({ ...body, grants: without })).toBe('409 R-SET');
		expect(await setPolicy(olga, false)).toBe(204);
		expect(await post(body)).toBe('409 R-SET');
		expect(await post({ ...body, grants: without })).toBe(204);
	});

	it('is for managers who hold it, after the keys above it', async () => {
		await addOrgKey(olga);
		await newTeam(olga, 't', [mia], true);
		const to = [olga, mia, 'org'] as const;
		expect(
			await postTeamKey(mia, 't', await teamBody(mia, 't', [...to]))
		).toBe('403 A-NATR');
		const his = await teamBody(adam, 't', [...to]);
		expect(await postTeamKey(adam, 't', his)).toBe('403 A-NATR');
		// By the wrap for the org
		await giveOrgKey(olga, adam.id);
		for (const keyId of [1, 3])
			expect(await postTeamKey(adam, 't', { ...his, keyId })).toBe(
				'409 R-VER'
			);
		const { publicKey } = await teamKeyOf('t');
		expect(await postTeamKey(adam, 't', { ...his, publicKey })).toBe(
			'400 V-IP'
		);
		const ofMember = { where: { memberId: adam.id } };
		for (const stale of [true, false]) {
			await prisma.membershipKey.update({ ...ofMember, data: { stale } });
			await prisma.orgKey.updateMany({ data: { stale: !stale } });
			expect(await postTeamKey(adam, 't', his)).toBe('409 R-ORD');
		}
		await prisma.orgKey.updateMany({ data: { stale: false } });
		await prisma.membershipKey.update({
			where: { memberId: mia.id },
			data: { stale: true },
		});
		expect(await postTeamKey(adam, 't', his)).toBe(204);
		expect(
			await result(call('POST', 'teams/x/keys/renew', olga.headers, his))
		).toBe('400 V-IP');
	});

	it('is one, also if two managers do it at once', async () => {
		await newTeam(olga, 't', [adam]);
		const first = await teamBody(olga, 't', [olga, adam]);
		const second = await teamBody(adam, 't', [olga, adam]);
		expect(
			await queued(
				{ id: org },
				() => postTeamKey(olga, 't', first),
				() => postTeamKey(adam, 't', second)
			)
		).toEqual([204, '409 R-VER']);
	});
});

describe('a wrap that does not open', () => {
	/// Answers these with null, by the name of the vault or team.
	const without = (body: Over, ...names: string[]) => {
		const answer = (list: string, key: string) =>
			((body[list] ?? []) as Over[]).map((one) =>
				names.some((name) => one[key] === id(name))
					? { ...one, wrap: null, proof: undefined }
					: one
			);
		return {
			...body,
			teams: body.teams && answer('teams', 'teamId'),
			vaults: answer('vaults', 'vaultId'),
		};
	};
	const grantsOf = async (name: string) =>
		(
			await prisma.vaultGrant.findMany({
				where: { vaultId: id(name) },
				orderBy: { granteeType: 'asc' },
			})
		).map((g) => [g.granteeType, g.right, g.wrap === '' ? 'closed' : 'ok']);
	const requests = async () =>
		(await prisma.keyRequest.findMany({ orderBy: { kind: 'asc' } }))
			.filter(({ kind }) => kind !== 'org_key')
			.map((r) => [r.kind, short(r.vaultId || r.teamId), r.keyId]);
	const vaultsOf = async (who: Member) => {
		const { vaults, lostVaults } = await new Device(who).page();
		return {
			keys: vaults.flatMap((v) =>
				v.shared
					? [
							[
								short(v.id),
								v.shared.right,
								v.shared.via,
								v.key !== '',
							],
						]
					: []
			),
			lost: lostVaults,
		};
	};

	it('of the org is asked for again where somebody else has it', async () => {
		await addOrgKey(olga);
		await newTeam(adam, 'u', [], true);
		await newVault(mia, 'v');
		await newVault(olga, 'w', true);
		// She answers the request with something: the server cannot tell what it is.
		const { id: request } = await prisma.keyRequest.findFirstOrThrow({
			where: { kind: 'vault_org' },
		});
		const { from, wrap: planted } = orgGrant(mia);
		const answer = { keyId: 1, keyVersion: 1, from, wrap: planted };
		const path = `key-requests/${request}/fulfill`;
		expect(await result(call('POST', path, mia.headers, answer))).toBe(204);
		const names = {
			teams: ['u'],
			vaults: ['v', 'w'],
		};
		const body = await orgBody(olga, [olga, adam], [adam, mia], names);
		// The answer null is one too: the sets stay exact.
		const { vaults } = without(body, 'v');
		const left = { ...body, vaults: vaults.slice(1) };
		expect(await postOrg(olga, left)).toBe('409 R-SET');
		expect(await postOrg(olga, without(body, 'v', 'u'))).toBe(204);

		expect(await orgKeyOf()).toMatchObject({ keyId: 2, stale: false });
		expect(await grantsOf('v')).toEqual([['member', 'manage', 'ok']]);
		expect(await grantsOf('w')).toEqual([
			['member', 'manage', 'ok'],
			['org', 'manage', 'ok'],
		]);
		expect(
			await prisma.teamKeyGrant.count({ where: { granteeType: 'org' } })
		).toBe(0);
		expect(await requests()).toEqual([
			['team_org', 'u', 2],
			['vault_org', 'v', 2],
		]);
		const ofOrg = { granteeType: 'org', granteeId: org };
		expect(
			(await logOf(org, 'grant.unopened', 'teamkey.unopened')).map(
				({ data }) => data
			)
		).toEqual(
			expect.arrayContaining([
				{ vaultId: id('v'), ...ofOrg },
				{ teamId: id('u'), ...ofOrg },
			])
		);
	});

	it('of a vault that only the org manages leaves it closed', async () => {
		await addOrgKey(olga, adam);
		await newVault(adam, 'v', true);
		expect(await share(adam, 'v', mia, 'read')).toBe(204);
		expect(await removeMember(olga, adam)).toBe(204);
		const body = await orgBody(olga, [olga], [mia], { vaults: ['v'] });
		expect(await postOrg(olga, without(body, 'v'))).toBe(204);

		expect(await grantsOf('v')).toEqual([
			['member', 'read', 'ok'],
			['org', 'manage', 'closed'],
		]);
		expect(await vaultsOf(olga)).toMatchObject({
			keys: [['v', 'manage', 'org', false]],
		});
		expect(await vaultsOf(mia)).toMatchObject({
			keys: [['v', 'read', 'member', true]],
		});
		// Nobody can answer the request, and nobody hears of it.
		expect((await orgOf(olga)).requests ?? 0).toBe(0);
		// It holds up nothing: the next renewal does not name it.
		const next = await orgBody(olga, [olga], [mia]);
		expect(await postOrg(olga, next)).toBe(204);
		expect(await grantsOf('v')).toContainEqual(['org', 'manage', 'closed']);
		// The policy does not take it from the list either.
		expect(await setPolicy(olga, false)).toBe(204);
		const { revision, seq, epoch } = await vaultOf('v');
		const change = { kind: 'deleteVault', id: id('v'), revision, seq };
		const epochs = { [id('v')]: epoch };
		expect(await codeOf({ ...mia, epochs }, change)).toEqual(['A-NATR']);
		expect(await codeOf({ ...olga, epochs }, change)).toEqual(['ok']);
		expect((await vaultOf('v')).name).toBeNull();
	});

	it('is healed by who can manage the vault after all', async () => {
		await addOrgKey(olga, adam);
		await newVault(adam, 'v', true);
		// She may read it, and manages it as an owner.
		expect(await share(adam, 'v', olga, 'read')).toBe(204);
		expect(await removeMember(olga, adam)).toBe(204);
		const body = await orgBody(olga, [olga], [mia], { vaults: ['v'] });
		expect(await postOrg(olga, without(body, 'v'))).toBe(204);
		expect(await vaultsOf(olga)).toMatchObject({
			keys: [['v', 'manage', 'member', true]],
		});
		expect((await orgOf(olga)).requests).toBe(1);
		const request = await prisma.keyRequest.findFirstOrThrow({
			where: { kind: 'vault_org' },
		});
		const answer = {
			keyId: 2,
			keyVersion: (await vaultOf('v')).keyVersion,
			from: olga.key,
			wrap: wrap(48),
		};
		const path = `key-requests/${request.id}/fulfill`;
		expect(await result(call('POST', path, olga.headers, answer))).toBe(
			204
		);
		expect(await grantsOf('v')).toContainEqual(['org', 'manage', 'ok']);
	});

	it('leaves a manager when the vault is renewed without the org', async () => {
		await addOrgKey(olga, adam);
		await newVault(adam, 'v', true);
		expect(await share(adam, 'v', olga, 'read')).toBe(204);
		expect(await removeMember(olga, adam)).toBe(204);
		const body = await orgBody(olga, [olga], [mia], { vaults: ['v'] });
		expect(await postOrg(olga, without(body, 'v'))).toBe(204);
		expect(await setPolicy(olga, false)).toBe(204);
		// Only the closed grant lets her manage it, and she opens it with her own.
		for (let n = 0; n < 2; n++) {
			expect(await renewVault(olga, 'v', [olga])).toBe(204);
			expect(await grantsOf('v')).toEqual([
				['member', 'read', 'ok'],
				['org', 'manage', 'closed'],
			]);
			expect(await vaultsOf(olga)).toMatchObject({
				keys: [['v', 'manage', 'member', true]],
			});
		}
	});

	it('does not count as a manager', async () => {
		await addOrgKey(olga, adam);
		await newVault(adam, 'v', true);
		expect(await removeMember(olga, adam)).toBe(204);
		const body = await orgBody(olga, [olga], [mia], { vaults: ['v'] });
		expect(await postOrg(olga, without(body, 'v'))).toBe(204);
		// `mia` manages it again, as after coming back with an old key.
		await prisma.vaultGrant.create({
			data: {
				...{ vaultId: id('v'), granteeType: 'member' },
				...{ granteeId: mia.id, right: 'manage', from: mia.key },
				...{ wrap: wrap(48), keyVersion: 1 },
			},
		});
		expect(await withdraw(mia, 'v', mia)).toBe('409 O-LM');
	});

	it('of a team or a member goes, or stays closed', async () => {
		await addOrgKey(olga);
		await newTeam(olga, 't', [mia], true);
		await newVault(olga, 'v', true);
		await newVault(olga, 'only', false);
		await shareTeam(olga, 'v', 't', 'write');
		await shareTeam(olga, 'only', 't', 'manage');
		expect(await withdraw(olga, 'only', olga)).toBe(204);
		const team = await teamBody(
			olga,
			't',
			[olga, mia, 'org'],
			['v', 'only']
		);
		expect(await postTeamKey(olga, 't', without(team, 'v', 'only'))).toBe(
			204
		);
		expect(await grantsOf('v')).toEqual([
			['member', 'manage', 'ok'],
			['org', 'manage', 'ok'],
		]);
		expect(await grantsOf('only')).toContainEqual([
			'team',
			'manage',
			'closed',
		]);

		await newVault(olga, 'w', true);
		expect(await share(olga, 'w', mia, 'write')).toBe(204);
		const holds = { teams: ['t'], vaults: ['w'] };
		const own = await membershipBody(mia, holds, [olga, adam]);
		expect(await postMembership(mia, without(own, 't', 'w'))).toBe(204);
		expect((await vaultsOf(mia)).keys).toEqual([]);
		// The key of the team is asked for again.
		expect(await requests()).toContainEqual(['team_key', 't', 2]);
		expect(await grantsOf('w')).toEqual([
			['member', 'manage', 'ok'],
			['org', 'manage', 'ok'],
		]);
	});

	it('of the org key ends in a new request, or in a new key', async () => {
		await addOrgKey(olga, adam);
		const renew = async (who: Member, others: Member[]) => {
			const body = await membershipBody(who, { org: true }, others);
			const org = { ...(body.org as object), wrap: null };
			return postMembership(who, { ...body, org });
		};
		const others = [olga, mia];
		expect(await renew(adam, others)).toBe(204);
		const where = { memberId: adam.id };
		expect(await prisma.orgKeyGrant.count({ where })).toBe(0);
		expect(await prisma.keyRequest.findMany({ where })).toMatchObject([
			{ kind: 'org_key', keyId: 1 },
		]);
		await readVouches(olga);
		expect(await renew(olga, [adam, mia])).toBe(204);
		const next = { publicKey: base64(32), keyId: 2 };
		const own = { from: adam.key, wrap: wrap() };
		expect(
			await result(
				call('PUT', `orgs/${org}/keys`, adam.headers, {
					...next,
					...own,
				})
			)
		).toBe(204);
	});
});

describe('renewing a vault', () => {
	const items = () => prisma.item.findMany({ orderBy: { id: 'asc' } });

	it('gives a new key to all with a grant and to all entries', async () => {
		await addOrgKey(olga);
		await newTeam(olga, 't', [], true);
		await newVault(olga, 'v', true);
		await give(olga, 'v', mia, 'read');
		await shareTeam(olga, 'v', 't', 'write');
		await rest(mia);
		await send(
			olga,
			item('a', 'v'),
			item('b', 'v', 0, 'b', 5),
			item('c', 'v')
		);
		const [, , c] = await items();
		await send(olga, remove('c', c!.revision));
		const exposedAt = new Date(Date.UTC(2026, 5, 1));
		await prisma.vault.update({
			where: { id: id('v') },
			data: { keyStale: true, exposedAt },
		});
		const old = await vaultOf('v');
		const before = await items();
		const device = new Device(olga);
		await device.sync();

		const to = [olga, mia, 't', 'org'];
		const body = await vaultBody(olga, 'v', to, ['b', 'a']);
		expect(await postRenewal(olga, 'v', body)).toBe(204);
		const vault = await vaultOf('v');
		expect(vault).toEqual({
			...old,
			name: body.name,
			lineage: body.lineage,
			keyVersion: 2,
			keyStale: false,
			revision: expect.any(Number) as number,
			seq: old.seq + 3,
		});
		expect(vault.revision).toBeGreaterThan(old.revision);
		const after = await items();
		const seqs = after.slice(0, 2).map((i) => i.seq);
		expect(seqs.sort()).toEqual([old.seq + 1, old.seq + 2]);
		expect(after).toEqual([
			...before.slice(0, 2).map((one) => ({
				...one,
				k: sealed('new'),
				kv: 2,
				seq: expect.any(Number) as number,
			})),
			// The tombstone stays as it is
			before[2],
		]);
		const grants = await prisma.vaultGrant.findMany();
		expect(
			grants.map((g) => [g.granteeType, g.right, g.keyVersion]).sort()
		).toEqual([
			['member', 'manage', 2],
			['member', 'read', 2],
			['org', 'manage', 2],
			['team', 'write', 2],
		]);
		expect(grants.map((g) => g.wrap).sort()).toEqual(
			body.grants.map((g) => g.wrap).sort()
		);

		const [answer] = await device.sync();
		const [seen] = answer!.vaults;
		expect(seen).toMatchObject({
			name: body.name,
			full: false,
			shared: {
				version: 2,
				stale: false,
				exposedAt: exposedAt.getTime(),
			},
		});
		expect(seen!.items.map((i) => [short(i.id), i.kv]).sort()).toEqual([
			['a', 2],
			['b', 2],
		]);
		expect((await logOf(org, 'vault.renew'))[0]!.data).toEqual({
			vaultId: id('v'),
			version: 2,
		});
	});

	it('takes exactly the entries and grants there are', async () => {
		await newVault(olga, 'v');
		await newVault(olga, 'w');
		await give(olga, 'v', mia, 'read');
		await send(olga, item('a', 'v'), item('b', 'v', 0, 'b', 5));
		await send(olga, item('x', 'w'), item('c', 'v'));
		const { revision } = await prisma.item.findUniqueOrThrow({
			where: { id: id('c') },
		});
		await send(olga, remove('c', revision));
		const body = await vaultBody(olga, 'v', [olga, mia], ['a', 'b']);
		const post = (sent: Over) => postRenewal(olga, 'v', sent);
		await refusesOtherSets(body, 'grants', { granteeId: adam.id }, post);
		const before = await dump();
		const entry = (name: string) => ({ id: id(name), k: sealed() });
		for (const names of [
			['a'],
			['a', 'a'],
			['a', 'b', 'b'],
			['a', 'b', 'x'],
			['a', 'x'],
			['a', 'b', 'c'],
			['a', 'b', 'none'],
		]) {
			const answer = await post({ ...body, items: names.map(entry) });
			expect([names, answer]).toEqual([names, '409 R-SET']);
		}
		// Nobody gets another right by it
		const grants = body.grants.map((g) => ({ ...g, right: 'manage' }));
		expect(await post({ ...body, grants })).toBe('400 V-IP');
		expect(await dump()).toBe(before);
		expect(await post(body)).toBe(204);
	});

	it('is based on the current state, and needs `manage`', async () => {
		await newVault(olga, 'v');
		await give(olga, 'v', mia, 'write');
		const body = await vaultBody(olga, 'v', [olga, mia]);
		const post = (over: Over) =>
			postRenewal(olga, 'v', { ...body, ...over });
		const before = await dump();
		expect(await renewVault(mia, 'v', [olga, mia])).toBe('403 A-NATR');
		expect(await renewVault(adam, 'v', [olga, mia])).toBe('404 NF');
		expect(await post({ epoch: id('e') })).toBe('409 S-EP');
		expect(await post({ seq: body.seq - 1 })).toBe('409 S-CF');
		for (const version of [1, 3])
			expect(await post({ version })).toBe('409 R-VER');
		const [first, second] = body.grants;
		expect(
			await post({ grants: [first, { ...second, from: mia.key }] })
		).toBe('400 V-IP');
		// A private one
		expect(await postRenewal(olga, 'olga', body)).toBe('404 NF');
		expect(await dump()).toBe(before);
		expect(await post({})).toBe(204);
		// The answer got lost
		expect(await post({})).toBe('409 S-CF');
	});

	it('comes after the keys that it is wrapped for', async () => {
		await addOrgKey(olga);
		await newTeam(olga, 't', [], true);
		await newTeam(olga, 'other', [], true);
		await newVault(olga, 'v', true);
		await newVault(mia, 'w', true);
		await shareTeam(olga, 'v', 't', 'read');
		await give(olga, 'v', mia, 'read');
		const body = await vaultBody(olga, 'v', [olga, mia, 't', 'org']);
		const own = { where: { memberId: olga.id } };
		const ofTeam = { where: { teamId: id('t') } };
		const marks = [
			(stale: boolean) =>
				prisma.membershipKey.update({ ...own, data: { stale } }),
			(stale: boolean) => prisma.orgKey.updateMany({ data: { stale } }),
			(stale: boolean) =>
				prisma.teamKey.update({ ...ofTeam, data: { stale } }),
		];
		for (const mark of marks) {
			await mark(true);
			expect(await postRenewal(olga, 'v', body)).toBe('409 R-ORD');
			await mark(false);
		}
		// Neither those of others nor of teams that get nothing
		await prisma.membershipKey.update({
			where: { memberId: mia.id },
			data: { stale: true },
		});
		await prisma.teamKey.update({
			where: { teamId: id('other') },
			data: { stale: true },
		});
		expect(await postRenewal(olga, 'v', body)).toBe(204);
	});

	it('keeps the rights of a member and a team with the same id apart', async () => {
		await newTeam(olga, mia.id);
		await newVault(olga, 'v');
		await give(olga, 'v', mia, 'read');
		await shareTeam(olga, 'v', mia.id, 'manage');
		expect(await renewVault(olga, 'v', [mia, mia.id, olga])).toBe(204);
		const grants = await prisma.vaultGrant.findMany({
			where: { granteeId: mia.id },
		});
		expect(grants.map((g) => [g.granteeType, g.right]).sort()).toEqual([
			['member', 'read'],
			['team', 'manage'],
		]);
	});

	it('drops grants that an event left without anybody', async () => {
		await newVault(olga, 'v');
		await give(olga, 'v', mia, 'read');
		await prisma.member.delete({ where: { id: mia.id } });
		expect(await renewVault(olga, 'v', [olga])).toBe(204);
		expect(await prisma.vaultGrant.count()).toBe(1);
	});

	it('reads a large body only of who is signed in, one at a time', async () => {
		await newVault(olga, 'v');
		const large = (mib: number) => ({
			name: 'x'.repeat(mib * 1024 * 1024),
		});
		const path = `vaults/${id('v')}/renew`;
		expect(await result(call('POST', path, {}, large(15)))).toBe(
			'401 A-UA'
		);
		// Neither a bad nor a too large one stops the next
		expect(await postRenewal(olga, 'v', large(15))).toBe('400 V-IP');
		expect(await postRenewal(olga, 'v', large(17))).toBe('413 V-IP');
		expect(
			await result(call('PATCH', `orgs/${org}`, olga.headers, large(2)))
		).toBe('413 V-IP');
		const body = await vaultBody(olga, 'v', [olga]);
		let first: Promise<unknown>;
		await whileLocked('Organization', org, async () => {
			first = postRenewal(olga, 'v', body);
			await blocked(1);
			expect(await postRenewal(olga, 'v', body)).toBe('429 RL');
		});
		expect(await first!).toBe(204);
		expect(await renewVault(olga, 'v', [olga])).toBe(204);
	});

	it('reads a body only of who manages the vault, and two at once', async () => {
		await newVault(olga, 'v');
		await give(olga, 'v', mia, 'write');
		const large = { name: 'x'.repeat(15 * 1024 * 1024) };
		expect(await postRenewal(mia, 'v', large)).toBe('403 A-NATR');
		expect(await postRenewal(adam, 'v', large)).toBe('404 NF');
		expect(await postRenewal(olga, 'olga', large)).toBe('404 NF');
		await newVault(mia, 'w');
		await newVault(adam, 'x');
		const [one, two, three] = [
			await vaultBody(olga, 'v', [olga, mia]),
			await vaultBody(mia, 'w', [mia]),
			await vaultBody(adam, 'x', [adam]),
		];
		let running: Promise<unknown>[] = [];
		await whileLocked('Organization', org, async () => {
			running = [postRenewal(olga, 'v', one), postRenewal(mia, 'w', two)];
			await blocked(2);
			expect(await postRenewal(adam, 'x', three)).toBe('429 RL');
		});
		expect(await Promise.all(running)).toEqual([204, 204]);
		expect(await postRenewal(adam, 'x', three)).toBe(204);
	});

	describe('over a real connection', () => {
		const LIMIT = 1_000;
		let app: Awaited<ReturnType<typeof buildApp>>;
		beforeEach(async () => {
			app = await buildApp({ renewalBodyMs: LIMIT });
			await app.listen({ port: 0, host: '127.0.0.1' });
			await newVault(olga, 'v');
			await newVault(mia, 'w');
			await newVault(adam, 'x');
		});
		afterEach(() => app.close());

		/// Sends this much of a body. `read`: the server has taken it on and reads its
		/// body. `answer`: all that came until the connection was closed.
		function open(
			who: Member,
			vault: string,
			body: string,
			length: number
		) {
			const { port } = app.server.address() as AddressInfo;
			const path = `/api/v1/vaults/${id(vault)}/renew`;
			// Seen at the server: asking for the place would take it for a moment, and
			// a body which arrives just then is turned down.
			const read = new Promise<void>((resolve) => {
				const see = (request: IncomingMessage) => {
					if (request.url !== path) return;
					app.server.off('request', see);
					request.on('newListener', (event) => {
						if (event === 'data') resolve();
					});
				};
				app.server.on('request', see);
			});
			const socket = connect(port, '127.0.0.1');
			const head = [
				`POST ${path} HTTP/1.1`,
				'host: localhost',
				`authorization: ${who.headers.authorization}`,
				'content-type: application/json',
				`content-length: ${length}`,
			];
			socket.write(`${head.join('\r\n')}\r\n\r\n${body}`);
			let text = '';
			socket.on('data', (chunk) => (text += chunk.toString()));
			socket.on('error', () => undefined);
			const answer = new Promise<string>((resolve) =>
				socket.once('close', () => resolve(text))
			);
			return { socket, read, answer };
		}
		/// Until this account gets that answer to a body that is never accepted
		const until = (who: Member, vault: string, code: string) =>
			vi.waitFor(async () =>
				expect(await postRenewal(who, vault, {})).toBe(code)
			);

		it('gives a body that stalls only so much time', async () => {
			const stalled = [
				open(olga, 'v', '{', 1_000),
				open(mia, 'w', '{', 1_000),
			];
			await Promise.all(stalled.map((s) => s.read));
			const body = await vaultBody(adam, 'x', [adam]);
			expect(await postRenewal(adam, 'x', body)).toBe('429 RL');
			expect(await Promise.all(stalled.map((s) => s.answer))).toEqual([
				'',
				'',
			]);
			await until(adam, 'x', '400 V-IP');
			expect(await postRenewal(adam, 'x', body)).toBe(204);
			expect(await renewVault(olga, 'v', [olga])).toBe(204);
			expect(await renewVault(mia, 'w', [mia])).toBe(204);
		});

		it('does not cut off a renewal whose body is complete', async () => {
			const body = JSON.stringify(await vaultBody(olga, 'v', [olga]));
			const { socket } = open(olga, 'v', '', body.length);
			const answer = new Promise<string>((resolve) =>
				socket.once('data', (chunk) => resolve(chunk.toString()))
			);
			await whileLocked('Organization', org, async () => {
				socket.write(body);
				await blocked(1);
				await new Promise((resolve) =>
					setTimeout(resolve, LIMIT * 1.5)
				);
			});
			expect(await answer).toMatch(/^HTTP\/1.1 204/);
			// Nor the connection, which can serve the next request
			await new Promise((resolve) => setTimeout(resolve, LIMIT * 1.5));
			expect(socket.closed).toBe(false);
			socket.destroy();
		});

		it('frees the place whatever becomes of the body', async () => {
			const broken = open(olga, 'v', '{', 1_000);
			await broken.read;
			expect(await postRenewal(olga, 'v', {})).toBe('429 RL');
			broken.socket.destroy();
			await until(olga, 'v', '400 V-IP');
			for (const [text, length, status] of [
				['{', 1, 400],
				['{', 17 * 1024 * 1024, 413],
			] as const) {
				const { socket } = open(olga, 'v', text, length);
				const [chunk] = (await once(socket, 'data')) as [Buffer];
				expect(chunk.toString()).toContain(`HTTP/1.1 ${status}`);
				await until(olga, 'v', '400 V-IP');
				socket.destroy();
			}
			expect(await renewVault(olga, 'v', [olga])).toBe(204);
		});
	});

	it('has 50,000 entries, while others go on', async () => {
		await newVault(olga, 'big');
		await newVault(olga, 'small');
		await give(olga, 'small', mia, 'write');
		// The organisation will be full: only what is there can be changed.
		await send(olga, item('m', 'small'));
		const names = Array.from({ length: 50_000 }, (_, i) => `e${i}`);
		for (let i = 0; i < names.length; i += 5_000)
			await prisma.item.createMany({
				data: names.slice(i, i + 5_000).map((name, n) => ({
					id: id(name),
					vaultId: id('big'),
					k: sealed('k'.repeat(48)),
					d: sealed('d'.repeat(300)),
					seq: i + n + 2,
				})),
			});
		await prisma.vault.update({
			where: { id: id('big') },
			data: { seq: 50_001 },
		});
		const body = await vaultBody(olga, 'big', [olga], names);
		let isDone = false;
		const start = Date.now();
		const renewal = postRenewal(olga, 'big', body).finally(() => {
			isDone = true;
		});
		let slowest = 0;
		let served = 0;
		while (!isDone) {
			const from = Date.now();
			// In the same organisation, another vault
			const { revision } = await prisma.item.findUniqueOrThrow({
				where: { id: id('m') },
			});
			expect(
				await codeOf(mia, item('m', 'small', revision, `m${served}`))
			).toEqual(['ok']);
			await new Device(mia).page();
			slowest = Math.max(slowest, Date.now() - from);
			if (!isDone) served++;
		}
		expect(await renewal).toBe(204);
		expect(Date.now() - start).toBeLessThan(30_000);
		expect(served).toBeGreaterThan(2);
		expect(slowest).toBeLessThan(5_000);
		const where = { vaultId: id('big') };
		expect(await prisma.item.count({ where: { ...where, kv: 2 } })).toBe(
			50_000
		);
		const { seq } = await vaultOf('big');
		expect(seq).toBe(100_002);
		const { _min, _max } = await prisma.item.aggregate({
			where,
			_min: { seq: true },
			_max: { seq: true },
		});
		expect([_min.seq, _max.seq]).toEqual([50_002, 100_001]);
		const distinct = await prisma.item.groupBy({ by: ['seq'], where });
		expect(distinct).toHaveLength(50_000);
	}, 120_000);
});

describe('entries', () => {
	const stored = (name: string) =>
		prisma.item.findUniqueOrThrow({ where: { id: id(name) } });

	it('of an org vault name the version of its key', async () => {
		await newVault(olga, 'v');
		await give(olga, 'v', mia, 'read');
		await send(olga, item('x', 'v'));
		expect(await renewVault(olga, 'v', [olga, mia], ['x'])).toBe(204);
		const before = await stored('x');
		const change = item('x', 'v', before.revision, 'other');
		for (const kv of [undefined, 1, 3])
			expect(await send(olga, { ...change, kv })).toEqual([
				{ id: id('x'), ok: false, code: 'S-KV' },
			]);
		// Before anything about the entry is told, after right and epoch
		expect(
			await codeOf(
				olga,
				{ ...item('x', 'v', 1), kv: 1 },
				{ ...item('y', 'v', 7), kv: 1 }
			)
		).toEqual(['S-KV', 'S-KV']);
		expect(await codeOf(mia, { ...change, kv: 1 })).toEqual(['A-NATR']);
		const stranger = { ...olga, epochs: {} };
		expect(await codeOf(stranger, { ...change, kv: 1 })).toEqual(['S-EP']);
		expect(await stored('x')).toEqual(before);
		expect(
			await codeOf(
				olga,
				{ ...change, kv: 2 },
				{ ...item('y', 'v'), kv: 2 }
			)
		).toEqual(['ok', 'ok']);
		expect([(await stored('x')).kv, (await stored('y')).kv]).toEqual([
			2, 2,
		]);
	});

	it('of a private vault have no version', async () => {
		expect(
			await codeOf(
				olga,
				{ ...item('p', 'olga'), kv: 1 },
				item('q', 'olga')
			)
		).toEqual(['V-IP', 'ok']);
	});

	it('tell when their content was changed, and nothing else', async () => {
		await newVault(olga, 'v');
		const start = Date.UTC(2026, 0, 1);
		const device = new Device(olga);
		const editedAt = async () => {
			await device.sync();
			return (device.items.get(id('x')) as ItemDto).editedAt! - start;
		};
		const at = async (second: number, change: () => object) => {
			setClock(second);
			expect(await codeOf(olga, change())).toEqual(['ok']);
			return editedAt();
		};
		const { revision: base } = await vaultOf('v');
		const later = (n: number) => base + n * 1_000;
		const revision = async () => (await stored('x')).revision;
		expect(await at(later(1), () => item('x', 'v'))).toBe(later(1) * 1_000);
		let known = await revision();
		// Into the trash and out of it
		await at(later(2), () => item('x', 'v', known, 'x', 5));
		known = await revision();
		expect(await at(later(3), () => item('x', 'v', known))).toBe(
			later(1) * 1_000
		);
		vi.useRealTimers();
		expect(await renewVault(olga, 'v', [olga], ['x'])).toBe(204);
		expect(await editedAt()).toBe(later(1) * 1_000);
		known = await revision();
		expect(await at(later(4), () => item('x', 'v', known, 'other'))).toBe(
			later(4) * 1_000
		);
		// Not for private ones
		vi.useRealTimers();
		await send(olga, item('p', 'olga'));
		await device.sync();
		expect(device.items.get(id('p'))).not.toHaveProperty('editedAt');
	});
});

describe('an exposed vault', () => {
	it('is cleared by who manages it, and stale all the same', async () => {
		await newVault(olga, 'v');
		await give(olga, 'v', mia, 'write');
		await give(olga, 'v', adam, 'read');
		await withdraw(olga, 'v', adam);
		const exposedAt = (await vaultOf('v')).exposedAt!;
		const clear = (who: Member, seen: unknown = exposedAt.getTime()) =>
			result(
				call('DELETE', `vaults/${id('v')}/exposure`, who.headers, {
					exposedAt: seen,
				})
			);
		const device = new Device(mia);
		const seen = async () =>
			(await device.page()).vaults.find((v) => v.shared)?.shared;
		expect((await seen())!.exposedAt).toBe(exposedAt.getTime());
		expect(await clear(mia)).toBe('403 A-NATR');
		expect(await clear(adam)).toBe('404 NF');
		expect(await clear(olga, null)).toBe('400 V-IP');
		// Somebody else has lost it since
		await give(olga, 'v', adam, 'read');
		await withdraw(olga, 'v', adam);
		const later = (await vaultOf('v')).exposedAt!;
		expect(later.getTime()).toBeGreaterThan(exposedAt.getTime());
		expect(await clear(olga)).toBe('409 S-CF');
		expect((await vaultOf('v')).exposedAt).toEqual(later);
		expect(await clear(olga, later.getTime())).toBe(204);
		expect(await vaultOf('v')).toMatchObject({
			exposedAt: null,
			keyStale: true,
		});
		const now = await seen();
		expect(now).toMatchObject({ stale: true });
		expect(now).not.toHaveProperty('exposedAt');
		expect(await clear(olga, later.getTime())).toBe('409 S-CF');
		expect(await seen()).toBeUndefined();
		expect(await logOf(org, 'vault.cleared')).toEqual([
			{
				actorId: olga.userId,
				action: 'vault.cleared',
				data: { vaultId: id('v') },
			},
		]);
	});
});

describe('vouches', () => {
	it('wait in their order for the recipient alone', async () => {
		for (let i = 0; i < 2; i++) {
			const body = await membershipBody(olga, {}, [adam, mia]);
			expect(await postMembership(olga, body)).toBe(204);
		}
		const found = await vouchesOf(mia);
		expect(found.map((v) => [v.subject, v.keyId])).toEqual([
			[olga.id, 2],
			[olga.id, 3],
		]);
		expect((await orgOf(mia)).vouches).toBe(2);
		expect(await orgOf(olga)).not.toHaveProperty('vouches');
		expect(await dropVouch(adam, found[0]!)).toBe('404 NF');
		expect(await dropVouch(mia, found[0]!)).toBe(204);
		expect(await dropVouch(mia, found[0]!)).toBe('404 NF');
		expect(await vouchesOf(mia)).toEqual([found[1]]);
		await rest(mia);
		const list = call('GET', `orgs/${org}/vouches`, mia.headers);
		expect(await result(list)).toBe('404 NF');
	});

	it('go when the recipient resets the account or leaves', async () => {
		const body = await membershipBody(olga, {}, [adam, mia]);
		expect(await postMembership(olga, body)).toBe(204);
		expect(await prisma.keyVouch.count()).toBe(2);
		await result(call('DELETE', 'keys/me', adam.headers));
		expect(await removeMember(olga, mia)).toBe(204);
		expect(await prisma.keyVouch.count()).toBe(0);
	});
});

/// As if everything had been renewed and looked after.
async function clean() {
	const data = { stale: false };
	await prisma.orgKey.updateMany({ data });
	await prisma.teamKey.updateMany({ data });
	await prisma.vault.updateMany({
		data: { keyStale: false, exposedAt: null },
	});
}
const exposed = async () =>
	(await prisma.vault.findMany({ where: { exposedAt: { not: null } } })).map(
		(v) => short(v.id)
	);
const reset = (who: Member) => result(call('DELETE', 'keys/me', who.headers));

describe('the ways to go', () => {
	const ways: Record<string, () => Promise<unknown>> = {
		removed: () => removeMember(olga, adam),
		leaving: () => removeMember(adam, adam),
		demoted: () => setRole(olga, adam, 'member'),
		reset: () => reset(adam),
		renewing: async () =>
			postMembership(
				adam,
				await membershipBody(adam, { org: true }, [olga, mia])
			),
	};

	it.each([
		['removed', true],
		['leaving', true],
		['demoted', true],
		['reset', false],
		['renewing', false],
	])(
		'mark a vault that only the org key leads to: %s',
		async (how, isExposed) => {
			await addOrgKey(olga, adam);
			// `adam` is not in the team, but can open its key.
			await newTeam(olga, 't', [mia], true);
			await newVault(mia, 'v', true);
			await shareTeam(mia, 'v', 't', 'read');
			await newVault(mia, 'other', true);
			await prisma.vaultGrant.deleteMany({
				where: { granteeType: 'org' },
			});
			// That gives no access
			const { vaults } = await new Device(adam).page();
			expect(vaults.filter((v) => v.shared)).toEqual([]);
			expect(await ways[how]!()).toBe(204);
			expect(await stale()).toEqual({
				org: true,
				teams: ['t'],
				vaults: ['v'],
			});
			expect(await exposed()).toEqual(isExposed ? ['v'] : []);
		}
	);

	it('expose nothing that the person still reads', async () => {
		await addOrgKey(olga, adam);
		await newTeam(olga, 't', [], true);
		await newVault(olga, 'v', true);
		await prisma.vaultGrant.deleteMany({ where: { granteeType: 'org' } });
		await shareTeam(olga, 'v', 't', 'read');
		await give(olga, 'v', adam, 'read');
		expect(await setRole(olga, adam, 'member')).toBe(204);
		expect(await stale()).toEqual({ org: true, teams: ['t'], vaults: [] });
		expect(await exposed()).toEqual([]);
	});

	it('mark what the policy took from the managers', async () => {
		await addOrgKey(olga);
		await newTeam(olga, 't', [mia], true);
		await newVault(mia, 'v', true);
		await shareTeam(mia, 'v', 't', 'read');
		await prisma.vaultGrant.deleteMany({ where: { granteeType: 'org' } });
		expect(await setPolicy(olga, false)).toBe(204);
		expect(await stale()).toEqual({
			org: false,
			teams: ['t'],
			vaults: ['v'],
		});
		expect(await exposed()).toEqual([]);
	});

	it.each(['removed', 'leaving', 'reset', 'renewing'])(
		'mark what still names the key as its sender: %s',
		async (how) => {
			await addOrgKey(adam, olga);
			await newTeam(adam, 't', [mia], true);
			await newVault(adam, 'v', true);
			await give(adam, 'v', mia, 'manage');
			await newVault(mia, 'other', true);
			// He has nothing of it any more
			expect(await withdraw(adam, 'v', adam)).toBe(204);
			expect(await removeFromTeam(adam, 't', adam)).toBe(204);
			expect(await setRole(olga, adam, 'member')).toBe(204);
			await clean();
			const old = adam.key;
			const go = {
				...ways,
				renewing: async () =>
					postMembership(
						adam,
						await membershipBody(adam, {}, [olga, mia])
					),
			};
			expect(await go[how as keyof typeof go]()).toBe(204);
			expect(await stale()).toEqual({
				org: true,
				teams: ['t'],
				vaults: ['v'],
			});
			expect(await exposed()).toEqual([]);
			// Nobody has lost anything
			expect(
				await prisma.orgKeyGrant.count({ where: { from: old } })
			).toBe(1);
			expect((await orgOf(olga)).orgKey!.own).not.toBeNull();
		}
	);
});

describe('a stale key gets nothing new', () => {
	const putStale = (data: { stale: boolean }) =>
		prisma.orgKey.updateMany({ data });
	const kinds = async () =>
		(await prisma.keyRequest.findMany({ orderBy: { kind: 'asc' } })).map(
			(r) => [r.kind, r.keyId]
		);
	const listed = async (who: Member) =>
		(await call('GET', `orgs/${org}/key-requests`, who.headers))
			.json<{ kind: string }[]>()
			.map((r) => r.kind)
			.sort();
	const fulfill = async (by: Member, kind: string, body: object = {}) => {
		const { id } = await prisma.keyRequest.findFirstOrThrow({
			where: { kind },
		});
		const path = `key-requests/${id}/fulfill`;
		const sent = { keyId: 1, from: by.key, wrap: wrap(), ...body };
		return result(call('POST', path, by.headers, sent));
	};

	it('neither a vault nor a team, but the requests wait', async () => {
		await addOrgKey(olga);
		await putStale({ stale: true });
		const own = memberGrant(olga, olga, 'manage');
		const both = await postVault(olga, 'v', [own, orgGrant(olga)]);
		expect(both.json()).toEqual({ code: 'O-VER' });
		const mine = teamGrant(olga, olga);
		expect(await postTeam(olga, 't', [mine, teamGrant(olga)])).toBe(
			'409 O-VER'
		);
		await newVault(olga, 'v');
		await newTeam(olga, 't', [mia]);
		expect(await kinds()).toEqual([
			['org_key', 1],
			['team_org', 1],
			['vault_org', 1],
		]);
		// `adam` may have the stale one, as it is all there is
		expect(await listed(olga)).toEqual(['org_key']);
		expect((await orgOf(olga)).requests).toBe(1);
		const forVault = { keyVersion: 1, wrap: wrap(48) };
		expect(await fulfill(olga, 'vault_org', forVault)).toBe('409 R-ORD');
		expect(await fulfill(olga, 'team_org', { teamKeyId: 1 })).toBe(
			'409 R-ORD'
		);
		expect(await fulfill(olga, 'org_key')).toBe(204);

		const body = await orgBody(olga, [olga, adam], [adam, mia]);
		expect(await postOrg(olga, body)).toBe(204);
		expect(await kinds()).toEqual([
			['team_org', 2],
			['vault_org', 2],
		]);
		expect(await listed(olga)).toEqual(['team_org', 'vault_org']);
		const next = { ...forVault, keyId: 2 };
		expect(await fulfill(olga, 'vault_org', next)).toBe(204);
	});

	it('asks for nothing while the policy is off', async () => {
		await addOrgKey(olga);
		await setPolicy(olga, false);
		await putStale({ stale: true });
		await newVault(olga, 'v');
		await newTeam(olga, 't');
		expect(await kinds()).toEqual([['org_key', 1]]);
	});

	it('nor a vault for a team, whose members still get the key', async () => {
		await newTeam(olga, 't');
		await newVault(olga, 'v');
		await prisma.teamKey.updateMany({ data: { stale: true } });
		expect(await shareTeam(olga, 'v', 't', 'read')).toBe('409 R-ORD');
		expect(await shareTeam(olga, 'v', 't', 'read', { keyId: 2 })).toBe(
			'409 T-VER'
		);
		await addToTeam(olga, 't', mia);
		expect(await giveTeamKey(olga, 't', mia)).toBe(204);
		const body = await teamBody(olga, 't', [olga, mia]);
		expect(await postTeamKey(olga, 't', body)).toBe(204);
		expect(await shareTeam(olga, 'v', 't', 'read', { keyId: 2 })).toBe(204);
	});

	it('nor is the same key a new one for a team', async () => {
		await newTeam(olga, 't');
		expect(await reset(olga)).toBe(204);
		expect(await teamKeyOf('t')).toMatchObject({ stale: true });
		await addToTeam(adam, 't', adam);
		const { publicKey } = await teamKeyOf('t');
		const put = (publicKey: string) =>
			result(
				call('PUT', `teams/${id('t')}/keys`, adam.headers, {
					keyId: 2,
					publicKey,
					grants: [teamGrant(adam, adam)],
				})
			);
		expect(await put(publicKey)).toBe('400 V-IP');
		expect(await put(base64(32))).toBe(204);
		expect(await teamKeyOf('t')).toMatchObject({ keyId: 2, stale: false });
	});
});

describe('the proof of a grant', () => {
	beforeEach(async () => {
		await addOrgKey(olga, adam);
		await newTeam(olga, 't', [mia], true);
		await newVault(olga, 'v', true);
		await shareTeam(olga, 'v', 't', 'read');
	});
	// Every way to change the one at `index` which has to be refused
	async function refuses<T extends object>(
		list: T[],
		index: number,
		proofs: (string | undefined)[],
		post: (list: T[]) => Promise<unknown>
	) {
		const before = await dump();
		for (const proof of proofs) {
			const sent = list.with(index, { ...list[index]!, proof });
			expect([index, proof, await post(sent)]).toEqual([
				...[index, proof, '400 V-IP'],
			]);
		}
		expect(await dump()).toBe(before);
	}
	const bad = [undefined, '', 'x', proofWith(17), wrap(48)];

	it('comes with a new vault key for members and teams, not for the org', async () => {
		const body = await vaultBody(olga, 'v', [olga, 't', 'org']);
		const post = (grants: object[]) =>
			postRenewal(olga, 'v', { ...body, grants });
		await refuses(body.grants, 0, [...bad, proof('team')], post);
		await refuses(body.grants, 1, [...bad, proof('member')], post);
		await refuses(body.grants, 2, [proof('member'), proof('team')], post);
		expect(await post(body.grants)).toBe(204);
	});

	it('comes with a new membership key, not with one of a team or the org', async () => {
		await newVault(mia, 'w', true);
		const own = await membershipBody(mia, { teams: ['t'], vaults: ['w'] }, [
			olga,
			adam,
		]);
		await refuses(own.vaults, 0, [...bad, proof('team')], (vaults) =>
			postMembership(mia, { ...own, vaults })
		);
		const ofTeam = await teamBody(olga, 't', [olga, mia, 'org'], ['v']);
		await refuses(ofTeam.vaults, 0, [proof('team')], (vaults) =>
			postTeamKey(olga, 't', { ...ofTeam, vaults })
		);
		const managers = [olga, adam];
		const ofOrg = await orgBody(olga, managers, [adam, mia], {
			...{ teams: ['t'], vaults: ['v', 'w'] },
		});
		await refuses(ofOrg.vaults, 0, [proof('member')], (vaults) =>
			postOrg(olga, { ...ofOrg, vaults })
		);
	});
});

describe('the lineage of a vault key', () => {
	beforeEach(async () => {
		await addOrgKey(olga, adam);
		await newTeam(olga, 't', [mia], true);
		await newVault(olga, 'v', true);
		await shareTeam(olga, 'v', 't', 'read');
	});
	const seen = async (who: Member) =>
		(await new Device(who).page()).vaults.find((v) => v.shared)!.shared;

	it('comes with every new version, in a strict form', async () => {
		const body = await vaultBody(olga, 'v', [olga, 't', 'org']);
		const longest = `wl1.a256gcm.${base64(12)}.${base64(3793)}`;
		const before = await dump();
		for (const lineage of [
			...[undefined, null, '', 'x', wrap(48), 5],
			`wl1.a256gcm.${base64(12)}.${base64(4000)}`,
			longest.replace('a256gcm', 'other'),
		])
			expect(await postRenewal(olga, 'v', { ...body, lineage })).toBe(
				'400 V-IP'
			);
		expect(await dump()).toBe(before);
		expect(
			await postRenewal(olga, 'v', { ...body, lineage: longest })
		).toBe(204);
		expect(await seen(mia)).toMatchObject({ version: 2, lineage: longest });
	});

	it('goes to whoever has the vault, and into what a renewal takes', async () => {
		for (const who of [olga, adam, mia])
			expect(await seen(who)).not.toHaveProperty('lineage');
		const paths: [Member, string][] = [
			[olga, `orgs/${org}/membership-key/renew`],
			[olga, `orgs/${org}/keys/renew`],
			[olga, `teams/${id('t')}/keys/renew`],
		];
		const taken = async () => {
			await prisma.orgKey.updateMany({ data: { stale: true } });
			const found: unknown[] = [];
			for (const [who, path] of paths) {
				const isTeam = path.startsWith('teams');
				if (isTeam)
					await prisma.orgKey.updateMany({ data: { stale: false } });
				const res = await call('GET', path, who.headers);
				const { vaults } = res.json<{
					vaults: { lineage?: string }[];
				}>();
				found.push(vaults.map(({ lineage }) => lineage));
			}
			return found;
		};
		expect(await taken()).toEqual([[undefined], [undefined], [undefined]]);
		const body = await vaultBody(olga, 'v', [olga, 't', 'org']);
		expect(await postRenewal(olga, 'v', body)).toBe(204);
		const { lineage } = body;
		for (const who of [olga, adam, mia])
			expect(await seen(who)).toMatchObject({ lineage });
		expect(await taken()).toEqual([[lineage], [lineage], [lineage]]);
	});
});

describe('what a renewal needs', () => {
	const get = async <T>(who: Member, path: string) => {
		const res = await call('GET', path, who.headers);
		expect([res.statusCode, res.body]).toEqual([200, expect.any(String)]);
		return res.json<T>();
	};
	const sorted = <T extends object>(rows: T[]) =>
		rows.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
	interface Wrapped {
		from: string;
		wrap: string;
	}
	interface Recipient {
		memberId: string;
		keyId: number;
		publicKey: string;
	}
	interface Grantee {
		granteeType: string;
		granteeId: string;
		keyId: number;
		publicKey: string;
		right?: string;
	}
	type OfTeam = Wrapped & {
		teamId: string;
		keyId: number;
		publicKey: string;
	};
	type OfVault = Wrapped & {
		vaultId: string;
		keyVersion: number;
		proof?: string;
	};
	const recipient = async (who: Member) => ({
		memberId: who.id,
		keyId: (await membershipKeyOf(who)).keyId,
		publicKey: who.key,
	});
	// What a client makes of an answer, without knowing anything else
	const vaultsOf = (from: string, rows: OfVault[]) =>
		rows.map(({ vaultId, keyVersion }) => ({
			vaultId,
			keyVersion,
			from,
			wrap: wrap(48),
		}));
	const teamsOf = (from: string, rows: OfTeam[]) =>
		rows.map(({ teamId, keyId }) => ({
			teamId,
			keyId,
			from,
			wrap: wrap(),
		}));
	const vouchesOf = (rows: Recipient[]) =>
		rows.map(({ memberId, keyId }) => ({
			memberId,
			keyId,
			wrap: wrap(48),
		}));
	const grantsOf = (from: string, rows: Grantee[], length: number) =>
		rows.map(({ granteeType, granteeId, keyId }) => ({
			granteeType,
			granteeId,
			keyId,
			from,
			wrap: wrap(length),
			...(length === 48 &&
				granteeType !== 'org' && {
					proof: proof(granteeType as 'member'),
				}),
		}));

	beforeEach(async () => {
		await newTeam(adam, 'own', [mia]);
		await addOrgKey(olga, adam);
		await newTeam(olga, 'byorg', [mia], true);
		await newVault(adam, 'direct', true);
		await newVault(olga, 'all', true);
		await shareTeam(olga, 'all', 'byorg', 'write');
		await newVault(mia, 'far', true);
		await prisma.vaultGrant.deleteMany({
			where: { vaultId: id('far'), granteeType: 'org' },
		});
		await shareTeam(mia, 'far', 'own', 'read');
		await newVault(mia, 'gone', true);
		await prisma.vault.update({
			where: { id: id('gone') },
			data: { name: null },
		});
		await rest(mia);
	});
	const teamRow = async (team: string, granteeId: string) => {
		const { teamId, keyId, from, wrap } =
			await prisma.teamKeyGrant.findFirstOrThrow({
				where: { teamId: id(team), granteeId },
			});
		const { publicKey } = await teamKeyOf(team);
		return { teamId, keyId, publicKey, from, wrap };
	};
	const vaultRow = async (vault: string, granteeId: string) => {
		const { vaultId, keyVersion, right, from, wrap } =
			await prisma.vaultGrant.findFirstOrThrow({
				where: { vaultId: id(vault), granteeId },
			});
		return { vaultId, keyVersion, right, from, wrap };
	};
	const proofOf = async (vault: string, granteeId: string) => {
		const where = { vaultId: id(vault), granteeId };
		const found = await prisma.vaultGrant.findFirstOrThrow({ where });
		expect(found.proof).toEqual(expect.any(String));
		return { proof: found.proof! };
	};

	it('of a membership key: the own wraps, and all others for the vouches', async () => {
		const path = `orgs/${org}/membership-key/renew`;
		const set = await get<{
			keyId: number;
			org: (Wrapped & { keyId: number; publicKey: string }) | null;
			teams: OfTeam[];
			vaults: OfVault[];
			vouches: Recipient[];
		}>(adam, path);
		const { from, wrap: wrapped } =
			await prisma.orgKeyGrant.findFirstOrThrow({
				where: { memberId: adam.id },
			});
		const { publicKey } = await orgKeyOf();
		expect({ ...set, vouches: sorted(set.vouches) }).toEqual({
			keyId: 2,
			org: { keyId: 1, publicKey, from, wrap: wrapped },
			teams: [await teamRow('own', adam.id)],
			vaults: [await vaultRow('direct', adam.id)],
			vouches: sorted([await recipient(olga), await recipient(mia)]),
		});
		const next = base64(32);
		const { pinsRevision } = await membershipKeyOf(adam);
		const body = {
			keyId: set.keyId,
			publicKey: next,
			wrap: wrap(),
			pinsRevision,
			pins: wrap(),
			org: { keyId: set.org!.keyId, from: next, wrap: wrap() },
			teams: teamsOf(next, set.teams),
			vaults: vaultsOf(next, set.vaults).map((one) => ({
				...one,
				proof: proof(),
			})),
			vouches: vouchesOf(set.vouches),
		};
		expect(await postMembership(adam, body)).toBe(204);
		// The others have to read it first
		expect(await result(call('GET', path, olga.headers))).toBe('409 R-ORD');
		await readVouches(olga);
		const without = await newMember('max', org);
		await prisma.membershipKey.delete({ where: { memberId: without.id } });
		expect(await result(call('GET', path, without.headers))).toBe(
			'409 M-NF'
		);
		await prisma.membershipKey.create({
			data: { memberId: without.id, keyId: 1, publicKey: next, wrap: '' },
		});
		expect(await get(without, path)).toMatchObject({
			keyId: 2,
			org: null,
			teams: [],
			vaults: [],
		});
	});

	it('of the org key: all managers, and what the org can open', async () => {
		await prisma.orgKey.updateMany({ data: { stale: true } });
		const path = `orgs/${org}/keys/renew`;
		const set = await get<{
			keyId: number;
			grants: Recipient[];
			teams: OfTeam[];
			vaults: OfVault[];
			vouches: Recipient[];
		}>(adam, path);
		expect({
			...set,
			grants: sorted(set.grants),
			vaults: sorted(set.vaults),
			vouches: sorted(set.vouches),
		}).toEqual({
			keyId: 2,
			grants: sorted([await recipient(olga), await recipient(adam)]),
			teams: [await teamRow('byorg', org)],
			vaults: sorted([
				await vaultRow('all', org),
				await vaultRow('direct', org),
			]),
			vouches: sorted([await recipient(olga), await recipient(mia)]),
			recoveries: [],
		});
		const body = {
			keyId: set.keyId,
			publicKey: base64(32),
			grants: set.grants.map(({ memberId, keyId }) => ({
				memberId,
				keyId,
				from: adam.key,
				wrap: wrap(),
			})),
			teams: teamsOf(adam.key, set.teams),
			vaults: vaultsOf(adam.key, set.vaults),
			vouches: vouchesOf(set.vouches),
		};
		expect(await postOrg(adam, body)).toBe(204);
		expect(await result(call('GET', path, adam.headers))).toBe('409 R-NS');
		await prisma.orgKey.updateMany({ data: { stale: true } });
		expect(await get(adam, path)).toMatchObject({ keyId: 3 });
		// Whoever does not hold it cannot
		const max = await newMember('max', org, 'admin');
		expect(await result(call('GET', path, max.headers))).toBe('403 A-NATR');
		await prisma.membershipKey.update({
			where: { memberId: adam.id },
			data: { stale: true },
		});
		expect(await result(call('GET', path, adam.headers))).toBe('409 R-ORD');
	});

	it('of a team key: its members, the org, and its vaults', async () => {
		const path = `teams/${id('byorg')}/keys/renew`;
		const set = await get<{
			keyId: number;
			grants: Grantee[];
			vaults: OfVault[];
		}>(adam, path);
		const ofOrg = await orgKeyOf();
		const grantee = async (who: Member) => {
			const { memberId, ...key } = await recipient(who);
			return { granteeType: 'member', granteeId: memberId, ...key };
		};
		expect({ ...set, grants: sorted(set.grants) }).toEqual({
			keyId: 2,
			grants: sorted([
				await grantee(olga),
				await grantee(mia),
				{
					granteeType: 'org',
					granteeId: org,
					keyId: 1,
					publicKey: ofOrg.publicKey,
				},
			]),
			vaults: [
				{
					...(await vaultRow('all', id('byorg'))),
					...(await proofOf('all', id('byorg'))),
				},
			],
		});
		const body = {
			keyId: set.keyId,
			publicKey: base64(32),
			grants: grantsOf(adam.key, set.grants, 64),
			vaults: vaultsOf(adam.key, set.vaults),
		};
		const before = await proofOf('all', id('byorg'));
		expect(await postTeamKey(adam, 'byorg', body)).toBe(204);
		// It does not name the key of the team
		expect(await proofOf('all', id('byorg'))).toEqual(before);
		// `olga` cannot open this one
		const other = `teams/${id('own')}/keys/renew`;
		expect(await result(call('GET', other, olga.headers))).toBe(
			'403 A-NATR'
		);
		await prisma.orgKey.updateMany({ data: { stale: true } });
		expect(await result(call('GET', path, adam.headers))).toBe('409 R-ORD');
	});

	it('of a vault: everybody with a grant, not the entries', async () => {
		await give(olga, 'all', adam, 'write');
		await send(olga, item('x', 'all'));
		await prisma.membershipKey.update({
			where: { memberId: adam.id },
			data: { stale: true },
		});
		const path = `vaults/${id('all')}/renew`;
		const set = await get<{ version: number; grants: Grantee[] }>(
			olga,
			path
		);
		const ofOrg = await orgKeyOf();
		const ofTeam = await teamKeyOf('byorg');
		expect({ ...set, grants: sorted(set.grants) }).toEqual({
			version: 2,
			// That the key of `adam` is stale is for `adam` only
			grants: sorted([
				{
					granteeType: 'member',
					granteeId: olga.id,
					right: 'manage',
					keyId: 1,
					publicKey: olga.key,
					...(await proofOf('all', olga.id)),
				},
				{
					granteeType: 'member',
					granteeId: adam.id,
					right: 'write',
					keyId: 1,
					publicKey: adam.key,
					...(await proofOf('all', adam.id)),
				},
				{
					granteeType: 'team',
					granteeId: id('byorg'),
					right: 'write',
					keyId: 1,
					publicKey: ofTeam.publicKey,
					...(await proofOf('all', id('byorg'))),
				},
				{
					granteeType: 'org',
					granteeId: org,
					right: 'manage',
					keyId: 1,
					publicKey: ofOrg.publicKey,
				},
			]),
		});
		const { epoch, seq } = await vaultOf('all');
		const body = {
			epoch,
			seq,
			version: set.version,
			name: sealed('renewed'),
			lineage: sealed('lineage'),
			grants: grantsOf(olga.key, set.grants, 48),
			items: [{ id: id('x'), k: sealed('new') }],
		};
		expect(await postRenewal(olga, 'all', body)).toBe(204);
		const next = await get<{ grants: Grantee[] }>(olga, path);
		const proofs = (grants: object[]) =>
			grants.map((one) => Reflect.get(one, 'proof') as unknown).sort();
		expect(proofs(next.grants)).toEqual(proofs(body.grants));
		await prisma.teamKey.updateMany({ data: { stale: true } });
		expect(await result(call('GET', path, olga.headers))).toBe('409 R-ORD');
		const max = await newMember('max', org);
		expect(await result(call('GET', path, max.headers))).toBe('404 NF');
		await prisma.vaultGrant.updateMany({
			where: { granteeId: adam.id },
			data: { right: 'write' },
		});
		await prisma.orgKeyGrant.deleteMany({ where: { memberId: adam.id } });
		expect(await result(call('GET', path, adam.headers))).toBe(
			'403 A-NATR'
		);
		const lost = `vaults/${id('gone')}/renew`;
		expect(await result(call('GET', lost, olga.headers))).toBe('404 NF');
	});
});

describe('at the same moment as a renewal of the vault', () => {
	let body: Awaited<ReturnType<typeof vaultBody>>;
	const renew = () => postRenewal(olga, 'v', body);
	beforeEach(async () => {
		await newTeam(olga, 't', [adam]);
		await newVault(olga, 'v');
		await give(olga, 'v', mia, 'write');
		await shareTeam(olga, 'v', 't', 'read');
		await send(olga, item('x', 'v'));
		body = await vaultBody(olga, 'v', [olga, mia, 't'], ['x']);
	});

	it('somebody shares it', async () => {
		const max = await newMember('max', org);
		await prisma.vaultGrant.updateMany({
			where: { granteeId: mia.id },
			data: { right: 'manage' },
		});
		const shared = (keyVersion: number) => () =>
			share(mia, 'v', max, 'read', { keyVersion });
		expect(await queued({ id: org }, renew, shared(1))).toEqual([
			204,
			'409 V-VER',
		]);
		body = await vaultBody(olga, 'v', [olga, mia, 't'], ['x']);
		expect(await queued({ id: org }, shared(2), renew)).toEqual([
			204,
			'409 S-CF',
		]);
		expect(await prisma.vaultGrant.count()).toBe(4);
	});

	it('somebody loses it: the mark stays', async () => {
		const max = await newMember('max', org, 'admin');
		await give(olga, 'v', max, 'read');
		body = await vaultBody(olga, 'v', [olga, mia, max, 't'], ['x']);
		expect(
			await queued({ id: org }, renew, () => removeMember(adam, mia))
		).toEqual([204, 204]);
		const marked = { keyVersion: 2, keyStale: true };
		expect(await vaultOf('v')).toMatchObject(marked);
		body = await vaultBody(olga, 'v', [olga, max, 't'], ['x']);
		expect(
			await queued({ id: org }, () => withdraw(max, 'v', max), renew)
		).toEqual([204, '409 S-CF']);
		expect(await vaultOf('v')).toMatchObject(marked);
	});

	it('somebody comes into the team', async () => {
		const max = await newMember('max', org);
		await addToTeam(olga, 't', max);
		expect(
			await queued({ id: org }, renew, () => giveTeamKey(adam, 't', max))
		).toEqual([204, 204]);
		const { vaults } = await new Device(max).page();
		expect(vaults.find((v) => v.shared)!.shared).toMatchObject({
			via: 'team',
			version: 2,
		});
		const eve = await newMember('eve', org);
		await addToTeam(olga, 't', eve);
		body = await vaultBody(olga, 'v', [olga, mia, 't'], ['x']);
		expect(
			await queued({ id: org }, () => giveTeamKey(adam, 't', eve), renew)
		).toEqual([204, 204]);
		const hers = (await new Device(eve).page()).vaults;
		expect(hers.find((v) => v.shared)!.shared!.version).toBe(3);
	});

	it('somebody writes into it', async () => {
		const write = (name: string, kv: number) => () =>
			codeOf(mia, { ...item(name, 'v'), kv }, { ...item('z', 'v'), kv });
		expect(
			await queuedAt<unknown>('Vault', id('v'), renew, write('y', 1))
		).toEqual([204, ['S-KV', 'S-KV']]);
		expect(await prisma.item.count()).toBe(1);
		body = await vaultBody(olga, 'v', [olga, mia, 't'], ['x']);
		const [written, renewed] = await queuedAt<unknown>(
			'Vault',
			id('v'),
			write('y', 2),
			renew
		);
		expect([written, renewed]).toEqual([['ok', 'ok'], '409 S-CF']);
		expect(await prisma.item.count({ where: { kv: 2 } })).toBe(3);
	});

	it('somebody else renews it: one wins', async () => {
		await prisma.vaultGrant.updateMany({
			where: { granteeId: mia.id },
			data: { right: 'manage' },
		});
		const hers = await vaultBody(mia, 'v', [olga, mia, 't'], ['x']);
		const answers = await queued({ id: org }, renew, () =>
			postRenewal(mia, 'v', hers)
		);
		expect(answers.sort()).toEqual([204, '409 S-CF']);
		expect(await vaultOf('v')).toMatchObject({ keyVersion: 2 });
		const senders = await prisma.vaultGrant.findMany();
		expect(new Set(senders.map((g) => g.from)).size).toBe(1);
	});

	it('somebody renews their membership key', async () => {
		const own = await membershipBody(mia, { vaults: ['v'] }, [olga, adam]);
		expect(
			await queued({ id: org }, () => postMembership(mia, own), renew)
		).toEqual([204, '409 S-CF']);
		expect(await stale()).toMatchObject({ vaults: ['v'] });
	});
});

describe('with real keys', () => {
	interface Opened {
		id: string;
		version: number;
		key: CryptoKey;
		raw: Uint8Array<ArrayBuffer>;
		items: ItemDto[];
	}
	/// Everything a person can open.
	class Client {
		org?: KeyPair | null;
		teams = new Map<string, KeyPair>();

		constructor(
			readonly who: Member,
			public membership: KeyPair
		) {}

		static async create(who: Member, keyId = 1) {
			const { record, key } = await createMembershipKey(
				who.userId,
				org,
				userKey,
				keyId
			);
			await prisma.membershipKey.update({
				where: { memberId: who.id },
				data: record,
			});
			await prisma.member.update({
				where: { id: who.id },
				data: { lastKeyId: keyId },
			});
			who.key = record.publicKey;
			return new Client(who, key);
		}

		/// Only from what the sync has.
		async open(): Promise<Map<string, Opened>> {
			const device = new Device(this.who);
			const answers = await device.sync();
			const [own] = answers[0]!.orgs;
			this.membership = await openMembershipKey(
				this.who.userId,
				org,
				own!.key!,
				userKey
			);
			const { orgKey, teams = [] } = own!;
			this.org =
				orgKey?.own &&
				(await openOrgKey(
					org,
					orgKey.keyId,
					this.who.id,
					orgKey.own.wrap,
					this.membership,
					orgKey.own.from,
					orgKey.publicKey
				));
			this.teams.clear();
			for (const { id: teamId, key, own: mine, org: ofOrg } of teams) {
				const { keyId, publicKey } = key!;
				const open = (
					grantee: Parameters<typeof openTeamKey>[2],
					sent: { from: string; wrap: string },
					recipient: KeyPair
				) =>
					openTeamKey(
						teamId,
						keyId,
						grantee,
						sent.wrap,
						recipient,
						sent.from,
						publicKey
					);
				if (mine) {
					const grantee = {
						type: 'member',
						id: this.who.id,
					} as const;
					this.teams.set(
						teamId,
						await open(grantee, mine, this.membership)
					);
				}
				// Both ways to it lead to the same key
				if (ofOrg && this.org)
					await open({ type: 'org', id: org }, ofOrg, this.org);
			}
			const opened = new Map<string, Opened>();
			for (const { id: vaultId, name } of answers[0]!.vaults) {
				this.who.epochs[vaultId] = device.vaults[vaultId]!.epoch;
				const items = [...device.items.values()].filter(
					(i) => i.v === vaultId && i.k !== null
				);
				// Every way there is, not only the best one
				for (const grant of await prisma.vaultGrant.findMany({
					where: { vaultId },
				})) {
					const { granteeType, granteeId, from } = grant;
					const recipient =
						granteeType === 'org'
							? this.org
							: granteeType === 'team'
								? this.teams.get(granteeId)
								: granteeId === this.who.id
									? this.membership
									: undefined;
					if (!recipient) continue;
					const version = grant.keyVersion;
					const sent = { from, version, key: grant.wrap };
					const { key, raw } = await openVaultKey(
						vaultId,
						sent,
						recipient
					);
					await openVaultName(vaultId, version, key, name);
					for (const { id, v, k, d, kv } of items)
						await openItem(id, { v, k: k!, d: d! }, key, kv);
					opened.set(vaultId, {
						id: vaultId,
						version,
						key,
						raw,
						items,
					});
				}
			}
			return opened;
		}

		async write(vault: Opened, itemId: string) {
			const { id: v, key, version } = vault;
			const content = {
				type: 'note',
				parentId: null,
				createdAt: 1,
				content: `by ${this.who.name}`,
			} as const;
			const sent = await sealItem(v, key, itemId, content, version);
			const known = vault.items.find((i) => i.id === itemId);
			return codeOf(this.who, {
				kind: 'item',
				id: itemId,
				revision: known?.revision ?? 0,
				t: null,
				kv: version,
				...sent,
			});
		}
	}

	const sealFor = {
		vault: async (
			by: Client,
			vault: { id: string; raw: Uint8Array<ArrayBuffer> },
			version: number,
			recipient: string
		) => ({
			from: by.who.key,
			wrap: await wrapVaultKey(
				vault.id,
				version,
				vault.raw,
				by.membership,
				recipient
			),
		}),
		team: async (
			by: Client,
			teamId: string,
			keyId: number,
			grantee: { type: 'member' | 'org'; id: string },
			key: KeyPair,
			recipient: string
		) => ({
			from: by.who.key,
			wrap: await wrapTeamKey(
				teamId,
				keyId,
				grantee,
				key,
				by.membership,
				recipient
			),
		}),
	};

	it('nothing after a removal is for who was removed, and all others go on', async () => {
		const eve = await newMember('eve', org, 'admin');
		const clients = {
			olga: await Client.create(olga),
			adam: await Client.create(adam),
			mia: await Client.create(mia),
			eve: await Client.create(eve),
		};
		const by = clients.olga;

		// The org key, for all managers
		const orgKey = await createOrgKey();
		const forManager = async (
			who: Member,
			keyId: number,
			key: KeyPair
		) => ({
			from: olga.key,
			wrap: await wrapOrgKey(
				org,
				keyId,
				who.id,
				key,
				by.membership,
				who.key
			),
		});
		const put = {
			publicKey: orgKey.publicKey,
			...(await forManager(olga, 1, orgKey)),
		};
		expect(
			await result(call('PUT', `orgs/${org}/keys`, olga.headers, put))
		).toBe(204);
		for (const who of [adam, eve]) {
			const request = await prisma.keyRequest.findFirstOrThrow({
				where: { memberId: who.id },
			});
			const sent = { keyId: 1, ...(await forManager(who, 1, orgKey)) };
			const path = `key-requests/${request.id}/fulfill`;
			expect(await result(call('POST', path, olga.headers, sent))).toBe(
				204
			);
		}

		// A team of olga, mia and eve
		const teamId = randomId();
		const inTeam = [olga, mia, eve];
		const wrapsOfTeam = async (
			keyId: number,
			key: KeyPair,
			members: Member[],
			orgKey: { keyId: number; publicKey: string }
		) => [
			...(await Promise.all(
				members.map(async (who) => ({
					granteeType: 'member',
					granteeId: who.id,
					keyId: 1,
					...(await sealFor.team(
						by,
						teamId,
						keyId,
						{ type: 'member', id: who.id },
						key,
						who.key
					)),
				}))
			)),
			{
				granteeType: 'org',
				granteeId: org,
				keyId: orgKey.keyId,
				...(await sealFor.team(
					by,
					teamId,
					keyId,
					{ type: 'org', id: org },
					key,
					orgKey.publicKey
				)),
			},
		];
		const teamKey = await createTeamKey();
		const [mine, forMia, forEve, forOrg] = await wrapsOfTeam(
			1,
			teamKey,
			inTeam,
			{ keyId: 1, publicKey: orgKey.publicKey }
		);
		const team = {
			id: teamId,
			name: 'Sales',
			key: { publicKey: teamKey.publicKey, grants: [mine, forOrg] },
		};
		expect(
			await result(call('POST', `orgs/${org}/teams`, olga.headers, team))
		).toBe(204);
		for (const [who, sent] of [
			[mia, forMia],
			[eve, forEve],
		] as const) {
			expect(await addToTeam(olga, teamId, who)).toBe(204);
			const request = await prisma.keyRequest.findFirstOrThrow({
				where: { memberId: who.id, teamId },
			});
			const { from, wrap } = sent!;
			const answer = { keyId: 1, teamKeyId: 1, from, wrap };
			const path = `key-requests/${request.id}/fulfill`;
			expect(await result(call('POST', path, olga.headers, answer))).toBe(
				204
			);
		}

		// Two vaults: one for people, one for the team
		type To = { type: 'member' | 'team' | 'org'; id: string; key: string };
		const member = (who: Member): To => ({
			type: 'member',
			id: who.id,
			key: who.key,
		});
		const grantFor = async (
			vault: { id: string; raw: Uint8Array<ArrayBuffer> },
			version: number,
			to: To,
			keyId = 1
		) => ({
			granteeType: to.type,
			granteeId: to.id,
			keyId,
			...(await sealFor.vault(by, vault, version, to.key)),
			...(to.type !== 'org' && { proof: proof(to.type) }),
		});
		const people = await createSharedVault('People');
		const sales = await createSharedVault('Sales');
		const teamAs: To = { type: 'team', id: teamId, key: teamKey.publicKey };
		const orgAs: To = { type: 'org', id: org, key: orgKey.publicKey };
		const first = { keyVersion: 1 };
		for (const [vault, others] of [
			[people, [member(mia), member(eve)]],
			[sales, [teamAs]],
		] as const) {
			const own = await grantFor(vault, 1, member(olga));
			const ofOrg = await grantFor(vault, 1, orgAs);
			const res = await call('POST', `orgs/${org}/vaults`, olga.headers, {
				id: vault.id,
				name: vault.name,
				grants: [
					{ ...own, right: 'manage', ...first },
					{ ...ofOrg, ...first },
				],
			});
			expect(res.statusCode).toBe(201);
			for (const to of others) {
				const sent = await grantFor(vault, 1, to);
				const path = `vaults/${vault.id}/grants`;
				const body = { ...sent, right: 'write', ...first };
				expect(
					await result(call('POST', path, olga.headers, body))
				).toBe(204);
			}
		}
		const before = await clients.olga.open();
		const early = randomId();
		expect(await by.write(before.get(people.id)!, early)).toEqual(['ok']);
		expect(await by.write(before.get(sales.id)!, randomId())).toEqual([
			'ok',
		]);

		// All that eve has before she goes
		const hers = await clients.eve.open();
		expect([...hers.keys()].sort()).toEqual([people.id, sales.id].sort());
		const pairs = [
			clients.eve.membership,
			clients.eve.org!,
			...clients.eve.teams.values(),
		];
		expect(pairs).toHaveLength(3);
		expect(await removeMember(olga, eve)).toBe(204);
		expect(await stale()).toEqual({
			org: true,
			teams: [teamId],
			vaults: [people.id, sales.id].map(short).sort(),
		});

		// 1. The org key
		const newOrgKey = await createOrgKey();
		const forOrg2 = { keyId: 2, publicKey: newOrgKey.publicKey };
		const org2: To = { ...orgAs, key: newOrgKey.publicKey };
		const renewedOrg = {
			...forOrg2,
			grants: await Promise.all(
				[olga, adam].map(async (who) => ({
					memberId: who.id,
					keyId: 1,
					...(await forManager(who, 2, newOrgKey)),
				}))
			),
			teams: [
				{
					teamId,
					keyId: 1,
					...(await sealFor.team(
						by,
						teamId,
						1,
						{ type: 'org', id: org },
						teamKey,
						newOrgKey.publicKey
					)),
				},
			],
			vaults: await Promise.all(
				[people, sales].map(async (vault) => ({
					vaultId: vault.id,
					keyVersion: 1,
					...(await sealFor.vault(by, vault, 1, org2.key)),
				}))
			),
			vouches: await Promise.all(
				[adam, mia].map(async (who) => ({
					memberId: who.id,
					keyId: 1,
					wrap: await vouch(
						org,
						'org',
						2,
						newOrgKey.publicKey,
						orgKey,
						{ memberId: who.id, publicKey: who.key }
					),
				}))
			),
		};
		// Not before it
		const newTeamKey = await createTeamKey();
		const renewedTeam = {
			keyId: 2,
			publicKey: newTeamKey.publicKey,
			grants: await wrapsOfTeam(2, newTeamKey, [olga, mia], forOrg2),
			vaults: [
				{
					vaultId: sales.id,
					keyVersion: 1,
					...(await sealFor.vault(
						by,
						sales,
						1,
						newTeamKey.publicKey
					)),
				},
			],
		};
		expect(await postTeamKey(olga, teamId, renewedTeam)).toBe('409 R-ORD');
		expect(await postOrg(olga, renewedOrg)).toBe(204);
		const [told] = await vouchesOf(mia);
		expect(
			await openVouch(org, 'org', 2, told!.wrap, orgKey.publicKey, {
				memberId: mia.id,
				key: clients.mia.membership,
			})
		).toBe(newOrgKey.publicKey);

		// 2. The team key, 3. the vaults
		expect(await postTeamKey(olga, teamId, renewedTeam)).toBe(204);
		const team2: To = { ...teamAs, key: newTeamKey.publicKey };
		const now = await clients.olga.open();
		for (const [old, to] of [
			[people, [member(olga), member(mia), org2]],
			[sales, [member(olga), team2, org2]],
		] as const) {
			const made = await createSharedVault('', old.id);
			const { epoch, seq } = await vaultOf(old.id);
			const body = {
				epoch,
				seq,
				version: 2,
				name: await sealVaultName(old.id, 2, made.key, 'Renewed'),
				lineage: sealed('lineage'),
				grants: await Promise.all(
					to.map((one) =>
						grantFor(made, 2, one, one.type === 'member' ? 1 : 2)
					)
				),
				items: await Promise.all(
					now.get(old.id)!.items.map(async ({ id, k }) => ({
						id,
						k: await rewrapItemKey(
							id,
							k!,
							{ vault: old.id, version: 1, key: old.key },
							{ vault: old.id, version: 2, key: made.key }
						),
					}))
				),
			};
			expect(await postRenewal(olga, old.id, body)).toBe(204);
		}
		expect(await stale()).toEqual({ org: false, teams: [], vaults: [] });

		// Whoever stays reads and writes, by each of their ways
		const later: string[] = [];
		for (const client of [clients.olga, clients.adam, clients.mia]) {
			const opened = await client.open();
			expect([...opened.keys()].sort()).toEqual(
				[people.id, sales.id].sort()
			);
			for (const vault of opened.values()) {
				expect(vault.version).toBe(2);
				const itemId = randomId();
				expect(await client.write(vault, itemId)).toEqual(['ok']);
				later.push(itemId);
			}
		}
		const last = await clients.mia.open();
		expect(await clients.mia.write(last.get(people.id)!, early)).toEqual([
			'ok',
		]);
		later.push(early);

		// Nothing of it is for eve, with any key she had
		const from = olga.key;
		const refuses = (work: Promise<unknown>) =>
			expect(work).rejects.toThrow();
		for (const recipient of pairs) {
			for (const w of await prisma.orgKeyGrant.findMany())
				await refuses(
					openOrgKey(
						org,
						w.keyId,
						w.memberId,
						w.wrap,
						recipient,
						from,
						newOrgKey.publicKey
					)
				);
			for (const w of await prisma.teamKeyGrant.findMany())
				await refuses(
					openTeamKey(
						teamId,
						w.keyId,
						{
							type: w.granteeType as 'member' | 'org',
							id: w.granteeId,
						},
						w.wrap,
						recipient,
						from,
						newTeamKey.publicKey
					)
				);
			for (const g of await prisma.vaultGrant.findMany())
				await refuses(
					openVaultKey(
						g.vaultId,
						{ from, version: g.keyVersion, key: g.wrap },
						recipient
					)
				);
		}
		expect(await prisma.orgKeyGrant.count()).toBe(2);
		expect(await prisma.teamKeyGrant.count()).toBe(3);
		expect(await prisma.vaultGrant.count()).toBe(6);
		const written = await prisma.item.findMany({
			where: { id: { in: later } },
		});
		expect(written).toHaveLength(7);
		for (const { id, vaultId: v, k, d } of written)
			for (const old of hers.values())
				for (const version of [1, 2])
					await refuses(
						openItem(id, { v, k: k!, d: d! }, old.key, version)
					);
	}, 60_000);

	it('a new membership key opens what is its own, and the others learn of it', async () => {
		const [me, other] = [
			await Client.create(mia),
			await Client.create(olga),
		];
		await Client.create(adam);
		const made = await createSharedVault('Mine');
		const res = await call('POST', `orgs/${org}/vaults`, mia.headers, {
			id: made.id,
			name: made.name,
			grants: [
				{
					granteeType: 'member',
					granteeId: mia.id,
					right: 'manage',
					keyId: 1,
					keyVersion: 1,
					...(await sealFor.vault(me, made, 1, mia.key)),
					proof: proof(),
				},
			],
		});
		expect(res.statusCode).toBe(201);
		const { record, key } = await createMembershipKey(
			mia.userId,
			org,
			userKey,
			2
		);
		const old = me.membership;
		const body = {
			...(await membershipBody(mia, {}, [])),
			...record,
			vaults: [
				{
					vaultId: made.id,
					keyVersion: 1,
					from: key.publicKey,
					wrap: await wrapVaultKey(
						made.id,
						1,
						made.raw,
						key,
						key.publicKey
					),
					proof: proof(),
				},
			],
			vouches: await Promise.all(
				[olga, adam].map(async (who) => ({
					memberId: who.id,
					keyId: 1,
					wrap: await vouch(org, mia.id, 2, key.publicKey, old, {
						memberId: who.id,
						publicKey: who.key,
					}),
				}))
			),
		};
		expect(await postMembership(mia, body)).toBe(204);
		expect([...(await me.open()).keys()]).toEqual([made.id]);
		const [told] = await vouchesOf(olga);
		expect(told!.from).toBe(old.publicKey);
		expect(
			await openVouch(org, mia.id, 2, told!.wrap, told!.from, {
				memberId: olga.id,
				key: other.membership,
			})
		).toBe(key.publicKey);
	});

	it('vouches are read in the order in which they were made', async () => {
		const reader = await Client.create(mia);
		await Client.create(adam);
		// The number of the membership key is higher than that of the org key.
		const by = await Client.create(olga, 2);
		const orgKey = await createOrgKey();
		const put = {
			publicKey: orgKey.publicKey,
			from: olga.key,
			wrap: wrap(),
		};
		expect(
			await result(call('PUT', `orgs/${org}/keys`, olga.headers, put))
		).toBe(204);
		const pins = new Map([
			[olga.id, olga.key],
			['org', orgKey.publicKey],
		]);
		const vouchesOfKey = (
			subject: string,
			keyId: number,
			publicKey: string,
			sender: KeyPair
		) =>
			Promise.all(
				[adam, mia].map(async (who) => ({
					memberId: who.id,
					keyId: 1,
					wrap: await vouch(org, subject, keyId, publicKey, sender, {
						memberId: who.id,
						publicKey: who.key,
					}),
				}))
			);
		const between = await createOrgKey();
		const renewed = {
			...(await orgBody(olga, [olga, adam], [])),
			publicKey: between.publicKey,
			vouches: await vouchesOfKey('org', 2, between.publicKey, orgKey),
		};
		expect(await postOrg(olga, renewed)).toBe(204);
		const { record, key } = await createMembershipKey(
			olga.userId,
			org,
			userKey,
			3
		);
		const first = {
			...(await membershipBody(olga, { org: true }, [])),
			...record,
			org: { keyId: 2, from: record.publicKey, wrap: wrap() },
			vouches: await vouchesOfKey(
				...([olga.id, 3, record.publicKey, by.membership] as const)
			),
		};
		expect(await postMembership(olga, first)).toBe(204);
		by.membership = key;
		const next = await createOrgKey();
		const second = {
			...(await orgBody(olga, [olga, adam], [])),
			publicKey: next.publicKey,
			vouches: await vouchesOfKey('org', 3, next.publicKey, between),
		};
		expect(await postOrg(olga, second)).toBe(204);

		// Each only from the key of its subject which is pinned by then
		const told = await vouchesOf(mia);
		expect(told.map((v) => [v.subject, v.keyId])).toEqual([
			['org', 2],
			[olga.id, 3],
			['org', 3],
		]);
		for (const { subject, keyId, from, wrap } of told) {
			expect([subject, from]).toEqual([subject, pins.get(subject)]);
			pins.set(
				subject,
				await openVouch(org, subject, keyId, wrap, from, {
					memberId: mia.id,
					key: reader.membership,
				})
			);
		}
		expect(Object.fromEntries(pins)).toEqual({
			[olga.id]: record.publicKey,
			org: next.publicKey,
		});
	});

	it.each(['is reset', 'is reset and removed'])(
		'a vault waits for a new org key once its only holder %s',
		async (how) => {
			await Client.create(adam);
			await Client.create(olga);
			const me = await Client.create(mia);
			const old = await createOrgKey();
			const put = async (who: Member, over: object) =>
				result(
					call('PUT', `orgs/${org}/keys`, who.headers, {
						from: who.key,
						wrap: wrap(),
						...over,
					})
				);
			expect(await put(adam, { publicKey: old.publicKey })).toBe(204);
			await newVault(mia, 'v', true);
			expect(await reset(adam)).toBe(204);
			if (how !== 'is reset')
				expect(await removeMember(olga, adam)).toBe(204);
			expect(await stale()).toMatchObject({ org: true });

			const body = await vaultBody(mia, 'v', [mia, 'org']);
			expect(await postRenewal(mia, 'v', body)).toBe('409 R-ORD');
			const path = `vaults/${id('v')}/renew`;
			expect(await result(call('GET', path, mia.headers))).toBe(
				'409 R-ORD'
			);
			const next = await createOrgKey();
			const replaced = {
				keyId: 2,
				publicKey: next.publicKey,
			};
			expect(await put(olga, replaced)).toBe(204);
			expect(await stale()).toMatchObject({ org: false });
			expect(await renewVault(mia, 'v', [mia])).toBe(204);

			// The org gets the new vault key by a request
			const res = await call(
				'GET',
				`orgs/${org}/key-requests`,
				mia.headers
			);
			const [request] =
				res.json<
					{ id: string; keyVersion: number; publicKey: string }[]
				>();
			expect(request).toMatchObject({
				keyVersion: 2,
				publicKey: next.publicKey,
			});
			const { raw } = await createSharedVault('', id('v'));
			const sent = await sealFor.vault(
				me,
				{ id: id('v'), raw },
				2,
				request!.publicKey
			);
			expect(
				await result(
					call(
						'POST',
						`key-requests/${request!.id}/fulfill`,
						mia.headers,
						{
							keyId: 2,
							keyVersion: 2,
							...sent,
						}
					)
				)
			).toBe(204);
			const grant = await prisma.vaultGrant.findFirstOrThrow({
				where: { granteeType: 'org' },
			});
			const open = (recipient: KeyPair) =>
				openVaultKey(
					id('v'),
					{ from: grant.from, version: 2, key: grant.wrap },
					recipient
				);
			expect((await open(next)).raw).toEqual(raw);
			await expect(open(old)).rejects.toThrow();
		}
	);
});

it('keeps another organisation of the same person as it is', async () => {
	const there = await join(mia, await newOrg('B'), 'owner');
	await newVault(there, 'w');
	const body = await membershipBody(mia, {}, [olga, adam]);
	expect(await postMembership(mia, body)).toBe(204);
	expect(await membershipKeyOf(there)).toMatchObject({ keyId: 1 });
	expect(await vaultOf('w')).toMatchObject({ keyStale: false });
});
