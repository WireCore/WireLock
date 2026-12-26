import { cloud } from './helpers/cloudEnv.js';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import vectors from '../../../packages/core/test/vectors/vectors.json' with { type: 'json' };
import prisma from '../src/database.js';
import type { SyncAnswer } from '../src/services/SyncService.js';
import { bearerOf, userOf } from './helpers/auth.js';
import {
	deliver,
	event,
	localId,
	resetEvents,
	snapshot,
	who,
} from './helpers/cloudEvents.js';
import {
	atCloud,
	comeBack,
	company,
	cookieOf,
	open,
	redeem,
	refused,
	throughWindow,
} from './helpers/cloudSignIn.js';
import { resetDb } from './helpers/db.js';
import { blocked, queued, whileLocked } from './helpers/locks.js';
import {
	addOrgKey,
	base64,
	call,
	give,
	giveTeamKey,
	logOf,
	memberGrant,
	newVault,
	orgGrant,
	postVault,
	prove,
	result,
	setPolicy,
	share,
	shareTeam,
	teamGrant,
	vaultOf,
	wrap,
	type Member,
} from './helpers/orgs.js';
import {
	id,
	item,
	KEY,
	NAME,
	post,
	removeVault,
	send,
	sealed,
} from './helpers/sync.js';

// What becomes of keys, grants and teams when WireCloud says who belongs to a company:
// by a sign-in, an event or a snapshot.

beforeEach(async () => {
	resetEvents();
	await resetDb();
});
afterAll(() => cloud.stop());

/// The company `c1` or `c2` with a role and these teams.
const at = (name: string, role = 'member', ...teams: string[]) =>
	company(name, {
		tool_role: role,
		teams: teams.map((team) => ({ id: team, name: `Team ${team}` })),
	});

async function signIn(sub: string, companies: object[], over: object = {}) {
	const { code, error } = await throughWindow(who(sub, companies, over));
	expect(error).toBeNull();
	const headers = bearerOf(await redeem(code));
	await prove(headers);
	return headers;
}

/// Keys of the account with one private vault, and a proof.
async function makeKeys(sub: string, headers: Member['headers']) {
	const accountId = id(`account-${sub}`);
	const { record } = vectors.account;
	const vaults = [{ id: id(`own-${sub}`), key: KEY, name: NAME }];
	const body = { accountId, record, vaults };
	expect((await post('keys/me', body, headers)).statusCode).toBe(201);
	await prove(headers);
	return accountId;
}

/// Somebody with keys who has signed in, with a proof; `Member` for `c1`, or for the
/// company `of`, with a membership key.
async function newPerson(sub: string, ...companies: object[]) {
	const { code, error } = await throughWindow(who(sub, companies));
	expect(error).toBeNull();
	const headers = bearerOf(await redeem(code));
	const accountId = await makeKeys(sub, headers);
	const userId = await localId('user', sub);
	const user = { headers, userId, accountId, epochs: {}, name: sub };
	return { ...user, ...(await withKey(user, 'c1')) } satisfies Member;
}

/// The membership in a company, with a new membership key.
async function withKey(user: Pick<Member, 'userId' | 'headers'>, name: string) {
	const org = await localId('company', name);
	const { id, lastKeyId } = await prisma.member.findFirstOrThrow({
		where: { organizationId: org, userId: user.userId },
	});
	const key = base64(32);
	const body = { keyId: lastKeyId + 1, publicKey: key, wrap: wrap() };
	const path = `orgs/${org}/membership-key`;
	expect(await result(call('PUT', path, user.headers, body))).toBe(204);
	return { org, id, key };
}

async function apply(...events: object[]) {
	const res = await deliver(events);
	expect([res.statusCode, res.json()]).toEqual([
		200,
		{ applied: events.length, ignored: 0, rejected: 0 },
	]);
}

/// The first key of a team from WireCloud, for `by` and these members.
async function keyForTeam(
	by: Member,
	team: string,
	others: Member[] = [],
	withOrg = false
) {
	const own = teamGrant(by, by);
	const body = {
		keyId: 1,
		publicKey: base64(32),
		grants: withOrg ? [own, teamGrant(by)] : [own],
	};
	const path = `teams/${team}/keys`;
	expect(await result(call('PUT', path, by.headers, body))).toBe(204);
	for (const who of others)
		expect(await giveTeamKey(by, team, who)).toBe(204);
}

/// A vault without the grant for the org that the policy asks for.
async function newOwnVault(by: Member, name: string) {
	await newVault(by, name, true);
	await prisma.vaultGrant.deleteMany({
		where: { vaultId: id(name), granteeType: 'org' },
	});
}

/// Everything about keys and access, to see that nothing of it changes.
const stored = async () => ({
	members: await prisma.member.findMany({
		omit: { restingAt: true },
		orderBy: { id: 'asc' },
	}),
	teams: await prisma.team.findMany({
		include: { members: true, key: true, grants: true },
		orderBy: { id: 'asc' },
	}),
	keys: await prisma.membershipKey.findMany({ orderBy: { memberId: 'asc' } }),
	orgKeys: await prisma.orgKey.findMany(),
	orgKeyGrants: await prisma.orgKeyGrant.findMany({
		orderBy: [{ organizationId: 'asc' }, { memberId: 'asc' }],
	}),
	requests: await prisma.keyRequest.findMany({ orderBy: { id: 'asc' } }),
	recoveries: await prisma.recoveryRequest.findMany(),
	vaults: await prisma.vault.findMany({
		include: { grants: true },
		orderBy: { id: 'asc' },
	}),
	log: await prisma.auditEvent.findMany(),
});

const membership = (id: string) => prisma.member.findUnique({ where: { id } });
const rests = async (who: Member) =>
	(await membership(who.id))!.restingAt !== null;
const orgKeyOf = async (org: string) => {
	const { stale } = await prisma.orgKey.findUniqueOrThrow({
		where: { organizationId: org },
	});
	const grants = await prisma.orgKeyGrant.findMany({
		where: { organizationId: org },
	});
	return { stale, holders: grants.map(({ memberId }) => memberId) };
};
const isStale = async (team: string) =>
	(await prisma.teamKey.findUniqueOrThrow({ where: { teamId: team } })).stale;
