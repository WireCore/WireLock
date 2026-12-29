import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import { buildApp } from '../src/server.js';
import { askOrgKey } from '../src/services/KeyRequestService.js';
import { transaction } from '../src/services/KeyService.js';
import { ageSessions, auth } from './helpers/auth.js';
import { dump, resetDb } from './helpers/db.js';
import { besideIt } from './helpers/locks.js';
import { inject } from './helpers/http.js';
import {
	addOrgKey,
	addToTeam,
	base64,
	call,
	give,
	giveOrgKey,
	giveTeamKey,
	logOf,
	newMember,
	newOrg,
	newTeam,
	newVault,
	prove,
	removeMember,
	result,
	setPolicy,
	setRole,
	share,
	shareTeam,
	vaultOf,
	wrap,
	type Member,
} from './helpers/orgs.js';
import { id } from './helpers/sync.js';
import vectors from '../../../packages/core/test/vectors/vectors.json' with { type: 'json' };

/// Every route of every app that is built here
const routes = vi.hoisted(() => [] as { method: string; url: string }[]);
vi.mock('fastify', async (load) => {
	const real = await load<typeof import('fastify')>();
	return {
		...real,
		default: (options: object) => {
			const app = real.default(options) as unknown as FastifyInstance;
			app.addHook('onRoute', ({ method, url }) => {
				for (const one of [method].flat())
					routes.push({ method: one, url });
			});
			return app;
		},
	};
});

const original = { ...env, AUTH_MODE: undefined };
afterEach(() => {
	Object.assign(env, original);
	vi.useRealTimers();
});

const HOUR = 60 * 60_000;
/// The provisioner has the user key of the test vector, as everyone here.
const { publicKey } = vectors.account.record;

let org: string;
let ann: Member;
let ben: Member;
beforeEach(async () => {
	await resetDb();
	org = await newOrg();
	ann = await newMember('ann', org, 'owner');
	ben = await newMember('ben', org);
	await addOrgKey(ann);
});

const path = () => `orgs/${org}/provisioner`;
const ask = (by = ann, memberId = base64(16)) =>
	call('POST', path(), by.headers, { memberId });
/// The token of a new access
const access = async (memberId?: string) =>
	(await ask(ann, memberId)).json<{ token: string }>().token;
const see = async (by = ann) =>
	(await call('GET', path(), by.headers)).json<object | null>();

const useAccess = (token: string, newToken = base64(32)) =>
	call(
		'POST',
		'service/setup',
		{},
		{
			token,
			newToken,
			key: { publicKey, wrap: wrap() },
			tag: base64(32),
		}
	);
const enter = (token: string) => call('POST', 'service/session', {}, { token });
const headersOf = async (token: string) => ({
	authorization: `Bearer ${(await enter(token)).json<{ token: string }>().token}`,
});

/// Somebody else with the org key
async function newHolder(name: string, role: string) {
	const who = await newMember(name, org, role);
	await transaction((tx) => askOrgKey(tx, org, who.id));
	await giveOrgKey(ann, who.id);
	return who;
}

interface Provisioner extends Member {
	token: string;
}

/// One that has used its access, with a session and a proof of its key
async function setUp(): Promise<Provisioner> {
	const memberId = base64(16);
	const token = base64(32);
	expect(await result(useAccess(await access(memberId), token))).toBe(204);
	const headers = await headersOf(token);
	await prove(headers);
	return {
		...{ token, headers, org, name: 'provisioner' },
		...{ id: memberId, userId: memberId, key: publicKey },
		...{ accountId: '', epochs: {} },
	};
}

/// One that also has the org key
async function running(): Promise<Provisioner> {
	const found = await setUp();
	await giveOrgKey(ann, found.id);
	expect(await see()).toMatchObject({ hasKey: true });
	return found;
}

const requestsOf = async (who: Member) =>
	(await call('GET', `orgs/${org}/key-requests`, who.headers)).json<
		{ id: string; kind: string; memberId: string }[]
	>();
const synced = async (who: Member) =>
	(await call('POST', 'sync', who.headers, { keys: 0, vaults: {} })).json<
		Record<string, unknown> & { orgs: Record<string, unknown>[] }
	>();

