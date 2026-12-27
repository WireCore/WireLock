import {
	createMembershipKey,
	createSharedVault,
	createTeamKey,
	openItem,
	openMembershipKey,
	openTeamKey,
	openVaultKey,
	randomId,
	sealItem,
	wrapTeamKey,
	wrapVaultKey,
} from '@wirelock/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import type { SyncAnswer } from '../src/services/SyncService.js';
import { signUp, bearerOf } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { queued } from './helpers/locks.js';
import {
	addOrgKey,
	addToTeam,
	base64,
	call,
	give,
	giveTeamKey,
	logOf,
	memberGrant,
	newMember,
	newOrg,
	newTeam,
	newVault,
	postTeam,
	postVault,
	removeFromTeam,
	removeMember,
	result,
	setPolicy,
	setRole,
	setTeamRight,
	share,
	shareTeam,
	teamGrant,
	userKey,
	vaultOf,
	withdraw,
	withdrawTeam,
	wrap,
	type Member,
} from './helpers/orgs.js';
import { Device, id, item, post, removeVault, send } from './helpers/sync.js';

const original = { ...env, AUTH_MODE: undefined };
afterEach(() => void Object.assign(env, original));

let org: string;
let olga: Member;
let mia: Member;
beforeEach(async () => {
	await resetDb();
	org = await newOrg();
	olga = await newMember('olga', org, 'owner');
	mia = await newMember('mia', org);
});

interface Request {
	id: string;
	kind: string;
	teamId?: string;
	memberId?: string;
}
async function requestsFor(who: Member) {
	const path = `orgs/${who.org}/key-requests`;
	const res = await call('GET', path, who.headers);
	expect(res.statusCode).toBe(200);
	return res.json<Request[]>();
}
const fulfill = (who: Member, request: { id: string }, over: object = {}) =>
	result(
		call('POST', `key-requests/${request.id}/fulfill`, who.headers, {
			keyId: 1,
			teamKeyId: 1,
			from: who.key,
			wrap: wrap(),
			...over,
		})
	);
const reset = (who: Member) => result(call('DELETE', 'keys/me', who.headers));
const putKey = (
	by: Member,
	team: string,
	keyId: number,
	grants: object[] = [teamGrant(by, by)]
) =>
	result(
		call('PUT', `teams/${id(team)}/keys`, by.headers, {
			keyId,
			publicKey: base64(32),
			grants,
		})
	);
const deleteTeam = (by: Member, team: string) =>
	result(call('DELETE', `teams/${id(team)}`, by.headers));
const rest = (who: Member, restingAt: Date | null = new Date()) =>
	prisma.member.update({ where: { id: who.id }, data: { restingAt } });

/// The way to each org vault, as sync has it: `write team`.
async function ways(who: Member) {
	const { vaults } = await new Device(who).page();
	return Object.fromEntries(
		vaults.flatMap(({ id, shared }) =>
			shared
				? [[id.replace(/-+$/, ''), `${shared.right} ${shared.via}`]]
				: []
		)
	);
}

/// Who holds the current key of a team, who waits for it, and whether it is stale.
async function keyOf(team: string) {
	const members = await prisma.member.findMany({ include: { user: true } });
	const nameOf = (memberId: string) =>
		members.find((m) => m.id === memberId)?.user.name ||
		members.find((m) => m.id === memberId)?.user.email.split('@')[0];
	const teamId = id(team);
	const wraps = await prisma.teamKeyGrant.findMany({ where: { teamId } });
	const requests = await prisma.keyRequest.findMany({ where: { teamId } });
	const key = await prisma.teamKey.findUnique({ where: { teamId } });
	return {
		holders: wraps.map((w) => nameOf(w.granteeId) ?? w.granteeType).sort(),
		waiting: requests.map((r) => nameOf(r.memberId) ?? 'org').sort(),
		stale: key?.stale,
	};
}
async function marked() {
	const vaults = await prisma.vault.findMany({ orderBy: { id: 'asc' } });
	const ids = (those: typeof vaults) =>
		those.map((v) => v.id.replace(/-+$/, ''));
	return {
		stale: ids(vaults.filter((v) => v.keyStale)),
		exposed: ids(vaults.filter((v) => v.exposedAt)),
	};
}
const refusal = async (answer: ReturnType<typeof call>) =>
	(await answer).json<object>();

it('opens a vault shared with a team for its second member, with real keys', async () => {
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
	const mine = await create(olga);
	await create(mia);

	const teamId = randomId();
	const teamKey = await createTeamKey();
	const seal = (memberId: string, recipient: string) =>
		wrapTeamKey(
			teamId,
			1,
			{ type: 'member', id: memberId },
			teamKey,
			mine,
			recipient
		);
	const grants = [
		{ ...teamGrant(olga, olga), wrap: await seal(olga.id, olga.key) },
	];
	const key = { publicKey: teamKey.publicKey, grants };
	expect(await postTeam(olga, 'Sales', [], { id: teamId, key })).toBe(204);
	expect(await addToTeam(olga, teamId, mia)).toBe(204);

	const [request, ...others] = await requestsFor(olga);
	expect(others).toEqual([]);
	expect(request).toEqual({
		id: expect.any(String) as string,
		kind: 'team_key',
		teamId,
		memberId: mia.id,
		keyId: 1,
		publicKey: mia.key,
		teamKeyId: 1,
	});
	const sent = { wrap: await seal(mia.id, mia.key) };
	expect(await fulfill(olga, request!, sent)).toBe(204);

	const made = await createSharedVault('Marketing');
	const own = await wrapVaultKey(made.id, 1, made.raw, mine, olga.key);
	const res = await postVault(
		olga,
		'',
		[{ ...memberGrant(olga, olga, 'manage'), wrap: own }],
		{ id: made.id, name: made.name }
	);
	olga.epochs[made.id] = res.json<{ epoch: string }>().epoch;
	const forTeam = await wrapVaultKey(
		made.id,
		1,
		made.raw,
		mine,
		teamKey.publicKey
	);
	const over = { granteeId: teamId, wrap: forTeam };
	expect(await shareTeam(olga, made.id, '', 'read', over)).toBe(204);
	const content = {
		type: 'note',
		parentId: null,
		createdAt: 1,
		content: 'Hello',
	} as const;
	const itemId = randomId();
	const entry = await sealItem(made.id, made.key, itemId, content);
	const change = { kind: 'item', id: itemId, revision: 0, t: null, ...entry };
	expect(await send(olga, change)).toMatchObject([{ ok: true }]);

	// Only from what the sync has for her
	const answer = await new Device(mia).page();
	const { key: record, teams } = answer.orgs[0]!;
	const membership = await openMembershipKey(
		mia.userId,
		org,
		record!,
		userKey
	);
	const vault = answer.vaults.find((v) => v.id === made.id)!;
	const { from, version, via, team } = vault.shared!;
	expect([from, via, team]).toEqual([olga.key, 'team', teamId]);
	const found = teams!.find((t) => t.id === team)!;
	const opened = await openTeamKey(
		teamId,
		found.key!.keyId,
		{ type: 'member', id: mia.id },
		found.own!.wrap,
		membership,
		found.own!.from,
		found.key!.publicKey
	);
	const vaultKey = await openVaultKey(
		made.id,
		{ from, version, key: vault.key },
		opened
	);
	const { v, k, d, kv } = vault.items[0]!;
	expect(
		await openItem(itemId, { v, k: k!, d: d! }, vaultKey.key, kv)
	).toMatchObject(content);

	// From now on without the sender
	const adopted = await wrapTeamKey(
		teamId,
		1,
		{ type: 'member', id: mia.id },
		opened,
		membership,
		mia.key
	);
	const body = { keyId: 1, from: mia.key, wrap: adopted };
	const path = `teams/${teamId}/keys/mine`;
	expect(await result(call('PUT', path, mia.headers, body))).toBe(204);
	const again = (await new Device(mia).page()).orgs[0]!.teams![0]!;
	expect(again.own).toEqual({ from: mia.key, wrap: adopted });
});