/// `exposed`, `stale` or null, whatever is marked.
async function markOf(name: string) {
	const { keyStale, exposedAt } = await vaultOf(name);
	if (exposedAt) return keyStale ? 'exposed' : 'exposed only';
	return keyStale ? 'stale' : null;
}
const waiting = async (kind: string) =>
	(
		await prisma.keyRequest.findMany({
			where: { kind },
			orderBy: { memberId: 'asc' },
		})
	).map(({ memberId }) => memberId);
/// The vaults of organisations that sync gives the person
const sharedOf = async (who: Member) =>
	(await syncOf(who)).vaults.filter((v) => v.shared);
const syncOf = async (who: Member) =>
	(
		await post('sync', { keys: 0, vaults: {} }, who.headers)
	).json<SyncAnswer>();

const putOrgKey = (by: Member, over: object = {}) =>
	call('PUT', `orgs/${by.org}/keys`, by.headers, {
		publicKey: base64(32),
		from: by.key,
		wrap: wrap(),
		...over,
	});
/// The vouches of a new org key, for all others in the company with a key.
async function vouchesOf(by: Member) {
	const others = await prisma.membershipKey.findMany({
		where: { member: { organizationId: by.org, id: { not: by.id } } },
	});
	return others.map(({ memberId, keyId }) => ({
		memberId,
		keyId,
		wrap: wrap(48),
	}));
}

const one = (account: string, fields: object = {}) => ({
	company: 'c1',
	account,
	...fields,
});
const roleOf = (account: string, role: string) =>
	event('membership.role_changed', one(account, { role }));

/// In `c1`: `olga` (owner) and `adam` (admin) hold the org key, `mia` is a member. All
/// are in the team `t1`, whose key they and the org have.
let olga: Member;
let adam: Member;
let mia: Member;
let org: string;
let t1: string;
const setUp = async () => {
	olga = await newPerson('olga', at('c1', 'owner', 't1'));
	adam = await newPerson('adam', at('c1', 'admin', 't1'));
	mia = await newPerson('mia', at('c1', 'member', 't1'));
	({ org } = olga);
	t1 = await localId('team', 't1');
	await addOrgKey(olga, adam);
	await keyForTeam(olga, t1, [adam, mia], true);
};