describe('the access', () => {
	it('is for managers with a fresh session', async () => {
		expect(await result(ask(ben))).toBe('403 A-NATR');
		expect(await result(call('GET', path(), ben.headers))).toBe(
			'403 A-NATR'
		);
		expect(await result(call('DELETE', path(), ben.headers))).toBe(
			'403 A-NATR'
		);
		await ageSessions(11);
		expect(await result(ask())).toBe('403 A-RA');
		expect(await result(call('DELETE', path(), ann.headers))).toBe(
			'403 A-RA'
		);
		expect(await result(call('GET', path(), ann.headers))).toBe(200);
	});

	it('needs an org key and the rule that admins see everything', async () => {
		expect(await setPolicy(ann, false)).toBe(204);
		expect(await result(ask())).toBe('409 PV-D36');
		org = await newOrg('Other');
		ann = await newMember('cat', org, 'owner');
		expect(await result(ask())).toBe('409 O-NK');
	});

	it('is seen until it is used or 24 hours old', async () => {
		expect(await see()).toBeNull();
		const memberId = base64(16);
		await access(memberId);
		expect(await see()).toEqual({
			...{ memberId, tag: null, seenAt: null, hasKey: false },
			expiresAt: expect.any(Number),
		});
		await prisma.provisioner.updateMany({
			data: { expiresAt: new Date(Date.now() - 1) },
		});
		expect(await see()).toBeNull();
	});

	it('ends the one before, but not a provisioner', async () => {
		const first = await access();
		const second = await access();
		expect(await result(useAccess(first))).toBe('403 PV-IV');
		expect(await result(useAccess(second))).toBe(204);
		expect(await result(ask())).toBe('409 PV-EX');
	});

	it('takes no id of somebody else', async () => {
		const { userId } = ben;
		const { id: member } = await prisma.member.findFirstOrThrow({
			where: { userId },
		});
		expect(await result(ask(ann, member))).toBe('400 V-IP');
		await prisma.user.update({
			where: { id: userId },
			data: { id: id('ben') },
		});
		expect(await result(ask(ann, id('ben')))).toBe('400 V-IP');
	});

	it('is stored only as a hash', async () => {
		const token = await access();
		expect(await dump()).not.toContain(token);
		const own = base64(32);
		expect(await result(useAccess(token, own))).toBe(204);
		expect(await dump()).not.toContain(own);
	});
});

describe('the setup', () => {
	it('works once, also with two at the same moment', async () => {
		const token = await access();
		const answers = await Promise.all([
			result(useAccess(token)),
			result(useAccess(token)),
		]);
		expect(answers.map(String).sort()).toEqual(['204', '403 PV-IV']);
		expect(await prisma.member.count({ where: { service: true } })).toBe(1);
	});

	it('answers the same for an unknown, a used and an old access', async () => {
		const unknown = await useAccess(base64(32));
		const used = await access();
		await useAccess(used);
		const again = await useAccess(used);
		await call('DELETE', path(), ann.headers);
		const old = await access();
		await prisma.provisioner.updateMany({
			data: { expiresAt: new Date(Date.now() - 1) },
		});
		const late = await useAccess(old);
		for (const { statusCode, body } of [unknown, again, late])
			expect([statusCode, body]).toEqual([403, '{"code":"PV-IV"}']);
		expect(await prisma.user.count()).toBe(2);
	});

	it('is limited by address', async () => {
		for (const route of ['setup', 'session']) {
			const tries = Array.from({ length: 21 }, () =>
				inject({
					method: 'POST',
					url: `/api/v1/service/${route}`,
					payload: {},
					remoteAddress: '10.9.9.9',
				})
			);
			const codes = (await Promise.all(tries)).map((r) => r.statusCode);
			expect(codes.filter((code) => code === 429)).toHaveLength(1);
		}
	});

	it('asks a manager for the org key, and is in the log', async () => {
		const { id: memberId } = await setUp();
		expect(await requestsOf(ann)).toEqual([
			expect.objectContaining({ kind: 'org_key', memberId, publicKey }),
		]);
		expect(await see()).toMatchObject({ expiresAt: null, hasKey: false });
		const data = { memberId };
		expect(await logOf(org, 'provisioner.')).toEqual([
			{ actorId: ann.userId, action: 'provisioner.create', data },
			{
				actorId: memberId,
				action: 'provisioner.setup',
				data: { memberId, keyId: 1 },
			},
		]);
	});

	it('works with WireCloud too', async () => {
		Object.assign(env, { AUTH_MODE: 'wirecloud' });
		await running();
		expect(await result(call('DELETE', path(), ann.headers))).toBe(204);
	});

	it('leaves its address to no person', async () => {
		const email = `${base64(16)}@service.invalid`;
		const res = await auth('email-otp/request-password-reset', { email });
		expect(res.statusCode).toBe(400);
	});
});