describe('the routes', () => {
	/// Each with who may use it and its answer then.
	const routes = (by: Member, who: Member) =>
		[
			['member', 'GET', `orgs/${org}/teams`, undefined, 200],
			[
				'admin',
				'POST',
				`orgs/${org}/teams`,
				{
					id: id(`new-${by.name}`),
					name: 'New',
					key: {
						publicKey: base64(32),
						grants: [teamGrant(by, by)],
					},
				},
				204,
			],
			['admin', 'PATCH', `teams/${id('t')}`, { name: 'Other' }, 204],
			[
				'admin',
				'POST',
				`teams/${id('t')}/members/${who.id}`,
				undefined,
				204,
			],
			[
				'admin',
				'DELETE',
				`teams/${id('t')}/members/${who.id}`,
				undefined,
				204,
			],
			[
				'admin',
				'PUT',
				`teams/${id('t')}/keys`,
				{
					keyId: 2,
					publicKey: base64(32),
					grants: [teamGrant(olga, olga)],
				},
				'409 T-KE',
			],
			[
				'member',
				'PUT',
				`teams/${id('t')}/keys/mine`,
				{ keyId: 1, from: by.key, wrap: wrap() },
				'404 NF',
			],
			['admin', 'DELETE', `teams/${id('empty')}`, undefined, 204],
		] as const;
	const all = async (by: Member, who: Member) => {
		const answers: (string | number)[] = [];
		for (const [, method, path, body] of routes(by, who))
			answers.push(await result(call(method, path, by.headers, body)));
		return answers;
	};
	let max: Member;
	beforeEach(async () => {
		max = await newMember('max', org);
		await newTeam(olga, 't');
		await newTeam(olga, 'empty');
	});

	it('depend on the role', async () => {
		const adam = await newMember('adam', org, 'admin');
		const expected = routes(adam, max);
		expect(await all(mia, max)).toEqual(
			expected.map(([least, , , , answer]) =>
				least === 'member' ? answer : '403 A-NATR'
			)
		);
		expect(await all(adam, max)).toEqual(
			expected.map(([, , , , answer]) => answer)
		);
	});

	it('hide the teams from others and while the membership rests', async () => {
		const eve = await newMember('eve', await newOrg('B'), 'owner');
		const nothing = Array(8).fill('404 NF');
		expect(await all(eve, max)).toEqual(nothing);
		await rest(olga);
		expect(await all(olga, max)).toEqual(nothing);
		const nobody = { ...olga, headers: {} };
		expect(await all(nobody, max)).toEqual(Array(8).fill('401 A-UA'));
	});

	it('need a proof where keys are sent', async () => {
		await prisma.sessionKeyProof.deleteMany();
		const answers = await all(olga, max);
		expect(answers).toEqual([
			200,
			'403 K-PR',
			204,
			204,
			204,
			'403 K-PR',
			'403 K-PR',
			204,
		]);
	});

	it('leave teams to WireCloud in its mode, but not their keys', async () => {
		await newVault(olga, 'v');
		const teamId = '1b4e28ba-2fa1-4d2b-883f-0016d3cca427';
		await prisma.team.create({
			data: {
				id: teamId,
				organizationId: org,
				name: 'Cloud',
				members: {
					create: [{ userId: olga.userId }, { userId: mia.userId }],
				},
			},
		});
		Object.assign(env, { AUTH_MODE: 'wirecloud' });
		expect(await all(olga, max)).toEqual([
			200,
			...Array<string>(4).fill('403 WC-MG'),
			'409 T-KE',
			204,
			'403 WC-MG',
		]);
		const over = { granteeId: teamId };
		expect(await shareTeam(olga, 'v', '', 'read', over)).toBe('409 T-VER');
		const key = {
			keyId: 1,
			publicKey: base64(32),
			grants: [teamGrant(olga, olga)],
		};
		const path = `teams/${teamId}/keys`;
		expect(await result(call('PUT', path, olga.headers, key))).toBe(204);
		const [request] = await requestsFor(olga);
		expect(request).toMatchObject({ teamId, memberId: mia.id });
		expect(await fulfill(olga, request!)).toBe(204);
		expect(await shareTeam(olga, 'v', '', 'read', over)).toBe(204);
		expect(await ways(mia)).toEqual({ v: 'read team' });
	});

	it('take only ids of the right form', async () => {
		for (const path of ['teams/x', `teams/${id('t')}/members/x`])
			expect(await result(call('DELETE', path, olga.headers))).toBe(
				'400 V-IP'
			);
		// Ids differ in upper and lower case
		expect(await deleteTeam(olga, 'T')).toBe('404 NF');
	});
});