describe('a sign-in that does not name the company', () => {
	beforeEach(setUp);

	it('lets the membership rest, and the next one brings all back', async () => {
		await newVault(olga, 'v', true);
		await give(olga, 'v', mia, 'write');
		await shareTeam(olga, 'v', t1, 'read');
		const before = await stored();
		const names = async (who: Member) =>
			(await sharedOf(who)).map((v) => v.id);

		for (const who of [adam, mia]) {
			const role = who === adam ? 'admin' : 'member';
			who.headers = await signIn(who.name, [at('c2')]);
			expect(await rests(who)).toBe(true);
			const { orgs } = await syncOf(who);
			expect(orgs!.find((o) => o.id === org)).toEqual({
				id: org,
				name: 'Company c1',
				role,
				memberId: who.id,
				resting: true,
			});
			expect(await sharedOf(who)).toEqual([]);
			const path = `orgs/${org}/key-requests`;
			expect(await result(call('GET', path, who.headers))).toBe('404 NF');
		}
		const c2 = await localId('company', 'c2');
		const ofC1 = async () => {
			const { members, log, ...others } = await stored();
			return {
				...others,
				members: members.filter((m) => m.organizationId !== c2),
				log: log.filter((e) => e.organizationId !== c2),
			};
		};
		expect(await ofC1()).toEqual(before);
		expect(await prisma.member.count({ where: { restingAt: null } })).toBe(
			3
		);

		mia.headers = await signIn('mia', [at('c1', 'member', 't1')]);
		expect(await rests(mia)).toBe(false);
		expect(await names(mia)).toEqual([id('v')]);
		adam.headers = await signIn('adam', [at('c1', 'admin', 't1')]);
		const [own] = (await syncOf(adam)).orgs!.filter((o) => o.id === org);
		expect(own).toMatchObject({ resting: false, key: { stale: false } });
		expect(own!.orgKey!.own).not.toBeNull();
		expect(await names(adam)).toEqual([id('v')]);
		expect(await ofC1()).toEqual(before);
	});

	it('does the same if WireCloud refuses the person', async () => {
		const before = await stored();
		const { error } = await throughWindow({
			...who('mia', []),
			wc: refused('no_grant'),
		});
		expect(error).toBe('no_grant');
		expect(await rests(mia)).toBe(true);
		expect(await userOf(mia.headers)).toBeFalsy();
		expect(await stored()).toEqual(before);
	});

	it('rests everywhere while the account is suspended', async () => {
		await newVault(olga, 'v', true);
		await signIn('adam', [at('c1', 'admin', 't1'), at('c2')]);
		const before = await stored();
		const { headers } = adam;
		await apply(event('account.suspended', { account: 'adam' }));
		expect(await userOf(headers)).toBeFalsy();
		expect(
			await prisma.member.count({
				where: { userId: adam.userId, restingAt: null },
			})
		).toBe(0);
		expect(await stored()).toEqual(before);

		// The daily snapshot still names the person.
		await apply(
			snapshot([
				['c1', 'olga', 'owner'],
				['c1', 'adam', 'admin'],
				['c1', 'mia'],
				['c2', 'adam'],
			])
		);
		expect(await rests(adam)).toBe(true);
		adam.headers = await signIn('adam', [
			at('c1', 'admin', 't1'),
			at('c2'),
		]);
		expect(await sharedOf(adam)).toMatchObject([
			{ id: id('v'), shared: { via: 'org', right: 'manage' } },
		]);
		expect(await stored()).toEqual(before);

		await apply(
			event('account.suspended', { account: 'adam' }),
			event('account.deleted', { account: 'adam' })
		);
		expect(await membership(adam.id)).toBeNull();
		expect(await markOf('v')).toBe('exposed');
	});

	it('rests in a suspended company too', async () => {
		await apply(event('org.suspended', { company: 'c1' }));
		mia.headers = await signIn('mia', [], { private_access: true });
		await apply(event('org.resumed', { company: 'c1' }));
		const path = `orgs/${org}/teams`;
		expect(await result(call('GET', path, mia.headers))).toBe('404 NF');
	});

	it('leaves no session once the other company is gone', async () => {
		mia.headers = await signIn('mia', [at('c2')]);
		await apply(
			event('membership.revoked', { company: 'c2', account: 'mia' })
		);
		expect(await userOf(mia.headers)).toBeFalsy();
		expect(await rests(mia)).toBe(true);
	});

	it('leaves somebody who still holds the keys for all others', async () => {
		await apply(roleOf('adam', 'member'), roleOf('adam', 'admin'));
		expect(await orgKeyOf(org)).toEqual({
			stale: true,
			holders: [olga.id],
		});
		await newVault(adam, 'v');
		await signIn('olga', [at('c2')]);

		// Neither replaced nor given anything until she is back
		const next = { keyId: 2, vouches: await vouchesOf(adam) };
		expect(await result(putOrgKey(adam, next))).toBe('409 O-KE');
		const path = `orgs/${org}/key-requests`;
		expect((await call('GET', path, adam.headers)).json()).toEqual([]);
		const { id: request } = await prisma.keyRequest.findFirstOrThrow({
			where: { kind: 'vault_org' },
		});
		const { keyId, granteeType, granteeId, ...sent } = orgGrant(adam);
		expect([granteeType, granteeId]).toEqual(['org', org]);
		expect(
			await result(
				call('POST', `key-requests/${request}/fulfill`, adam.headers, {
					keyId,
					...sent,
				})
			)
		).toBe('409 R-ORD');

		// Once WireCloud ends the membership, another manager may
		await apply(event('membership.revoked', one('olga')));
		const vouches = await vouchesOf(adam);
		expect(await result(putOrgKey(adam, { keyId: 2, vouches }))).toBe(204);
		expect(await orgKeyOf(org)).toEqual({
			stale: false,
			holders: [adam.id],
		});
	});

	it('leaves a manager who can be given keys meanwhile', async () => {
		const eve = await newPerson('eve', at('c1', 'admin', 't1'));
		await newVault(olga, 'v', true);
		eve.headers = await signIn('eve', [at('c2')]);
		const listed = async () =>
			(await call('GET', `orgs/${org}/key-requests`, olga.headers)).json<
				{ kind: string; memberId: string }[]
			>();
		expect(
			(await listed()).map(({ kind, memberId }) => [kind, memberId])
		).toEqual(
			expect.arrayContaining([
				['org_key', eve.id],
				['team_key', eve.id],
			])
		);
		const { id: request } = await prisma.keyRequest.findFirstOrThrow({
			where: { kind: 'org_key', memberId: eve.id },
		});
		const body = { keyId: 1, from: olga.key, wrap: wrap() };
		const path = `key-requests/${request}/fulfill`;
		expect(await result(call('POST', path, olga.headers, body))).toBe(204);
		expect(await giveTeamKey(olga, t1, eve)).toBe(204);
		expect(await share(olga, 'v', eve, 'read')).toBe(204);
		expect(await sharedOf(eve)).toEqual([]);
		const mine = `orgs/${org}/keys/mine`;
		const own = { ...body, from: eve.key };
		expect(await result(call('PUT', mine, eve.headers, own))).toBe(
			'404 NF'
		);
		eve.headers = await signIn('eve', [at('c1', 'admin', 't1')]);
		expect(await sharedOf(eve)).toMatchObject([
			{ id: id('v'), shared: { via: 'org', right: 'manage' } },
		]);
	});

	it('is not undone by a snapshot, a role or a team', async () => {
		mia.headers = await signIn('mia', [at('c2')]);
		await apply(
			snapshot([
				['c1', 'olga', 'owner'],
				['c1', 'adam', 'admin'],
				['c1', 'mia'],
			]),
			roleOf('mia', 'admin'),
			event(
				'team.member_added',
				one('mia', { team: 't2', team_name: 'Two' })
			)
		);
		expect(await rests(mia)).toBe(true);
		expect(await waiting('org_key')).toEqual([mia.id]);
	});
});