describe('a session', () => {
	it('needs the token of the setup, not that of the access', async () => {
		const token = await access();
		expect(await result(enter(token))).toBe('403 PV-IV');
		await useAccess(token);
		expect(await result(enter(token))).toBe('403 PV-IV');
		expect(await result(enter(base64(32)))).toBe('403 PV-IV');
	});

	it('ends after ten minutes or with the next one', async () => {
		const found = await setUp();
		const sync = () =>
			result(
				call('POST', 'sync', found.headers, { keys: 0, vaults: {} })
			);
		expect(await sync()).toBe(200);
		const next = await headersOf(found.token);
		expect(await sync()).toBe('401 A-UA');
		await prove(next);
		found.headers = next;
		expect(await sync()).toBe(200);
		await ageSessions(10);
		expect(await sync()).toBe('401 A-UA');
	});

	it('tells nothing without a proof of the key', async () => {
		const { token } = await running();
		const headers = await headersOf(token);
		const body = { keys: 0, vaults: {} };
		expect(await result(call('POST', 'sync', headers, body))).toBe(
			'403 K-PR'
		);
		expect(
			await result(call('GET', `orgs/${org}/key-requests`, headers))
		).toBe('403 K-PR');
	});

	it('gets the organisation, its keys and teams, but no vault', async () => {
		await newTeam(ann, 'sales', [], true);
		await newVault(ann, 'all', true);
		const answer = await synced(await running());
		expect(answer).toEqual({
			...{ vaults: [], deletedVaults: [], unknownVaults: [] },
			...{ more: false, orgs: [expect.any(Object)] },
		});
		expect(answer.orgs[0]).toMatchObject({
			...{ id: org, role: 'member', requests: 0 },
			orgKey: { keyId: 1, own: { from: ann.key } },
			teams: [{ id: id('sales'), org: { from: ann.key }, own: null }],
		});
		expect(JSON.stringify(answer)).not.toContain(id('all'));
	});

	const PUBLIC = [
		'GET /health',
		'GET /api/v1/instance',
		'GET /api/v1/org-invites/:code',
		'POST /api/v1/service/session',
		'POST /api/v1/service/setup',
		// The sign-in of WireCloud and its events, which take no session
		'GET /api/v1/auth/wirecloud/start',
		'GET /api/v1/auth/wirecloud/callback',
		'POST /api/v1/auth/wirecloud/token',
		'GET /.well-known/wirecloud-tool.json',
		'POST /wc/v1/events',
	];
	const ALLOWED = [
		'DELETE /api/v1/orgs/:id/vouches/:vouchId',
		'GET /api/v1/orgs/:id/key-requests',
		'GET /api/v1/orgs/:id/vouches',
		'POST /api/v1/key-requests/:id/fulfill',
		'POST /api/v1/keys/me/proof',
		'POST /api/v1/keys/me/proof/challenge',
		'POST /api/v1/sync',
		'PUT /api/v1/orgs/:id/keys/mine',
	];

	it.each(['local', 'wirecloud'])(
		'reaches no other route in %s',
		async (mode) => {
			const { headers } = await running();
			Object.assign(env, { AUTH_MODE: mode });
			routes.length = 0;
			const app = await buildApp();
			await app.ready();
			const open: string[] = [];
			let closed = 0;
			for (const { method, url } of routes) {
				const name = `${method} ${url}`;
				const isPublic = PUBLIC.includes(name.replace('HEAD', 'GET'));
				if (isPublic) continue;
				const res = await app.inject({
					method: method as 'GET',
					url: url
						.replace(':id', org)
						.replace(/:\w+Id\b/g, ann.id)
						.replace(/:\w+/g, 'x'),
					headers,
					...(!['GET', 'HEAD'].includes(method) && { payload: {} }),
					remoteAddress: `10.7.0.${closed & 255}`,
				});
				const refused = [
					res.statusCode,
					method === 'HEAD' ? '' : res.body,
				];
				if (
					res.statusCode === 403 &&
					refused[1] !== '{"code":"K-PR"}'
				) {
					closed++;
					expect(refused, name).toEqual([
						403,
						method === 'HEAD' ? '' : '{"code":"PV-SVC"}',
					]);
				} else open.push(name);
			}
			expect(open.sort()).toEqual(ALLOWED);
			expect(closed).toBeGreaterThan(50);
			await app.close();
		}
	);
});