describe('creating a team', () => {
	it('puts who has a wrap for themselves into it', async () => {
		expect(await postTeam(olga, 't')).toBe(204);
		expect(await keyOf('t')).toEqual({
			holders: ['olga'],
			waiting: [],
			stale: false,
		});
		expect(await prisma.teamMember.findMany()).toEqual([
			{ teamId: id('t'), userId: olga.userId },
		]);
		expect(await postTeam(olga, 't')).toBe('409 EX');
		expect(await logOf(org, 'team')).toEqual([
			{
				actorId: olga.userId,
				action: 'team.create',
				data: { teamId: id('t'), keyId: 1 },
			},
		]);
	});

	it('needs exactly the wraps that belong to it', async () => {
		const own = teamGrant(olga, olga);
		const forOrg = teamGrant(olga);
		const post = (...grants: object[]) => postTeam(olga, 't', grants);
		const bad = '400 V-IP';
		expect(await post(own, own)).toBe(bad);
		expect(await post(teamGrant(olga, mia))).toBe(bad);
		expect(await post({ ...own, from: mia.key })).toBe(bad);
		expect(await post({ ...own, wrap: wrap(48) })).toBe(bad);
		expect(await post({ ...own, keyId: 2 })).toBe('409 M-VER');
		// Nobody would have the key
		const body = {
			id: id('t'),
			name: 't',
			key: { publicKey: base64(32), grants: [] },
		};
		expect(
			await refusal(call('POST', `orgs/${org}/teams`, olga.headers, body))
		).toEqual({ code: 'T-LK', teamIds: [id('t')] });
		expect(await post(own, forOrg)).toBe('409 O-VER');
		await addOrgKey(olga);
		expect(await post({ ...forOrg, keyId: 2 })).toBe('409 O-VER');
		expect(await post({ ...forOrg, granteeId: 'x' })).toBe(bad);
		expect(await post({ ...forOrg, from: mia.key })).toBe(bad);
		// The org key is held, so nobody has to be in the team
		expect(await post(forOrg)).toBe(204);
		expect(await prisma.teamMember.count()).toBe(0);
		// Not by anybody any more
		await prisma.orgKeyGrant.deleteMany();
		expect(await postTeam(olga, 'u', [forOrg])).toBe('409 T-LK');
		expect(await postTeam(olga, 'u', [own, forOrg])).toBe(204);
		await prisma.membershipKey.deleteMany();
		expect(await postTeam(olga, 'x')).toBe('409 M-NF');
	});

	it('asks for the wrap of the org if it does not come along', async () => {
		await addOrgKey(olga);
		expect(await postTeam(olga, 't', [teamGrant(olga, olga)])).toBe(204);
		expect(await prisma.keyRequest.findMany()).toMatchObject([
			{ kind: 'team_org', teamId: id('t') },
		]);
	});

	it('stops at 200, also of two at once', async () => {
		await prisma.team.createMany({
			data: Array.from({ length: 199 }, (_, i) => ({
				id: id(`${i}`),
				organizationId: org,
				name: 't',
			})),
		});
		const adam = await newMember('adam', org, 'admin');
		expect(
			await queued(
				{ id: org },
				() => postTeam(olga, 'a'),
				() => postTeam(adam, 'b')
			)
		).toEqual([204, '409 T-FL']);
	});

	it('keeps the names out of the log', async () => {
		await newTeam(olga, 't', [mia]);
		const path = `teams/${id('t')}`;
		const name = 'Secret plans';
		expect(await result(call('PATCH', path, olga.headers, { name }))).toBe(
			204
		);
		expect(await prisma.team.findFirst()).toMatchObject({ name });
		expect(
			await result(call('PATCH', path, olga.headers, { name: ' ' }))
		).toBe('400 V-IP');
		const log = await logOf(org, '');
		expect(log.map((e) => e.action)).toContain('team.rename');
		expect(JSON.stringify(log)).not.toContain('Secret');
	});
});

describe('members of a team', () => {
	it('come in without a key, which is requested for them', async () => {
		await newTeam(olga, 't');
		await newVault(olga, 'v');
		expect(await shareTeam(olga, 'v', 't', 'write')).toBe(204);
		expect(await addToTeam(olga, 't', mia)).toBe(204);
		// Once more changes nothing
		expect(await addToTeam(olga, 't', mia)).toBe(204);
		expect(await keyOf('t')).toEqual({
			holders: ['olga'],
			waiting: ['mia'],
			stale: false,
		});
		// Without the key there is no vault
		expect(await ways(mia)).toEqual({});
		const grants = `vaults/${id('v')}/grants`;
		expect(await result(call('GET', grants, mia.headers))).toBe('404 NF');
		expect(await giveTeamKey(olga, 't', mia)).toBe(204);
		expect(await ways(mia)).toEqual({ v: 'write team' });
		expect(await logOf(org, 'team')).toEqual([
			expect.objectContaining({ action: 'team.create' }),
			{
				actorId: olga.userId,
				action: 'team.add',
				data: { teamId: id('t'), memberId: mia.id },
			},
			{
				actorId: olga.userId,
				action: 'teamkey.give',
				data: {
					teamId: id('t'),
					granteeType: 'member',
					granteeId: mia.id,
					keyId: 1,
				},
			},
		]);
	});

	it('are members of the organisation', async () => {
		await newTeam(olga, 't');
		const eve = await newMember('eve', await newOrg('B'));
		expect(await addToTeam(olga, 't', eve)).toBe('404 NF');
		expect(await addToTeam(olga, 'u', mia)).toBe('404 NF');
		expect(await removeFromTeam(olga, 't', mia)).toBe('404 NF');
		expect(await prisma.teamMember.count()).toBe(1);
	});

	it('lose key, request and vaults when they go', async () => {
		const max = await newMember('max', org);
		await newTeam(olga, 't', [mia]);
		await addToTeam(olga, 't', max);
		await newVault(olga, 'v');
		await shareTeam(olga, 'v', 't', 'read');
		// Never had the key: nothing to be stale
		expect(await removeFromTeam(max, 't', max)).toBe(204);
		expect(await keyOf('t')).toEqual({
			holders: ['mia', 'olga'],
			waiting: [],
			stale: false,
		});
		expect(await marked()).toEqual({ stale: [], exposed: [] });
		const device = new Device(mia);
		await device.sync();
		const { seq } = await vaultOf('v');
		expect(await removeFromTeam(olga, 't', mia)).toBe(204);
		expect(await keyOf('t')).toEqual({
			holders: ['olga'],
			waiting: [],
			stale: true,
		});
		expect(await marked()).toEqual({ stale: ['v'], exposed: ['v'] });
		expect((await vaultOf('v')).seq).toBe(seq + 1);
		expect((await device.page()).lostVaults).toEqual([id('v')]);
		// Coming back does not bring the old wrap back
		await addToTeam(olga, 't', mia);
		expect(await ways(mia)).toEqual({});
		expect(
			(await logOf(org, 'team.remove', 'teamkey.lose')).slice(1)
		).toEqual([
			{
				actorId: olga.userId,
				action: 'teamkey.lose',
				data: { teamId: id('t'), memberId: mia.id, keyId: 1 },
			},
			{
				actorId: olga.userId,
				action: 'team.remove',
				data: { teamId: id('t'), memberId: mia.id },
			},
		]);
	});

	it('leave all teams with the organisation, but not as a plain member', async () => {
		const adam = await newMember('adam', org, 'admin');
		await newTeam(olga, 't', [adam]);
		await newTeam(olga, 'u', [adam, mia]);
		await newVault(olga, 'v');
		await shareTeam(olga, 'v', 't', 'write');
		await addOrgKey(olga, adam);
		expect(await setRole(olga, adam, 'member')).toBe(204);
		expect(await ways(adam)).toEqual({ v: 'write team' });
		expect(await removeMember(olga, adam)).toBe(204);
		expect((await keyOf('t')).holders).toEqual(['olga']);
		expect(await keyOf('u')).toMatchObject({
			holders: ['mia', 'olga'],
			stale: true,
		});
		expect(
			await prisma.teamMember.count({ where: { userId: adam.userId } })
		).toBe(0);
		expect(await marked()).toEqual({ stale: ['v'], exposed: ['v'] });
	});

	it('keep their requests when they lose the org key', async () => {
		const adam = await newMember('adam', org, 'admin');
		await addOrgKey(olga, adam);
		await newTeam(olga, 't', [], true);
		await addToTeam(olga, 't', adam);
		expect(await setRole(olga, adam, 'member')).toBe(204);
		expect(await keyOf('t')).toMatchObject({
			waiting: ['adam'],
			// They could open the wrap for the org
			stale: true,
		});
	});
});