describe('the end of a membership', () => {
	beforeEach(async () => {
		await setUp();
		// By the org key only, by the team only, and one that `adam` has shared
		await newVault(olga, 'o', true);
		await newOwnVault(olga, 't');
		await shareTeam(olga, 't', t1, 'write');
		await newOwnVault(adam, 'a');
		await give(adam, 'a', mia, 'manage');
		await newOwnVault(olga, 'z');
		await prisma.membershipKey.update({
			where: { memberId: mia.id },
			data: {
				escrowed: true,
				recoveryWrap: wrap(),
				recoveryOrgKeyId: 1,
			},
		});
		// Lets `mia` wait for something of `adam`
		await prisma.membershipKey.update({
			where: { memberId: adam.id },
			data: { escrowed: true, recoveryWrap: wrap(), recoveryOrgKeyId: 1 },
		});
		await prisma.recoveryRequest.create({
			data: {
				organizationId: org,
				memberId: adam.id,
				userKeyId: 2,
				membershipKeyId: 1,
			},
		});
	});

	const others: [string, string, string][] = [
		['c1', 'olga', 'owner'],
		['c1', 'mia', 'member'],
	];
	it.each<[string, () => object]>([
		['membership.revoked', () => event('membership.revoked', one('adam'))],
		['membership.snapshot', () => snapshot(others)],
		[
			'account.deleted',
			() => event('account.deleted', { account: 'adam' }),
		],
	])('by %s takes the keys and marks what they opened', async (_, make) => {
		const seqs = async () =>
			Promise.all(
				['o', 't', 'a', 'z'].map(async (v) => (await vaultOf(v)).seq)
			);
		const before = await seqs();
		await apply(make());
		expect(await membership(adam.id)).toBeNull();
		expect(await orgKeyOf(org)).toEqual({
			stale: true,
			holders: [olga.id],
		});
		expect(await isStale(t1)).toBe(true);
		expect(
			await prisma.teamKeyGrant.count({ where: { granteeId: adam.id } })
		).toBe(0);
		expect(
			await prisma.vaultGrant.count({ where: { granteeId: adam.id } })
		).toBe(0);
		expect(await prisma.recoveryRequest.count()).toBe(0);
		expect(await Promise.all(['o', 't', 'a', 'z'].map(markOf))).toEqual([
			'exposed',
			'exposed',
			'exposed',
			null,
		]);
		// `adam` could have opened what was sealed for a recovery.
		expect(
			await prisma.membershipKey.findMany({ select: { stale: true } })
		).toHaveLength(2);
		const { stale } = await prisma.membershipKey.findUniqueOrThrow({
			where: { memberId: mia.id },
		});
		expect(stale).toBe(true);
		const after = await seqs();
		expect(after.map((seq, i) => seq > before[i]!)).toEqual([
			true,
			true,
			true,
			false,
		]);
		const log = await logOf(org, 'orgkey.lose', 'teamkey.lose', 'grant.w');
		expect(log.map(({ actorId, action }) => [actorId, action])).toEqual([
			[null, 'orgkey.lose'],
			[null, 'teamkey.lose'],
			[null, 'grant.withdraw'],
		]);
		expect(await logOf(org, 'member.remove')).toEqual([
			{
				actorId: null,
				action: 'member.remove',
				data: {
					memberId: adam.id,
					userId: adam.userId,
					role: 'admin',
				},
			},
		]);
		const logged = await prisma.auditEvent.count();
		await apply(event('membership.revoked', one('adam')));
		expect(await prisma.auditEvent.count()).toBe(logged);
	});

	it('is never refused for the last one with a key', async () => {
		await newOwnVault(mia, 'm');
		await apply(
			event('membership.revoked', one('adam')),
			event('membership.revoked', one('olga'))
		);
		expect(await orgKeyOf(org)).toEqual({ stale: true, holders: [] });
		expect(await markOf('z')).toBe('exposed');
		expect(await markOf('m')).toBeNull();
		// Whoever comes next replaces it.
		const eve = await newPerson('eve', at('c1', 'admin'));
		const vouches = await vouchesOf(eve);
		expect(await result(putOrgKey(eve, { keyId: 2, vouches }))).toBe(204);
	});

	it('takes who rests, too', async () => {
		await signIn('adam', [at('c2')]);
		await apply(snapshot(others));
		expect(await membership(adam.id)).toBeNull();
		expect(await orgKeyOf(org)).toMatchObject({ holders: [olga.id] });
		expect(await markOf('o')).toBe('exposed');
	});

	it('gives another membership to who comes back', async () => {
		await apply(event('membership.revoked', one('mia')));
		mia.headers = await signIn('mia', [at('c1', 'member', 't1')]);
		const again = await prisma.member.findFirstOrThrow({
			where: { userId: mia.userId },
		});
		expect(again.id).not.toBe(mia.id);
		expect(await sharedOf(mia)).toEqual([]);
		await withKey(mia, 'c1');
		expect(await waiting('team_key')).toEqual([again.id]);
	});

	it('by org.deleted is that of everybody', async () => {
		await apply(event('org.deleted', { company: 'c1' }));
		expect(await prisma.member.count()).toBe(0);
		expect(await prisma.teamKeyGrant.count()).toBe(1);
		expect(await orgKeyOf(org)).toEqual({ stale: true, holders: [] });
		expect(await isStale(t1)).toBe(true);
		expect(await Promise.all(['o', 't', 'a', 'z'].map(markOf))).toEqual(
			Array(4).fill('exposed')
		);
		expect(await logOf(org, 'member.remove')).toHaveLength(3);
		expect(
			await prisma.vaultGrant.count({ where: { granteeType: 'member' } })
		).toBe(0);
	});
});

describe('several companies', () => {
	/// `olga` in both, alone with the org key of each, and `mia`, whom she shares with.
	let second: Member;
	let otherMia: Member;
	beforeEach(async () => {
		olga = await newPerson('olga', at('c1', 'owner'), at('c2', 'owner'));
		mia = await newPerson('mia', at('c1', 'admin'), at('c2', 'admin'));
		second = { ...olga, ...(await withKey(olga, 'c2')) };
		otherMia = { ...mia, ...(await withKey(mia, 'c2')) };
		({ org } = olga);
		await addOrgKey(olga);
		await addOrgKey(second);
		await newVault(olga, 'one', true);
		await newVault(second, 'two', true);
		await give(olga, 'one', mia, 'read');
		await give(second, 'two', otherMia, 'read');
	});

	it('all end with the account', async () => {
		await apply(event('account.deleted', { account: 'olga' }));
		for (const { org } of [olga, second])
			expect(await orgKeyOf(org)).toEqual({ stale: true, holders: [] });
		expect(await Promise.all(['one', 'two'].map(markOf))).toEqual([
			'exposed',
			'exposed',
		]);
		for (const { org } of [olga, second])
			expect(await logOf(org, 'member.remove')).toHaveLength(1);
	});

	it('all lose the keys by a reset, and none ends', async () => {
		await signIn('olga', [at('c2', 'owner')]);
		olga.headers = await signIn('olga', [at('c2', 'owner')]);
		expect(await result(call('DELETE', 'keys/me', olga.headers))).toBe(204);
		for (const { org } of [olga, second])
			expect(await orgKeyOf(org)).toEqual({ stale: true, holders: [] });
		expect(await Promise.all(['one', 'two'].map(markOf))).toEqual([
			'stale',
			'stale',
		]);
		expect(await prisma.member.count()).toBe(4);
		expect(await rests(olga)).toBe(true);
	});

	it('a reset and the end of the account wait for each other', async () => {
		const before = await deadlocks();
		const [reset, applied] = await whileLocked(
			'Organization',
			[org, second.org].sort()[1]!,
			async () => {
				const both = [
					result(call('DELETE', 'keys/me', olga.headers)),
					deliver([event('account.deleted', { account: 'olga' })]),
				] as const;
				await blocked(2);
				return both;
			}
		);
		expect([204, '401 A-UA', '404 K-NF']).toContain(await reset);
		expect((await applied).statusCode).toBe(200);
		expect(await deadlocks()).toEqual(before);
		expect(await prisma.member.count()).toBe(2);
		expect(await prisma.orgKeyGrant.count()).toBe(0);
	});
});