describe('the keys it gives', () => {
	it('are those of teams, also of one made later', async () => {
		const prov = await running();
		await newTeam(ann, 'later', [], true);
		expect(await addToTeam(ann, 'later', ben)).toBe(204);
		const [request] = await requestsOf(prov);
		expect(request).toMatchObject({
			...{ kind: 'team_key', memberId: ben.id, publicKey: ben.key },
		});
		expect(await giveTeamKey(prov, 'later', ben)).toBe(204);
		const [event] = await logOf(org, 'teamkey.give');
		expect(event).toMatchObject({ actorId: prov.id });
	});

	it('are neither the org key nor those of vaults', async () => {
		const cat = await newMember('cat', org, 'admin');
		const prov = await running();
		await call('PUT', `orgs/${org}/membership-key`, cat.headers);
		await prisma.keyRequest.createMany({
			data: [
				{
					...{ organizationId: org, kind: 'org_key', keyId: 1 },
					...{ memberId: cat.id, vaultId: '', teamId: '' },
				},
				{
					...{ organizationId: org, kind: 'vault_org', keyId: 1 },
					...{ memberId: '', vaultId: id('x'), teamId: '' },
				},
			],
			skipDuplicates: true,
		});
		expect(await requestsOf(prov)).toEqual([]);
		for (const { id } of await prisma.keyRequest.findMany()) {
			const body = { keyId: 1, from: prov.key, wrap: wrap() };
			const path = `key-requests/${id}/fulfill`;
			expect(await result(call('POST', path, prov.headers, body))).toBe(
				'403 PV-SVC'
			);
		}
	});

	it('are none of another organisation', async () => {
		const prov = await running();
		const own = org;
		org = await newOrg('Other');
		const cat = await newMember('cat', org, 'owner');
		const dan = await newMember('dan', org);
		await addOrgKey(cat);
		await newTeam(cat, 'theirs', [], true);
		await addToTeam(cat, 'theirs', dan);
		expect(await giveTeamKey(prov, 'theirs', dan)).toBe('404 NF');
		expect(
			await result(call('GET', `orgs/${org}/key-requests`, prov.headers))
		).toBe('404 NF');
		org = own;
	});
});