describe('requests', () => {
	it('come with a membership key, also after a reset', async () => {
		await newTeam(olga, 't', [mia]);
		await prisma.membershipKey.delete({ where: { memberId: mia.id } });
		await prisma.teamKeyGrant.deleteMany({ where: { granteeId: mia.id } });
		await prisma.member.update({
			where: { id: mia.id },
			data: { lastKeyId: 1 },
		});
		expect(await keyOf('t')).toMatchObject({ waiting: [] });
		const key = { keyId: 2, publicKey: base64(32), wrap: wrap() };
		const path = `orgs/${org}/membership-key`;
		expect(await result(call('PUT', path, mia.headers, key))).toBe(204);
		const [request] = await requestsFor(olga);
		expect(request).toMatchObject({
			kind: 'team_key',
			memberId: mia.id,
			keyId: 2,
			publicKey: key.publicKey,
		});
		// The wrap for the key before
		expect(await fulfill(olga, request!)).toBe('409 M-VER');
		expect(await fulfill(olga, request!, { keyId: 2 })).toBe(204);
	});

	it('are for who has the key: in the team, or by the org key', async () => {
		const adam = await newMember('adam', org, 'admin');
		const max = await newMember('max', org);
		await newTeam(olga, 't', [mia]);
		await addToTeam(olga, 't', max);
		const teamKeys = async (who: Member) =>
			(await requestsFor(who)).filter((r) => r.kind === 'team_key');
		const [request] = await teamKeys(mia);
		expect(await teamKeys(olga)).toEqual([request]);
		for (const who of [adam, max]) {
			expect(await teamKeys(who)).toEqual([]);
			expect(await fulfill(who, request!)).toBe('403 A-NATR');
		}
		// The org key alone does not do it
		await addOrgKey(adam);
		expect(await teamKeys(adam)).toEqual([]);
		expect(await fulfill(adam, request!)).toBe('403 A-NATR');
		const [forOrg] = (await requestsFor(mia)).filter(
			(r) => r.kind === 'team_org'
		);
		const { publicKey } = await prisma.orgKey.findFirstOrThrow();
		expect(forOrg).toEqual({
			id: expect.any(String) as string,
			kind: 'team_org',
			teamId: id('t'),
			keyId: 1,
			publicKey,
			teamKeyId: 1,
		});
		expect(await fulfill(adam, forOrg!)).toBe('403 A-NATR');
		expect(await fulfill(mia, forOrg!, { keyId: 2 })).toBe('409 O-VER');
		expect(await fulfill(mia, forOrg!, { teamKeyId: 2 })).toBe('409 T-VER');
		expect(await fulfill(mia, forOrg!)).toBe(204);
		expect(await fulfill(mia, forOrg!)).toBe('404 NF');
		expect(await teamKeys(adam)).toEqual([request]);
		const sync = await new Device(adam).page();
		// With that of `olga` for the org key
		expect(sync.orgs[0]!.requests).toBe(2);

		expect(await fulfill(adam, request!, { from: mia.key })).toBe(
			'400 V-IP'
		);
		const noTeam = { teamKeyId: undefined };
		expect(await fulfill(adam, request!, noTeam)).toBe('400 V-IP');
		expect(await fulfill(adam, request!, { teamKeyId: 2 })).toBe(
			'409 T-VER'
		);
		expect(await fulfill(adam, request!)).toBe(204);
		expect(await fulfill(olga, request!)).toBe('404 NF');
		expect((await keyOf('t')).holders).toEqual([
			'max',
			'mia',
			'olga',
			'org',
		]);
		// Nobody gets a vault by the wrap for the org
		await newVault(olga, 'w', true);
		await prisma.vaultGrant.deleteMany({ where: { granteeType: 'org' } });
		await shareTeam(olga, 'w', 't', 'manage');
		expect(await ways(adam)).toEqual({});
	});

	it('for the org come and go with the policy', async () => {
		await newTeam(olga, 't');
		await addOrgKey(olga);
		expect((await keyOf('t')).waiting).toEqual(['org']);
		expect(await setPolicy(olga, false)).toBe(204);
		expect((await keyOf('t')).waiting).toEqual([]);
		expect(await setPolicy(olga, true)).toBe(204);
		const [request] = await requestsFor(olga);
		expect(await fulfill(olga, request!)).toBe(204);
		expect(await setPolicy(olga, false)).toBe(204);
		expect(await keyOf('t')).toEqual({
			holders: ['olga'],
			waiting: [],
			stale: true,
		});
	});

	it('for the org are not spared by a wrap of an older key', async () => {
		await newTeam(olga, 't');
		await addOrgKey(olga);
		const [request] = await requestsFor(olga);
		expect(await fulfill(olga, request!)).toBe(204);
		await prisma.teamKey.updateMany({ data: { keyId: 2 } });
		await prisma.orgKey.updateMany({ data: { adminsSeeAll: false } });
		await prisma.teamKeyGrant.updateMany({
			where: { granteeType: 'member' },
			data: { keyId: 2 },
		});
		const old = { teamId: id('t'), keyId: 1, from: '', wrap: '' };
		await prisma.teamKeyGrant.deleteMany({
			where: { granteeType: 'org' },
		});
		await prisma.teamKeyGrant.create({
			data: { ...old, granteeType: 'org', granteeId: org },
		});
		expect(await setPolicy(olga, true)).toBe(204);
		expect(await requestsFor(olga)).toMatchObject([
			{ kind: 'team_org', teamId: id('t'), teamKeyId: 2 },
		]);
	});

	it('come in pages with the others', async () => {
		await newTeam(olga, 't');
		await addOrgKey(olga);
		const people = Array.from({ length: 60 }, (_, i) => `p${i}`);
		await prisma.user.createMany({
			data: people.map((p) => ({ id: p, name: p, email: p })),
		});
		await prisma.member.createMany({
			data: people.map((p) => ({
				id: id(p),
				organizationId: org,
				userId: p,
				role: 'member',
			})),
		});
		await prisma.membershipKey.createMany({
			data: people.map((p) => ({
				memberId: id(p),
				keyId: 1,
				publicKey: base64(32),
				wrap: '',
			})),
		});
		await prisma.teamMember.createMany({
			data: people.map((userId) => ({ teamId: id('t'), userId })),
		});
		await prisma.keyRequest.createMany({
			data: people.map((p) => ({
				kind: 'team_key',
				organizationId: org,
				teamId: id('t'),
				memberId: id(p),
				keyId: 1,
			})),
		});
		const first = await requestsFor(olga);
		const path = `orgs/${org}/key-requests?after=${first.at(-1)!.id}`;
		const rest = (await call('GET', path, olga.headers)).json<Request[]>();
		expect([first.length, rest.length]).toEqual([50, 11]);
		expect(
			new Set([...first, ...rest].map((r) => r.memberId ?? r.kind)).size
		).toBe(61);
	});
});