describe('a role', () => {
	beforeEach(setUp);
	const roles = (role: string): [string, string, string][] => [
		['c1', 'olga', 'owner'],
		['c1', 'adam', role],
		['c1', 'mia', 'member'],
	];
	const ways: [string, (role: string) => Promise<unknown>][] = [
		['an event', (role) => apply(roleOf('adam', role))],
		['a snapshot', (role) => apply(snapshot(roles(role)))],
		['a sign-in', (role) => signIn('adam', [at('c1', role, 't1')])],
	];

	it.each(ways)('by %s takes or asks for the org key', async (_, set) => {
		await newVault(olga, 'v', true);
		await set('member');
		expect(await orgKeyOf(org)).toEqual({
			stale: true,
			holders: [olga.id],
		});
		expect(await markOf('v')).toBe('exposed');
		// Still in the team, and with the membership key
		expect(
			await prisma.teamKeyGrant.count({ where: { granteeId: adam.id } })
		).toBe(1);
		expect(
			await prisma.membershipKey.count({ where: { memberId: adam.id } })
		).toBe(1);
		expect(await waiting('org_key')).toEqual([]);
		await set('admin');
		expect(await waiting('org_key')).toEqual([adam.id]);
		const logged = await prisma.auditEvent.count();
		await set('admin');
		expect(await prisma.auditEvent.count()).toBe(logged);
		const change = { memberId: adam.id, userId: adam.userId };
		expect(await logOf(org, 'member.role')).toEqual(
			[
				{ ...change, from: 'admin', to: 'member' },
				{ ...change, from: 'member', to: 'admin' },
			].map((data) => ({ actorId: null, action: 'member.role', data }))
		);
	});

	it('is taken from the last one with the org key, too', async () => {
		await apply(roleOf('adam', 'member'), roleOf('olga', 'member'));
		expect(await orgKeyOf(org)).toEqual({ stale: true, holders: [] });
		await apply(roleOf('mia', 'admin'));
		const vouches = await vouchesOf(mia);
		expect(await result(putOrgKey(mia, { keyId: 2, vouches }))).toBe(204);
	});

	it('that ends marks the keys sealed for a recovery', async () => {
		await prisma.membershipKey.updateMany({ data: { escrowed: true } });
		await apply(roleOf('adam', 'member'));
		const stale = await prisma.membershipKey.findMany({
			where: { stale: true },
		});
		expect(stale.map((k) => k.memberId).sort()).toEqual(
			[olga.id, mia.id].sort()
		);
	});
});

describe('teams', () => {
	beforeEach(setUp);
	const added = (account: string, team = 't1', team_name = 'Team t1') =>
		event('team.member_added', one(account, { team, team_name }));
	const removed = (account: string, team = 't1') =>
		event('team.member_removed', one(account, { team }));
	const deleted = (team = 't1') =>
		event('team.deleted', { company: 'c1', team });
	const names = async (who: Member) => (await sharedOf(who)).map((v) => v.id);

	it('ask for their key when somebody comes', async () => {
		const max = await newPerson('max', at('c1'));
		const eve = await newPerson('eve', at('c1'));
		await apply(added('max'), added('max'));
		await signIn('eve', [at('c1', 'member', 't1')]);
		expect(await waiting('team_key')).toEqual([max.id, eve.id].sort());
		expect(await giveTeamKey(mia, t1, max)).toBe(204);
		const log = await logOf(org, 'team.add');
		expect(log.slice(-2)).toEqual(
			[max, eve].map(({ id: memberId }) => ({
				actorId: null,
				action: 'team.add',
				data: { teamId: t1, memberId },
			}))
		);
		expect(log).toHaveLength(5);
	});

	it.each<[string, () => Promise<unknown>]>([
		['an event', () => apply(removed('mia'))],
		['a sign-in', () => signIn('mia', [at('c1')])],
	])('take the key from who leaves by %s', async (_, leave) => {
		await newOwnVault(olga, 'v');
		await shareTeam(olga, 'v', t1, 'write');
		expect(await names(mia)).toEqual([id('v')]);
		await leave();
		expect(await isStale(t1)).toBe(true);
		expect(await markOf('v')).toBe('exposed');
		await apply(added('mia'));
		mia.headers = await signIn('mia', [at('c1', 'member', 't1')]);
		// The old wrap does not count again.
		expect(await names(mia)).toEqual([]);
		expect(await waiting('team_key')).toEqual([mia.id]);
		expect(await giveTeamKey(olga, t1, mia)).toBe(204);
		expect(await names(mia)).toEqual([id('v')]);
		expect(await logOf(org, 'team.remove')).toHaveLength(1);
	});

	it('lose the last one with their key', async () => {
		await setPolicy(olga, false);
		await apply(removed('olga'), removed('adam'));
		const max = await newPerson('max', at('c1', 'admin', 't1'));
		await newVault(max, 'v');
		await prisma.teamKey.updateMany({ data: { stale: false } });
		await shareTeam(max, 'v', t1, 'manage');
		await apply(removed('mia'));
		expect(await isStale(t1)).toBe(true);
		expect(await markOf('v')).toBe('exposed');
		const body = {
			keyId: 2,
			publicKey: base64(32),
			grants: [teamGrant(max, max)],
		};
		const path = `teams/${t1}/keys`;
		expect(await result(call('PUT', path, max.headers, body))).toBe(204);
	});

	it('are deleted with vaults, and come back as others', async () => {
		await newOwnVault(olga, 'v');
		await shareTeam(olga, 'v', t1, 'manage');
		const max = await newPerson('max', at('c1', 'member', 't1'));
		await apply(deleted());
		expect(await names(mia)).toEqual([]);
		expect(await markOf('v')).toBe('exposed');
		expect(
			await prisma.vaultGrant.count({ where: { granteeType: 'team' } })
		).toBe(0);
		expect(await prisma.teamKey.count()).toBe(0);
		expect(await prisma.teamKeyGrant.count()).toBe(0);
		expect(await waiting('team_key')).toEqual([]);
		const log = await logOf(org, 'team.delete', 'grant.withdraw');
		expect(log).toEqual([
			{
				actorId: null,
				action: 'grant.withdraw',
				data: { vaultId: id('v'), granteeType: 'team', granteeId: t1 },
			},
			{ actorId: null, action: 'team.delete', data: { teamId: t1 } },
		]);
		await apply(deleted());
		expect(await logOf(org, 'team.delete')).toHaveLength(1);

		await apply(added('max'));
		const again = await localId('team', 't1');
		expect(again).not.toBe(t1);
		expect(await prisma.team.findMany()).toMatchObject([{ id: again }]);
		await signIn('mia', [at('c1', 'member', 't1')]);
		const { teams } = (await syncOf(max)).orgs![0]!;
		expect(teams).toMatchObject([
			{ id: again, key: null, members: [mia.id, max.id].sort() },
		]);
	});

	it('leave a vault marked that only the org could open by them', async () => {
		const max = await newPerson('max', at('c1'));
		await prisma.keyRequest.deleteMany();
		await newVault(max, 'v', true);
		await prisma.vaultGrant.deleteMany({ where: { granteeType: 'org' } });
		await shareTeam(max, 'v', t1, 'read');
		await prisma.teamKeyGrant.deleteMany({
			where: { granteeType: 'member' },
		});
		await apply(deleted());
		expect(await markOf('v')).toBe('stale');
	});

	it('are made and renamed in the log, only when something changes', async () => {
		const log = async () =>
			(await logOf(org, 'team.create', 'team.rename')).map(
				({ actorId, action, data }) => [actorId, action, data]
			);
		expect(await log()).toEqual([[null, 'team.create', { teamId: t1 }]]);
		await signIn('mia', [
			company('c1', { teams: [{ id: 't1', name: 'New' }] }),
		]);
		await signIn('mia', [
			company('c1', { teams: [{ id: 't1', name: 'New' }] }),
		]);
		expect(await log()).toEqual([
			[null, 'team.create', { teamId: t1 }],
			[null, 'team.rename', { teamId: t1 }],
		]);
	});
});