describe('in the organisation', () => {
	it('it stands apart in the list of members', async () => {
		const { id: memberId } = await running();
		const list = (
			await call('GET', `orgs/${org}/members`, ann.headers)
		).json<Record<string, unknown>[]>();
		expect(list.find((m) => m.service)).toEqual({
			...{ id: memberId, userId: memberId, name: '', email: '' },
			...{ role: 'member', service: true, resting: false, ending: false },
			key: { keyId: 1, publicKey },
		});
		expect(list.filter((m) => !m.service)).toHaveLength(2);
	});

	it('it gets no role, team or vault, and does not go like a member', async () => {
		const prov = await running();
		await newTeam(ann, 'sales');
		await newVault(ann, 'one');
		expect(await setRole(ann, prov, 'admin')).toBe('404 NF');
		expect(await removeMember(ann, prov)).toBe('404 NF');
		expect(await addToTeam(ann, 'sales', prov)).toBe('404 NF');
		expect(await share(ann, 'one', prov, 'read')).toBe('404 NF');
	});

	it('it counts as nobody who holds a key', async () => {
		await running();
		await newMember('cat', org, 'owner');
		expect(await removeMember(ann, ann)).toBe('409 O-LK');
		expect(await setRole(ann, ann, 'member')).toBe('409 O-LK');
		await newTeam(ann, 'sales', [], true);
		await newVault(ann, 'one', true);
		// Without the grants of the org
		expect(await setPolicy(ann, false)).toBe(204);
	});

	it('alone it keeps neither a team nor a vault', async () => {
		const cat = await newHolder('cat', 'admin');
		const prov = await running();
		await newVault(ben, 'one', true);
		await prisma.orgKeyGrant.deleteMany({
			where: { memberId: { not: prov.id } },
		});
		expect(await removeMember(ann, ben)).toMatch(/^409 O-LM/);
		await prisma.vaultGrant.deleteMany({});
		await prisma.vault.deleteMany({ where: { organizationId: org } });
		await prisma.team.create({
			data: {
				...{ id: id('sales'), name: 'sales', organizationId: org },
				key: { create: { keyId: 1, publicKey: base64(32) } },
				members: {
					create: [{ userId: ben.userId }, { userId: cat.userId }],
				},
				grants: {
					create: ['member', 'org'].map((granteeType) => ({
						granteeType,
						granteeId: granteeType === 'org' ? org : ben.id,
						...{ keyId: 1, from: ben.key, wrap: wrap() },
					})),
				},
			},
		});
		expect(await removeMember(ann, ben)).toBe('409 T-LK');
	});

	it('it does not stand for somebody whose key is closed for now', async () => {
		const cat = await newMember('cat', org, 'owner');
		await newTeam(ann, 'sales', [], true);
		await running();
		await prisma.membershipKey.update({
			where: { memberId: ann.id },
			data: { userKeyId: 9 },
		});
		expect(await removeMember(cat, ann)).toBe('409 T-LK');
	});

	it('it lets the last member go', async () => {
		await running();
		const cat = await newHolder('cat', 'owner');
		expect(await removeMember(ann, ben)).toBe(204);
		expect(await removeMember(ann, ann)).toBe(204);
		expect(await result(call('DELETE', `orgs/${org}`, cat.headers))).toBe(
			204
		);
		expect(await prisma.user.count({ where: { role: 'service' } })).toBe(0);
	});

	it('it gets the next org key, if it had the last', async () => {
		const forKeys = async () =>
			(await call('GET', `orgs/${org}/keys/renew`, ann.headers)).json<{
				grants: { memberId: string }[];
			}>();
		const prov = await setUp();
		await prisma.orgKey.updateMany({ data: { stale: true } });
		expect((await forKeys()).grants).toEqual([
			expect.objectContaining({ memberId: ann.id }),
		]);
		await giveOrgKey(ann, prov.id);
		expect((await forKeys()).grants.map((g) => g.memberId).sort()).toEqual(
			[ann.id, prov.id].sort()
		);
	});

	it('an access that names the last org key ends with it', async () => {
		await access();
		await prisma.orgKey.updateMany({ data: { stale: true } });
		const { vouches } = (
			await call('GET', `orgs/${org}/keys/renew`, ann.headers)
		).json<{ vouches: { memberId: string; keyId: number }[] }>();
		const body = {
			...{ keyId: 2, publicKey: base64(32), teams: [], vaults: [] },
			grants: [
				{ memberId: ann.id, keyId: 1, from: ann.key, wrap: wrap() },
			],
			vouches: vouches.map(({ memberId, keyId }) => ({
				...{ memberId, keyId, wrap: wrap(48) },
			})),
		};
		expect(
			await result(
				call('POST', `orgs/${org}/keys/renew`, ann.headers, body)
			)
		).toBe(204);
		expect(await see()).toBeNull();
	});
});