describe('the last one with the key of a team', () => {
	const refused = { code: 'T-LK', teamIds: [id('t')] };
	const leaveTeam = (who: Member) =>
		call('DELETE', `teams/${id('t')}/members/${who.id}`, who.headers);
	const leaveOrg = (who: Member) =>
		call('DELETE', `orgs/${org}/members/${who.id}`, who.headers);
	const policyOff = () =>
		call('PATCH', `orgs/${org}/policy`, olga.headers, {
			adminsSeeAll: false,
		});
	/// As if the key had been: nothing is shared with a team whose key is stale.
	const renewed = () => prisma.teamKey.updateMany({ data: { stale: false } });
	/// `mia` alone has the key, `max` is in the team too.
	async function withMax() {
		const max = await newMember('max', org);
		await newTeam(olga, 't', [mia]);
		await addToTeam(olga, 't', max);
		expect(await removeFromTeam(olga, 't', olga)).toBe(204);
		await renewed();
		return max;
	}

	it('stays while others are in it', async () => {
		const max = await withMax();
		await newVault(mia, 'v');
		expect(await shareTeam(mia, 'v', 't', 'manage')).toBe(204);
		await give(mia, 'v', olga, 'manage');
		expect(await refusal(leaveTeam(mia))).toEqual(refused);
		expect(await refusal(leaveOrg(mia))).toEqual(refused);
		expect(await removeMember(olga, mia)).toBe('409 T-LK');
		expect(await removeFromTeam(olga, 't', mia)).toBe('409 T-LK');
		expect((await keyOf('t')).holders).toEqual(['mia']);
		expect(await marked()).toEqual({ stale: [], exposed: [] });
		// Who has no key may go, and a resting one with it counts
		await giveTeamKey(mia, 't', max);
		await rest(max);
		expect(await removeFromTeam(mia, 't', mia)).toBe(204);
		await rest(max, null);
		// Nobody is left behind
		expect(await removeFromTeam(max, 't', max)).toBe(204);
		expect(await keyOf('t')).toMatchObject({ holders: [], stale: true });
	});

	it('may go while the org has it, by who holds the org key', async () => {
		await addOrgKey(olga);
		const max = await newMember('max', org);
		await newTeam(olga, 't', [mia], true);
		await addToTeam(olga, 't', max);
		await removeFromTeam(olga, 't', olga);
		await prisma.orgKeyGrant.updateMany({ data: { keyId: 9 } });
		expect(await refusal(leaveTeam(mia))).toEqual(refused);
		await prisma.orgKeyGrant.updateMany({ data: { keyId: 1 } });
		expect((await leaveTeam(mia)).statusCode).toBe(204);
		// Now the policy cannot take it
		expect(await refusal(policyOff())).toEqual(refused);
		expect(await prisma.orgKey.findFirst()).toMatchObject({
			adminsSeeAll: true,
		});
		expect((await keyOf('t')).holders).toEqual(['org']);
		await giveTeamKey(olga, 't', max);
		expect((await policyOff()).statusCode).toBe(204);
	});

	it('is told before the vaults, which count too', async () => {
		await addOrgKey(olga);
		await newTeam(olga, 't', [mia], true);
		await removeFromTeam(olga, 't', olga);
		await newVault(olga, 'v', true);
		await prisma.vaultGrant.deleteMany({ where: { granteeType: 'org' } });
		await renewed();
		await shareTeam(olga, 'v', 't', 'manage');
		expect(await withdraw(olga, 'v', olga)).toBe(204);
		// The org has the team key, but that gives nobody the vault
		const max = await newMember('max', org);
		await addToTeam(olga, 't', max);
		const lost = { code: 'O-LM', vaultIds: [id('v')] };
		expect(await refusal(leaveTeam(mia))).toEqual(lost);
		expect(await refusal(leaveOrg(mia))).toEqual(lost);
		expect(await setTeamRight(mia, 'v', 't', 'write')).toBe('409 O-LM');
		expect(await withdrawTeam(mia, 'v', 't')).toBe('409 O-LM');
		await prisma.teamKeyGrant.deleteMany({ where: { granteeType: 'org' } });
		expect(await refusal(leaveTeam(mia))).toEqual(refused);
		await giveTeamKey(mia, 't', max);
		expect((await leaveTeam(mia)).statusCode).toBe(204);
		expect(await ways(max)).toEqual({ v: 'manage team' });
	});

	it('is one of two who are removed at once', async () => {
		const max = await withMax();
		await giveTeamKey(mia, 't', max);
		const eve = await newMember('eve', org);
		await addToTeam(olga, 't', eve);
		const adam = await newMember('adam', org, 'admin');
		expect(
			await queued(
				{ id: org },
				() => removeFromTeam(olga, 't', mia),
				() => removeMember(adam, max)
			)
		).toEqual([204, '409 T-LK']);
		expect((await keyOf('t')).holders).toEqual(['max']);
	});

	it('may be lost by a reset, and then a manager makes another key', async () => {
		const max = await withMax();
		await newVault(max, 'v');
		await newVault(mia, 'w');
		await shareTeam(max, 'v', 't', 'read');
		await shareTeam(mia, 'w', 't', 'manage');
		expect(await putKey(olga, 't', 2, [])).toBe('409 T-KE');
		expect(await reset(mia)).toBe(204);
		expect(await keyOf('t')).toMatchObject({
			holders: [],
			waiting: ['max'],
		});
		expect(await marked()).toEqual({ stale: ['v', 'w'], exposed: [] });
		expect(
			await prisma.teamMember.count({ where: { userId: mia.userId } })
		).toBe(1);
		// Who has no key may still go
		const eve = await newMember('eve', org);
		await addToTeam(olga, 't', eve);
		expect(await removeFromTeam(eve, 't', eve)).toBe(204);
		// `olga` is not in the team
		expect(await putKey(olga, 't', 2)).toBe('400 V-IP');
		expect(await putKey(olga, 't', 2, [])).toBe('409 T-LK');
		await addToTeam(olga, 't', olga);
		expect(await putKey(olga, 't', 1)).toBe('409 T-VER');
		expect(await putKey(olga, 't', 2)).toBe(204);
		expect(await prisma.teamKey.findFirst()).toMatchObject({ keyId: 2 });
		expect(await keyOf('t')).toEqual({
			holders: ['olga'],
			waiting: ['max'],
			stale: false,
		});
		expect(
			await prisma.vaultGrant.count({ where: { granteeType: 'team' } })
		).toBe(0);
		expect(await putKey(olga, 't', 3)).toBe('409 T-KE');
		// The request is for the new key
		const [request] = await requestsFor(olga);
		expect(await fulfill(olga, request!)).toBe('409 T-VER');
		expect(await fulfill(olga, request!, { teamKeyId: 2 })).toBe(204);
		// An old vault key wrapped for the key before
		expect(await shareTeam(max, 'v', 't', 'read')).toBe('409 T-VER');
	});

	it('marks the key after a reset, whoever still holds it', async () => {
		await newTeam(olga, 't', [mia]);
		await newTeam(olga, 'u');
		expect(await reset(olga)).toBe(204);
		// Also where nobody is left who could renew it
		expect(await keyOf('u')).toMatchObject({ holders: [], stale: true });
		expect(await keyOf('t')).toEqual({
			holders: ['mia'],
			waiting: [],
			stale: true,
		});
	});

	it('marks both when one person held the org key and that of the team', async () => {
		await addOrgKey(olga);
		await newTeam(olga, 't', [], true);
		expect(await reset(olga)).toBe(204);
		expect(await keyOf('t')).toEqual({
			holders: ['org'],
			waiting: [],
			stale: true,
		});
		const { stale } = await prisma.orgKey.findFirstOrThrow();
		expect(stale).toBe(true);
	});

	it('is the org for an empty team, which the policy cannot take', async () => {
		await addOrgKey(olga);
		expect(await postTeam(olga, 't', [teamGrant(olga)])).toBe(204);
		expect(await refusal(policyOff())).toEqual(refused);
		expect(await deleteTeam(olga, 't')).toBe(204);
		expect((await policyOff()).statusCode).toBe(204);
	});
});