describe('the log', () => {
	it('has who comes, and nothing of a sign-in that changes nothing', async () => {
		await setUp();
		const joined = await logOf(org, 'member.join');
		expect(joined[2]).toEqual({
			actorId: null,
			action: 'member.join',
			data: { memberId: mia.id, userId: mia.userId, role: 'member' },
		});
		const logged = await prisma.auditEvent.count();
		await signIn('mia', [at('c1', 'member', 't1')]);
		await apply(
			snapshot([
				['c1', 'olga', 'owner'],
				['c1', 'adam', 'admin'],
				['c1', 'mia'],
			])
		);
		expect(await prisma.auditEvent.count()).toBe(logged);
	});

	it('has the suspension of a company and its end, once each', async () => {
		await setUp();
		const suspended = () => event('org.suspended', { company: 'c1' });
		const rows: [string, string, string][] = [
			['c1', 'olga', 'owner'],
			['c1', 'adam', 'admin'],
			['c1', 'mia', 'member'],
		];
		const companies = [{ company: 'c1', plan: null }];
		await apply(suspended(), suspended());
		// Only one that is among `companies` uses the server again.
		await apply(snapshot(rows));
		expect(await prisma.suspension.count()).toBe(1);
		await apply(
			snapshot(rows, { companies }),
			snapshot(rows, { companies })
		);
		expect(await prisma.suspension.count()).toBe(0);
		await apply(suspended(), event('org.resumed', { company: 'c1' }));
		await apply(event('org.resumed', { company: 'c1' }));
		const log = await logOf(org, 'org.');
		expect(log).toEqual(
			['org.suspend', 'org.resume', 'org.suspend', 'org.resume'].map(
				(action) => ({ actorId: null, action, data: {} })
			)
		);
	});
});