describe('the end', () => {
	const stale = async () => ({
		org: (await prisma.orgKey.findFirstOrThrow()).stale,
		team: (await prisma.teamKey.findFirstOrThrow()).stale,
		vaults: [await vaultOf('all'), await vaultOf('teams')].map(
			({ keyStale, exposedAt }) => [keyStale, exposedAt]
		),
	});
	beforeEach(async () => {
		await newTeam(ann, 'sales', [ben], true);
		await newVault(ann, 'all', true);
		await newVault(ann, 'teams');
		expect(await shareTeam(ann, 'teams', 'sales', 'read')).toBe(204);
		await newVault(ann, 'own');
		await give(ann, 'own', ben, 'read');
	});

	it.each([
		['by a manager', () => call('DELETE', path(), ann.headers)],
		[
			'with the rule it needs',
			() =>
				call('PATCH', `orgs/${org}/policy`, ann.headers, {
					adminsSeeAll: false,
				}),
		],
	])('%s makes all it could open stale', async (_, work) => {
		const prov = await running();
		expect((await stale()).org).toBe(false);
		expect(await result(work())).toBe(204);
		const gone = [true, null];
		expect(await stale()).toEqual({
			...{ org: true, team: true, vaults: [gone, gone] },
		});
		expect((await vaultOf('own')).keyStale).toBe(false);
		expect(await see()).toBeNull();
		expect(await result(call('POST', 'sync', prov.headers))).toBe(
			'401 A-UA'
		);
		expect(await result(enter(prov.token))).toBe('403 PV-IV');
		expect(await prisma.user.count({ where: { id: prov.id } })).toBe(0);
		expect(await logOf(org, 'provisioner.remove')).toEqual([
			{
				actorId: ann.userId,
				action: 'provisioner.remove',
				data: { memberId: prov.id },
			},
		]);
		expect(await result(call('DELETE', path(), ann.headers))).toBe(
			'404 NF'
		);
	});

	it('before the org key came leaves the keys alone', async () => {
		await setUp();
		expect(await result(call('DELETE', path(), ann.headers))).toBe(204);
		expect((await stale()).org).toBe(false);
	});

	it('renews also what it has given', async () => {
		const prov = await running();
		await newTeam(ann, 'later', [], true);
		await addToTeam(ann, 'later', ben);
		await giveTeamKey(prov, 'later', ben);
		// As after another org key replaced one that nobody had
		await prisma.teamKeyGrant.deleteMany({
			where: { granteeType: 'org' },
		});
		await call('DELETE', path(), ann.headers);
		const { stale } = await prisma.teamKey.findUniqueOrThrow({
			where: { teamId: id('later') },
		});
		expect(stale).toBe(true);
	});

	it('with the organisation waits for what it does at that moment', async () => {
		await prisma.vault.deleteMany();
		const prov = await running();
		await besideIt(prov.id, org, async () =>
			expect(
				await result(call('DELETE', `orgs/${org}`, ann.headers))
			).toBe(204)
		);
		expect(await prisma.user.count({ where: { id: prov.id } })).toBe(0);
	});

	it('takes an unused access too', async () => {
		const token = await access();
		expect(await result(call('DELETE', path(), ann.headers))).toBe(204);
		expect(await result(useAccess(token))).toBe('403 PV-IV');
	});

	it.each([
		['is removed', (eve: Member) => removeMember(ann, eve)],
		['leaves', (eve: Member) => removeMember(eve, eve)],
		['is no admin any more', (eve: Member) => setRole(ann, eve, 'member')],
	])('takes an unused access when an admin %s', async (_, go) => {
		const eve = await newMember('eve', org, 'admin');
		const memberId = base64(16);
		const { token } = (await ask(eve, memberId)).json<{ token: string }>();
		expect(await go(eve)).toBe(204);
		expect(await see()).toBeNull();
		expect(await result(useAccess(token))).toBe('403 PV-IV');
		expect(await logOf(org, 'provisioner.remove')).toMatchObject([
			{ data: { memberId } },
		]);
	});

	it('does not come when a member goes, nor to a provisioner by an admin', async () => {
		await access();
		expect(await removeMember(ann, ben)).toBe(204);
		expect(await see()).not.toBeNull();
		const prov = await setUp();
		const eve = await newMember('eve', org, 'admin');
		expect(await removeMember(ann, eve)).toBe(204);
		expect(await result(enter(prov.token))).toBe(201);
		expect(await logOf(org, 'provisioner.remove')).toEqual([]);
	});
});

it('is 24 hours long', async () => {
	await access();
	const { expiresAt } = await prisma.provisioner.findFirstOrThrow();
	const left = expiresAt!.getTime() - Date.now();
	expect(left).toBeGreaterThan(23.9 * HOUR);
	expect(left).toBeLessThanOrEqual(24 * HOUR);
});