describe('vaults of a team', () => {
	beforeEach(async () => {
		await newTeam(olga, 't', [mia]);
		await newVault(olga, 'v');
	});

	it('are shared once, for the current keys', async () => {
		const max = await newMember('max', org);
		expect(await shareTeam(max, 'v', 't', 'read')).toBe('404 NF');
		await give(olga, 'v', max, 'write');
		expect(await shareTeam(max, 'v', 't', 'read')).toBe('403 A-NATR');
		const bad = (over: object) => shareTeam(olga, 'v', 't', 'read', over);
		expect(await bad({ keyId: 2 })).toBe('409 T-VER');
		expect(await bad({ keyVersion: 2 })).toBe('409 V-VER');
		expect(await bad({ from: mia.key })).toBe('400 V-IP');
		expect(await bad({ granteeId: 'x' })).toBe('400 V-IP');
		expect(await bad({ granteeId: id('u') })).toBe('404 NF');
		const eve = await newMember('eve', await newOrg('B'), 'owner');
		await newTeam(eve, 'foreign');
		expect(await bad({ granteeId: id('foreign') })).toBe('404 NF');

		const { seq, revision } = await vaultOf('v');
		expect(await shareTeam(olga, 'v', 't', 'read')).toBe(204);
		const after = await vaultOf('v');
		expect(after.seq).toBe(seq + 1);
		expect(after.revision).toBeGreaterThan(revision);
		expect(await shareTeam(olga, 'v', 't', 'write')).toBe('409 G-EX');
		// Everyone with access sees it
		const path = `vaults/${id('v')}/grants`;
		for (const who of [olga, mia, max])
			expect(
				(await call('GET', path, who.headers)).json<object[]>()
			).toContainEqual({
				granteeType: 'team',
				granteeId: id('t'),
				right: 'read',
			});
	});

	it('get another right or are taken back, for all of the team', async () => {
		await shareTeam(olga, 'v', 't', 'read');
		const device = new Device(mia);
		await device.sync();
		expect(await setTeamRight(mia, 'v', 't', 'write')).toBe('403 A-NATR');
		expect(await setTeamRight(olga, 'v', 'u', 'write')).toBe('404 NF');
		expect(await setTeamRight(olga, 'v', 't', 'write')).toBe(204);
		const { vaults } = await device.page();
		expect(vaults[0]!.shared).toMatchObject({
			right: 'write',
			via: 'team',
			team: id('t'),
		});
		expect(await send(mia, item('x', 'v'))).toMatchObject([{ ok: false }]);
		mia.epochs = { ...olga.epochs, ...mia.epochs };
		expect(await send(mia, item('x', 'v'))).toMatchObject([{ ok: true }]);
		// Only a manager of the vault, unlike with an own grant
		expect(await withdrawTeam(mia, 'v', 't')).toBe('403 A-NATR');
		expect(await marked()).toEqual({ stale: [], exposed: [] });
		expect(await withdrawTeam(olga, 'v', 't')).toBe(204);
		expect(await withdrawTeam(olga, 'v', 't')).toBe('404 NF');
		expect(await marked()).toEqual({ stale: ['v'], exposed: ['v'] });
		expect((await device.page()).lostVaults).toEqual([id('v')]);
		expect(await logOf(org, 'grant.')).toEqual(
			[
				['give', { right: 'read' }],
				['change', { from: 'read', to: 'write' }],
				['withdraw', {}],
			].map(([what, data]) => ({
				actorId: olga.userId,
				action: `grant.${what as string}`,
				data: {
					vaultId: id('v'),
					granteeType: 'team',
					granteeId: id('t'),
					...(data as object),
				},
			}))
		);
	});

	it('come by the best of all ways, and go with the last one', async () => {
		await newTeam(olga, 'u', [mia]);
		const max = await newMember('max', org);
		await shareTeam(olga, 'v', 't', 'write');
		await shareTeam(olga, 'v', 'u', 'manage');
		await give(olga, 'v', mia, 'read');
		expect(await ways(mia)).toEqual({ v: 'manage team' });
		expect(await ways(max)).toEqual({});
		const device = new Device(mia);
		const shared = async () => {
			const answer = await device.page();
			return answer.vaults.find((v) => v.id === id('v'))?.shared;
		};
		expect(await shared()).toMatchObject({ team: id('u') });
		expect(await removeFromTeam(olga, 'u', mia)).toBe(204);
		expect(await shared()).toMatchObject({ right: 'write', team: id('t') });
		expect(await withdrawTeam(olga, 'v', 't')).toBe(204);
		expect(await shared()).toMatchObject({ right: 'read', via: 'member' });
		expect(await marked()).toEqual({ stale: [], exposed: [] });
		expect(await withdraw(olga, 'v', mia)).toBe(204);
		expect(await marked()).toEqual({ stale: ['v'], exposed: ['v'] });
	});

	it('are not reached by a team with the id of a member', async () => {
		const max = await newMember('max', org);
		await share(olga, 'v', max, 'manage');
		const adam = await newMember('adam', org, 'admin');
		expect(
			await postTeam(adam, 'x', [teamGrant(adam, adam)], { id: max.id })
		).toBe(204);
		expect(await ways(adam)).toEqual({});
		expect(await ways(max)).toEqual({ v: 'manage member' });
		// Nor does the member stand for the team
		const over = { granteeId: max.id };
		expect(await shareTeam(max, 'v', '', 'read', over)).toBe(204);
		expect(await ways(max)).toEqual({ v: 'manage member' });
		expect(await ways(adam)).toEqual({ v: 'read team' });
		// Nor as the last one who can manage a vault
		await newVault(adam, 'w');
		expect(await shareTeam(adam, 'w', '', 'manage', over)).toBe(204);
		expect(await withdraw(adam, 'w', adam)).toBe(204);
		const path = `teams/${max.id}/members/${adam.id}`;
		expect(await result(call('DELETE', path, adam.headers))).toBe(
			'409 O-LM'
		);
	});

	it('are none after an event that leaves the wrap behind', async () => {
		await shareTeam(olga, 'v', 't', 'read');
		expect(await ways(mia)).toEqual({ v: 'read team' });
		await prisma.teamMember.deleteMany({ where: { userId: mia.userId } });
		expect(await ways(mia)).toEqual({});
	});

	it('come again when only the team is another one', async () => {
		await newTeam(olga, 'u', [mia]);
		await shareTeam(olga, 'v', 't', 'read');
		await shareTeam(olga, 'v', 'u', 'read');
		const device = new Device(mia);
		const teamOf = async () =>
			(await device.page()).vaults.find((v) => v.id === id('v'))?.shared
				?.team;
		expect(await teamOf()).toBe(id('t'));
		// Its key opens the wrap, so the device has to know
		expect(await removeFromTeam(olga, 't', mia)).toBe(204);
		expect(await teamOf()).toBe(id('u'));
	});

	it('are none while the membership rests, and stay after it', async () => {
		await shareTeam(olga, 'v', 't', 'read');
		await rest(mia);
		expect(await ways(mia)).toEqual({});
		await rest(mia, null);
		expect(await ways(mia)).toEqual({ v: 'read team' });
	});

	it('leave a member of no team without a word of them', async () => {
		const max = await newMember('max', org);
		await shareTeam(olga, 'v', 't', 'read');
		const answer = await new Device(max).page();
		expect(answer.vaults.map((v) => v.id)).toEqual([id('max')]);
		expect(answer).not.toHaveProperty('lostVaults');
		expect(JSON.stringify(answer)).not.toContain(id('v'));
	});
});