describe('a suspended company', () => {
	it('refuses every route for keys, teams, policy and recovery', async () => {
		await setUp();
		await newVault(olga, 'v', true);
		await give(olga, 'v', mia, 'read');
		await prisma.orgKey.updateMany({
			data: { stale: true, recovery: true },
		});
		const max = await newPerson('max', at('c1', 'admin', 't1'));
		const request = await prisma.keyRequest.findFirstOrThrow({
			where: { kind: 'org_key', memberId: max.id },
		});
		const vouch = await prisma.keyVouch.create({
			data: {
				organizationId: org,
				subject: 'org',
				keyId: 1,
				recipientId: olga.id,
				from: adam.key,
				wrap: wrap(32),
			},
		});
		await prisma.membershipKey.update({
			where: { memberId: mia.id },
			data: { recoveryWrap: wrap(), recoveryOrgKeyId: 1 },
		});
		const recovery = await prisma.recoveryRequest.create({
			data: {
				organizationId: org,
				memberId: mia.id,
				userKeyId: 2,
				membershipKeyId: 1,
			},
		});
		const key = { keyId: 1, publicKey: base64(32), wrap: wrap() };
		const sent = { keyId: 1, from: olga.key, wrap: wrap() };
		const none = { teams: [], vaults: [], vouches: [] };
		const o = `orgs/${org}`;
		const t = `teams/${t1}`;
		const v = `vaults/${id('v')}`;
		type Method = Parameters<typeof call>[0];
		const routes: [Method, string, object?][] = [
			['GET', `${o}/members`],
			['GET', `${o}/audit`],
			['PUT', `${o}/membership-key`, key],
			['PUT', `${o}/membership-key/mine`, key],
			['DELETE', `${o}/membership-key`],
			['PUT', `${o}/membership-key/pins`, { revision: 5, pins: wrap() }],
			[
				'PUT',
				`${o}/membership-key/recovery`,
				{ keyId: 1, orgKeyId: 1, wrap: wrap() },
			],
			['GET', `${o}/membership-key/renew`],
			[
				'POST',
				`${o}/membership-key/renew`,
				{ ...key, ...none, pinsRevision: 0, pins: wrap() },
			],
			['GET', `${o}/vouches`],
			['PUT', `${o}/keys`, { ...sent, publicKey: base64(32) }],
			['PUT', `${o}/keys/mine`, sent],
			['GET', `${o}/keys/renew`],
			[
				'POST',
				`${o}/keys/renew`,
				{ keyId: 2, publicKey: base64(32), grants: [], ...none },
			],
			['GET', `${o}/key-requests`],
			['PATCH', `${o}/policy`, { adminsSeeAll: true }],
			['GET', `${o}/teams`],
			['PUT', `${t}/keys`, { ...key, wrap: undefined, grants: [] }],
			['PUT', `${t}/keys/mine`, sent],
			['GET', `${t}/keys/renew`],
			[
				'POST',
				`${t}/keys/renew`,
				{ keyId: 2, publicKey: base64(32), grants: [], vaults: [] },
			],
			[
				'POST',
				`${o}/vaults`,
				{
					id: id('n'),
					name: sealed('n'),
					grants: [memberGrant(olga, olga, 'manage')],
				},
			],
			['GET', `${v}/grants`],
			['POST', `${v}/grants`, memberGrant(olga, adam, 'read')],
			[
				'PUT',
				`${v}/grants/mine`,
				{ keyVersion: 1, from: olga.key, wrap: wrap(48) },
			],
			['GET', `${v}/renew`],
			['DELETE', `${v}/exposure`, { exposedAt: 1 }],
			['POST', `${o}/recovery-requests`],
			['GET', `${o}/recovery-requests`],
			[
				'POST',
				`recovery-requests/${recovery.id}/approve`,
				{
					userKeyId: 2,
					publicKey: base64(32),
					membershipKeyId: 1,
					orgKeyId: 1,
					wrap: wrap(),
				},
			],
			['DELETE', `recovery-requests/${recovery.id}`],
			['PATCH', `${v}/grants/${mia.id}`, { right: 'write' }],
			['DELETE', `${v}/grants/${mia.id}`],
			['POST', `key-requests/${request.id}/fulfill`, sent],
			['DELETE', `${o}/vouches/${vouch.id}`],
		];
		const answers = async () => {
			const found: Record<string, string | number> = {};
			for (const [method, path, body] of routes)
				found[`${method} ${path}`] = await result(
					call(method, path, olga.headers, body)
				);
			return found;
		};
		await apply(event('org.suspended', { company: 'c1' }));
		const before = await stored();
		const refused = await answers();
		expect(Object.values(refused)).toEqual(
			Array(routes.length).fill('404 NF')
		);
		expect(await stored()).toEqual(before);
		// Each is there without the suspension.
		await apply(event('org.resumed', { company: 'c1' }));
		for (const [route, answer] of Object.entries(await answers()))
			// The request of `mia` is without a new record.
			if (!route.endsWith('/approve'))
				expect([route, answer]).not.toEqual([route, '404 NF']);
	});
});

describe('the plan of a company', () => {
	beforeEach(async () => {
		olga = await newPerson('olga', at('c1', 'owner'));
		mia = await newPerson('mia', at('c1'));
		({ org } = olga);
	});
	const plan = (limits?: unknown) =>
		apply(
			snapshot([], {
				companies: [
					{ company: 'c1', plan: { key: 'p', limits } },
					{ company: 'other', plan: null },
				],
				memberships: [
					{ company: 'c1', account: 'olga', role: 'owner' },
					{ company: 'c1', account: 'mia', role: 'member' },
				],
			})
		);
	const make = (by: Member, name: string) =>
		result(postVault(by, name, [memberGrant(by, by, 'manage')]));

	it('lets nobody make more vaults, also of two at once', async () => {
		await plan({ vaults: 2, members: 0 });
		expect(await make(olga, 'a')).toBe(201);
		expect(
			await queued<string | number>(
				{ id: org },
				() => make(olga, 'b'),
				() => make(mia, 'c')
			)
		).toEqual([201, '409 O-LIM']);
	});

	it('leaves the vaults alone when it gets smaller', async () => {
		await newVault(olga, 'a');
		await newVault(olga, 'b');
		await plan({ vaults: 1 });
		expect(await make(olga, 'c')).toBe('409 O-LIM');
		await give(olga, 'a', mia, 'write');
		const [written] = await send(olga, item('x', 'a'));
		expect(written).toMatchObject({ ok: true });
		expect(await sharedOf(olga)).toHaveLength(2);
		const remove = async (name: string) => {
			const { revision, seq } = await vaultOf(name);
			const [gone] = await send(olga, removeVault(name, revision, seq));
			expect(gone).toMatchObject({ ok: true });
		};
		await remove('a');
		expect(await make(olga, 'c')).toBe('409 O-LIM');
		await remove('b');
		expect(await make(olga, 'c')).toBe(201);
	});

	it.each<[string, unknown, string | number]>([
		['0', { vaults: 0 }, '409 O-LIM'],
		['a fraction below 1', { vaults: 0.5 }, '409 O-LIM'],
		['no limits', null, 201],
		['another key only', { members: 0, Vaults: 0 }, 201],
		['a negative number', { vaults: -1 }, 201],
		['a text', { vaults: '0' }, 201],
		['null', { vaults: null }, 201],
		['a list', { vaults: [0] }, 201],
	])('counts with %s', async (_, limits, answer) => {
		await plan(limits);
		expect(await make(olga, 'a')).toBe(answer);
	});
});

async function deadlocks() {
	const [row] = await prisma.$queryRaw<{ Value: string }[]>`
		SHOW GLOBAL STATUS LIKE 'Innodb_deadlocks'`;
	return row!.Value;
}

describe('at the same moment', () => {
	beforeEach(setUp);
	const revoke = async (account: string) =>
		(await deliver([event('membership.revoked', one(account))])).statusCode;
	const send1 = async (make: () => object) =>
		(await deliver([make()])).statusCode;
	/// The end of a sign-in, whose window is open already.
	async function returning(sub: string, companies: object[]) {
		const opened = await open();
		const url = await atCloud(opened, who(sub, companies));
		return async () =>
			(await comeBack(url, cookieOf(opened))).error ?? 'in';
	}
	const giveKey = async (by: Member, to: Member) => {
		const { id: request } = await prisma.keyRequest.findFirstOrThrow({
			where: { kind: 'org_key', memberId: to.id },
		});
		return () =>
			result(
				call('POST', `key-requests/${request}/fulfill`, by.headers, {
					keyId: 1,
					from: by.key,
					wrap: wrap(),
				})
			);
	};
	const write = (by: Member) => async () => {
		const [answer] = await send(by, item('x', 'v'));
		return answer!.ok ? 'ok' : answer!.code;
	};

	it('somebody gets the org key and leaves', async () => {
		const max = await newPerson('max', at('c1', 'admin'));
		const eve = await newPerson('eve', at('c1', 'admin'));
		const before = await deadlocks();
		const toMax = await giveKey(olga, max);
		const toEve = await giveKey(olga, eve);
		expect(
			await queued<string | number>({ id: org }, toMax, () =>
				revoke('max')
			)
		).toEqual([204, 200]);
		await prisma.orgKey.updateMany({ data: { stale: false } });
		expect(
			await queued<string | number>(
				{ id: org },
				() => revoke('eve'),
				toEve
			)
		).toEqual([200, '404 NF']);
		expect((await orgKeyOf(org)).holders.sort()).toEqual(
			[olga.id, adam.id].sort()
		);
		expect(await deadlocks()).toBe(before);
	});

	it.each<[string, () => object]>([
		['a role', () => roleOf('adam', 'member')],
		['a snapshot', () => snapshot([['c1', 'olga', 'owner']])],
		['a suspension', () => event('org.suspended', { company: 'c1' })],
		[
			'the end of the company',
			() => event('org.deleted', { company: 'c1' }),
		],
	])('a write counts before %s, and not after it', async (_, make) => {
		await newVault(olga, 'v', true);
		adam.epochs[id('v')] = olga.epochs[id('v')]!;
		const before = await deadlocks();
		expect(
			await queued<string | number>({ id: org }, write(adam), () =>
				send1(make)
			)
		).toEqual(['ok', 200]);
		expect(await deadlocks()).toBe(before);
		// Nor for a session that is left
		const [seen] = await prisma.session.findMany({
			where: { userId: adam.userId },
		});
		if (seen) expect(await write(adam)()).toBe('NF');
	});

	it('a role is taken, then no write by the org key', async () => {
		await newVault(olga, 'v', true);
		adam.epochs[id('v')] = olga.epochs[id('v')]!;
		expect(
			await queued<string | number>(
				{ id: org },
				() => send1(() => roleOf('adam', 'member')),
				write(adam)
			)
		).toEqual([200, 'NF']);
	});

	it('a team is deleted and a vault shared with it', async () => {
		await newOwnVault(olga, 'v');
		const gone = () =>
			send1(() => event('team.deleted', { company: 'c1', team: 't1' }));
		const before = await deadlocks();
		expect(
			await queued<string | number>(
				{ id: org },
				() => shareTeam(olga, 'v', t1, 'read'),
				gone
			)
		).toEqual([204, 200]);
		expect(
			await prisma.vaultGrant.count({ where: { granteeType: 'team' } })
		).toBe(0);
		expect(await markOf('v')).toBe('exposed');
		await signIn('olga', [at('c1', 'owner', 't1')]);
		const again = await localId('team', 't1');
		await keyForTeam(olga, again, [], true);
		expect(
			await queued<string | number>({ id: org }, gone, () =>
				shareTeam(olga, 'v', again, 'read')
			)
		).toEqual([200, '404 NF']);
		expect(await deadlocks()).toBe(before);
	});

	it('somebody makes a membership key and gets into a team', async () => {
		const { code } = await throughWindow(who('max', [at('c1')]));
		const max = { headers: bearerOf(await redeem(code)) };
		await makeKeys('max', max.headers);
		const path = `orgs/${org}/membership-key`;
		const key = { keyId: 1, publicKey: base64(32), wrap: wrap() };
		const comes = await returning('max', [at('c1', 'member', 't1')]);
		const before = await deadlocks();
		expect(
			await queued<string | number>({ id: org }, comes, () =>
				result(call('PUT', path, max.headers, key))
			)
		).toEqual(['in', 204]);
		expect(await waiting('team_key')).toHaveLength(1);
		expect(await deadlocks()).toBe(before);
	});

	it('two sign-ins that name the companies in another order', async () => {
		await signIn('mia', [at('c1', 'member', 't1'), at('c2')]);
		await signIn('adam', [at('c1', 'admin', 't1'), at('c2')]);
		const before = await deadlocks();
		for (let i = 0; i < 5; i++) {
			// One rests, which the other names, and the other way round.
			const all = [
				await returning('mia', [at('c2')]),
				await returning('adam', [at('c1', 'member', 't1')]),
				await returning('olga', [at('c2'), at('c1', 'owner', 't1')]),
			];
			expect(await Promise.all(all.map((back) => back()))).toEqual(
				Array(3).fill('in')
			);
			const rows: [string, string, string][] = [
				['c1', 'olga', 'owner'],
				['c1', 'mia', 'admin'],
				['c2', 'adam', 'admin'],
				['c2', 'mia', 'member'],
			];
			const companies = ['c2', 'c1'].map((company) => ({
				company,
				plan: { key: `p${i}` },
			}));
			const back = await returning('mia', [
				{ ...at('c1', 'member'), plan: { key: 'x' } },
				{ ...at('c2'), plan: { key: 'y' } },
			]);
			const answers = await Promise.all([
				back(),
				send1(() => snapshot(rows, { companies })),
			]);
			expect(answers[1]).toBe(200);
			expect(['in', 'failed']).toContain(answers[0]);
		}
		expect(await deadlocks()).toBe(before);
	});
});