describe('deleting a team', () => {
	it('needs its living vaults withdrawn, and takes the rest along', async () => {
		const max = await newMember('max', org);
		await newTeam(olga, 't', [mia]);
		await addToTeam(olga, 't', max);
		for (const name of ['v', 'w']) {
			await newVault(olga, name);
			await shareTeam(olga, name, 't', 'read');
		}
		const { revision, seq } = await vaultOf('w');
		await send(olga, removeVault('w', revision, seq));
		const path = `teams/${id('t')}`;
		expect(await refusal(call('DELETE', path, olga.headers))).toEqual({
			code: 'T-VG',
			vaultIds: [id('v')],
		});
		await withdrawTeam(olga, 'v', 't');
		expect(await deleteTeam(olga, 't')).toBe(204);
		expect(await deleteTeam(olga, 't')).toBe('404 NF');
		const left = [
			await prisma.teamKeyGrant.count(),
			await prisma.teamKey.count(),
			await prisma.teamMember.count(),
			await prisma.keyRequest.count(),
			await prisma.vaultGrant.count({ where: { granteeType: 'team' } }),
		];
		expect(left).toEqual([0, 0, 0, 0, 0]);
		expect((await logOf(org, 'team.delete')).length).toBe(1);
	});

	it('happens with the organisation too', async () => {
		await newTeam(olga, 't', [mia]);
		const invite = { email: 'n@x.org', role: 'member', teamId: id('t') };
		const path = `orgs/${org}`;
		expect(
			await result(call('POST', `${path}/invites`, olga.headers, invite))
		).toBe(201);
		expect(await result(call('DELETE', path, olga.headers))).toBe(204);
		expect(await prisma.teamKeyGrant.count()).toBe(0);
		const ofOrgs = { organizationId: { not: null } };
		expect(await prisma.instanceInvite.count({ where: ofOrgs })).toBe(0);
	});
});

describe('an invitation into a team', () => {
	const invite = (teamId: string) =>
		call('POST', `orgs/${org}/invites`, olga.headers, {
			email: 'paul@example.com',
			role: 'member',
			teamId,
		});
	const accept = async (code: string) => {
		const headers = bearerOf(await signUp('paul@example.com'));
		const path = `org-invites/${code}/accept`;
		const res = await call('POST', path, headers);
		expect(res.statusCode).toBe(200);
		return res.json<{ memberId: string }>().memberId;
	};

	it('puts the person into it', async () => {
		await newTeam(olga, 't');
		expect(await result(invite(id('u')))).toBe('404 NF');
		const eve = await newMember('eve', await newOrg('B'), 'owner');
		await newTeam(eve, 'foreign');
		expect(await result(invite(id('foreign')))).toBe('404 NF');
		const res = await invite(id('t'));
		const made = res.json<{ code: string; teamId: string }>();
		expect(made.teamId).toBe(id('t'));
		// Whoever has the code sees what they are asked to join.
		const preview = async () =>
			(await call('GET', `org-invites/${made.code}`)).json<object>();
		const seen = { orgName: 'Acme', role: 'member', teamName: 't' };
		expect(await preview()).toEqual(seen);
		await addOrgKey(olga);
		await prisma.orgKey.updateMany({ data: { recovery: true } });
		expect(await preview()).toEqual({ ...seen, recovery: true });
		expect((await logOf(org, 'invite.create'))[0]!.data).toMatchObject({
			role: 'member',
			teamId: id('t'),
		});
		const memberId = await accept(made.code);
		const { teams } = (await new Device(olga).page()).orgs[0]!;
		expect(teams![0]!.members.sort()).toEqual([olga.id, memberId].sort());
		expect((await logOf(org, 'team.add')).at(-1)!.data).toEqual({
			teamId: id('t'),
			memberId,
		});
	});

	it('works without the team once that is deleted', async () => {
		await newTeam(olga, 't');
		const made = (await invite(id('t'))).json<{ code: string }>();
		expect(await deleteTeam(olga, 't')).toBe(204);
		await accept(made.code);
		expect(await prisma.teamMember.count()).toBe(0);
	});
});

describe('sync', () => {
	const orgOf = async (who: Member, teams?: object) => {
		const body = { keys: 0, vaults: {}, ...(teams && { teams }) };
		const res = await post('sync', body, who.headers);
		return res.json<SyncAnswer>().orgs[0]!;
	};

	it('has all teams, and only the own wraps', async () => {
		const adam = await newMember('adam', org, 'admin');
		await addOrgKey(olga);
		await newTeam(olga, 't', [mia], true);
		await prisma.team.create({
			data: { id: id('u'), organizationId: org, name: 'Cloud' },
		});
		const wraps = await prisma.teamKeyGrant.findMany();
		const wrapFor = (granteeId: string) => {
			const { from, wrap } = wraps.find(
				(w) => w.granteeId === granteeId
			)!;
			return { from, wrap };
		};
		const { publicKey } = await prisma.teamKey.findFirstOrThrow();
		const t = {
			id: id('t'),
			name: 't',
			members: [olga.id, mia.id].sort(),
			key: { keyId: 1, publicKey, stale: false },
			own: null,
			org: null,
		};
		const u = {
			id: id('u'),
			name: 'Cloud',
			members: [],
			key: null,
			own: null,
			org: null,
		};
		const views: [Member, object][] = [
			[olga, { own: wrapFor(olga.id), org: wrapFor(org) }],
			[mia, { own: wrapFor(mia.id) }],
			// A manager without the org key
			[adam, {}],
		];
		for (const [who, own] of views) {
			const teams = [{ ...t, ...own }, u];
			expect((await orgOf(who)).teams).toEqual(teams);
			const path = `orgs/${org}/teams`;
			expect((await call('GET', path, who.headers)).json()).toEqual(
				teams
			);
		}
		await rest(mia);
		expect(await orgOf(mia)).not.toHaveProperty('teams');
	});

	it('brings them again only when something changed for the person', async () => {
		expect(await orgOf(mia)).not.toHaveProperty('teamsRevision');
		await newTeam(olga, 't');
		let known: string | undefined;
		const news = async () => {
			const { teams, teamsRevision } = await orgOf(mia, {
				[org]: known ?? '',
			});
			known = teamsRevision;
			return teams !== undefined;
		};
		const steps = [
			() => addToTeam(olga, 't', mia),
			() => giveTeamKey(olga, 't', mia),
			() =>
				result(
					call('PUT', `teams/${id('t')}/keys/mine`, mia.headers, {
						keyId: 1,
						from: mia.key,
						wrap: wrap(),
					})
				),
			() =>
				result(
					call('PATCH', `teams/${id('t')}`, olga.headers, {
						name: 'x',
					})
				),
			() => removeFromTeam(olga, 't', olga),
		];
		expect(await news()).toBe(true);
		for (const step of steps) {
			expect(await news()).toBe(false);
			expect(await step()).toBe(204);
			expect(await news()).toBe(true);
		}
	});
});

describe('at the same moment', () => {
	const write = async (who: Member, name: string) => {
		const [answer] = await send(who, item(name, 'v'));
		return answer!.ok ? 204 : answer!.code;
	};
	beforeEach(async () => {
		await newTeam(olga, 't', [mia]);
		await newVault(olga, 'v');
	});

	const losses = [
		['the team', () => removeFromTeam(olga, 't', mia)],
		['the vault of the team', () => withdrawTeam(olga, 'v', 't')],
		['the organisation', () => removeMember(olga, mia)],
	] as const;

	it.each(losses)('a write through a team, then %s goes', async (_, end) => {
		await shareTeam(olga, 'v', 't', 'write');
		mia.epochs[id('v')] = olga.epochs[id('v')]!;
		expect(
			await queued<string | number>(
				{ id: org },
				() => write(mia, 'x'),
				end
			)
		).toEqual([204, 204]);
		expect(await write(mia, 'y')).toBe('NF');
		expect(await prisma.item.count()).toBe(1);
	});

	it.each(losses)('%s goes, then no write through it', async (_, end) => {
		await shareTeam(olga, 'v', 't', 'write');
		mia.epochs[id('v')] = olga.epochs[id('v')]!;
		expect(
			await queued<string | number>({ id: org }, end, () =>
				write(mia, 'x')
			)
		).toEqual([204, 'NF']);
		expect(await prisma.item.count()).toBe(0);
	});

	it('somebody gets the key or is removed', async () => {
		const max = await newMember('max', org);
		const eve = await newMember('eve', org);
		for (const who of [max, eve]) await addToTeam(olga, 't', who);
		expect(
			await queued(
				{ id: org },
				() => giveTeamKey(mia, 't', max),
				() => removeFromTeam(olga, 't', max)
			)
		).toEqual([204, 204]);
		expect(
			await queued(
				{ id: org },
				() => removeMember(olga, eve),
				() => giveTeamKey(mia, 't', eve)
			)
		).toEqual([204, '404 NF']);
		expect(await keyOf('t')).toMatchObject({
			holders: ['mia', 'olga'],
			waiting: [],
		});
	});

	it('a vault is shared with a team or the team deleted', async () => {
		await newVault(mia, 'w');
		await newTeam(olga, 'u');
		expect(
			await queued(
				{ id: org },
				() => shareTeam(mia, 'w', 't', 'read'),
				() => deleteTeam(olga, 't')
			)
		).toEqual([204, '409 T-VG']);
		expect(
			await queued(
				{ id: org },
				() => deleteTeam(olga, 'u'),
				() => shareTeam(mia, 'w', 'u', 'read')
			)
		).toEqual([204, '404 NF']);
	});

	it('the policy goes off or the last member with the key leaves', async () => {
		await addOrgKey(olga);
		await prisma.teamKeyGrant.deleteMany({
			where: { granteeId: olga.id },
		});
		await prisma.teamMember.deleteMany({ where: { userId: olga.userId } });
		const [request] = await requestsFor(mia);
		expect(request).toMatchObject({ kind: 'team_org' });
		expect(await fulfill(mia, request!)).toBe(204);
		const max = await newMember('max', org);
		await addToTeam(olga, 't', max);
		const off = () => setPolicy(olga, false);
		const leave = () => removeFromTeam(mia, 't', mia);
		const held = async () => (await keyOf('t')).holders;
		const before = await prisma.teamKeyGrant.findMany();
		expect(await queued({ id: org }, off, leave)).toEqual([
			204,
			'409 T-LK',
		]);
		expect(await held()).toEqual(['mia']);

		await prisma.orgKey.updateMany({ data: { adminsSeeAll: true } });
		await prisma.teamKeyGrant.deleteMany();
		await prisma.teamKeyGrant.createMany({ data: before });
		expect(await queued({ id: org }, leave, off)).toEqual([
			204,
			'409 T-LK',
		]);
		expect(await held()).toEqual(['org']);
	});

	it('a team gets another key and a vault is shared with it', async () => {
		const lost = () => prisma.teamKeyGrant.deleteMany();
		await lost();
		const shared = (keyId: number) => () =>
			shareTeam(mia, 'w', 't', 'read', { keyId });
		await newVault(mia, 'w');
		expect(
			await queued({ id: org }, () => putKey(olga, 't', 2), shared(1))
		).toEqual([204, '409 T-VER']);
		await lost();
		expect(
			await queued({ id: org }, shared(2), () => putKey(olga, 't', 3))
		).toEqual([204, 204]);
		// Nobody could open the grant for the old key
		expect(
			await prisma.vaultGrant.count({ where: { granteeType: 'team' } })
		).toBe(0);
	});

	it('two managers make another key for a team: one does', async () => {
		const adam = await newMember('adam', org, 'admin');
		await addToTeam(olga, 't', adam);
		await prisma.teamKeyGrant.deleteMany();
		expect(
			await queued(
				{ id: org },
				() => putKey(adam, 't', 2),
				() => putKey(olga, 't', 2)
			)
		).toEqual([204, '409 T-KE']);
		expect(await keyOf('t')).toMatchObject({
			holders: ['adam'],
			waiting: ['mia', 'olga'],
		});
	});

	it('a team is made and its maker removed, without a deadlock', async () => {
		const adam = await newMember('adam', org, 'admin');
		const deadlocks = () =>
			prisma.$queryRaw`SHOW GLOBAL STATUS LIKE 'Innodb_deadlocks'`;
		const before = await deadlocks();
		expect(before).toHaveLength(1);
		const answers = await queued(
			{ id: org },
			() => postTeam(adam, 'u'),
			() => removeMember(olga, adam)
		);
		expect(answers).toEqual([204, 204]);
		expect(await deadlocks()).toEqual(before);
	});
});
