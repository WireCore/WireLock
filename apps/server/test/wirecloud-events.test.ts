import { cloud } from './helpers/cloudEnv.js';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { FastifyBaseLogger } from 'fastify';
import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest';
import prisma from '../src/database.js';
import { buildApp } from '../src/server.js';
import { transaction } from '../src/services/KeyService.js';
import * as provisioners from '../src/services/ServiceAccountService.js';
import { lockUser } from '../src/wirecloud/access.js';
import { clearEvents, endDue } from '../src/wirecloud/events.js';
import { bearerOf, userOf } from './helpers/auth.js';
import {
	deliver,
	event,
	localId,
	resetEvents,
	snapshot,
	URL_PATH,
	who,
} from './helpers/cloudEvents.js';
import {
	atCloud,
	comeBack,
	company,
	cookieOf,
	open,
	person,
	redeem,
	throughWindow,
} from './helpers/cloudSignIn.js';
import { resetDb } from './helpers/db.js';
import type { AdminTokenChanges } from './helpers/fakeWireCloud.js';
import { inject } from './helpers/http.js';
import { besideIt } from './helpers/locks.js';
import { epochsOf, id, item, post, send, sealed } from './helpers/sync.js';
import vectors from '../../../packages/core/test/vectors/vectors.json' with { type: 'json' };

const DAY = 86_400_000;
const log = { error: vi.fn() } as unknown as FastifyBaseLogger;

beforeEach(async () => {
	resetEvents();
	await resetDb();
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});
afterAll(() => cloud.stop());

/// Everything that events must never touch.
const data = async () => ({
	keys: await prisma.userKeys.findMany({ orderBy: { userId: 'asc' } }),
	vaults: await prisma.vault.findMany({ orderBy: { id: 'asc' } }),
	items: await prisma.item.findMany({ orderBy: { id: 'asc' } }),
	people: await prisma.user.findMany({
		select: { id: true, email: true, name: true },
		orderBy: { id: 'asc' },
	}),
	refs: await prisma.externalRef.findMany({
		where: { kind: { not: 'team' } },
		orderBy: { externalId: 'asc' },
	}),
	organizations: await prisma.organization.findMany({
		select: { id: true, name: true },
		orderBy: { id: 'asc' },
	}),
});

/// Delivers the events and checks that they leave the data alone.
async function apply(...events: object[]) {
	const before = await data();
	expect(before.items.length).toBe(before.people.length);
	const res = await deliver(events);
	expect([res.statusCode, res.body]).toEqual([200, expect.any(String)]);
	expect(await data()).toEqual(before);
	return res.json<Record<'applied' | 'ignored' | 'rejected', number>>();
}
const APPLIED = { applied: 1, ignored: 0, rejected: 0 };
const IGNORED = { applied: 0, ignored: 1, rejected: 0 };
const REJECTED = { applied: 0, ignored: 0, rejected: 1 };

const team = (name: string) => ({ id: name, name: `Team ${name}` });
const c1 = company('c1', { teams: [team('t1'), team('t2')] });
const c2 = company('c2', { teams: [team('t3')] });

async function signIn(account: ReturnType<typeof person>) {
	const { code, error } = await throughWindow(account);
	expect(error).toBeNull();
	const headers = bearerOf(await redeem(code));
	return { headers, userId: await localId('user', account.sub) };
}

/// Signs someone in who has keys, a vault and an entry.
async function newPerson(...args: Parameters<typeof who>) {
	const [sub] = args;
	const { headers, userId } = await signIn(who(...args));
	const accountId = id(`account-${sub}`);
	const { key, name } = vectors.vault.record;
	const res = await post(
		'keys/me',
		{
			accountId,
			record: vectors.account.record,
			vaults: [{ id: id(`vault-${sub}`), key, name }],
		},
		headers
	);
	expect(res.statusCode).toBe(201);
	const user = {
		headers,
		userId,
		accountId,
		epochs: await epochsOf(userId),
	};
	await send(user, item(`item-${sub}`, `vault-${sub}`));
	return user;
}

/// `company:role:teams` of the person, all by WireCloud's ids.
async function access(sub: string) {
	const userId = await localId('user', sub);
	const refs = new Map(
		(await prisma.externalRef.findMany()).map((r) => [
			r.localId,
			r.externalId,
		])
	);
	const members = await prisma.member.findMany({
		where: { userId, restingAt: null },
	});
	const teams = await prisma.teamMember.findMany({
		where: { userId },
		include: { team: true },
	});
	return members
		.map(({ organizationId, role }) => {
			const own = teams
				.filter((t) => t.team.organizationId === organizationId)
				.map((t) => refs.get(t.teamId));
			return `${refs.get(organizationId)}:${role}:${own.sort().join()}`;
		})
		.sort();
}
const userOfSub = async (sub: string) =>
	prisma.user.findUniqueOrThrow({
		where: { id: await localId('user', sub) },
	});
const signedIn = async (user: { headers: Record<string, string> }) =>
	Boolean(await userOf(user.headers));
const suspended = async () =>
	(await prisma.suspension.findMany()).map((s) => s.ownerKey).sort();
const plans = async () =>
	Object.fromEntries(
		(await prisma.planLimit.findMany()).map((p) => [
			p.ownerKey,
			[p.planKey, p.limits],
		])
	);

describe('membership.revoked', () => {
	const revoked = (company: string, account = 'a') =>
		event('membership.revoked', { company, account });

	it('takes company and teams, and signs out only without another one', async () => {
		const a = await newPerson('a', [c1, c2]);
		const b = await newPerson('b', [c1]);
		expect(await apply(revoked('c1'))).toEqual(APPLIED);
		expect(await access('a')).toEqual(['c2:member:t3']);
		expect(await signedIn(a)).toBe(true);
		const { code } = await throughWindow(who('a', [c2]));
		await apply(revoked('c2'));
		expect(await access('a')).toEqual([]);
		expect(await signedIn(a)).toBe(false);
		expect((await redeem(code)).statusCode).toBe(401);
		expect(await access('b')).toEqual(['c1:member:t1,t2']);
		expect(await signedIn(b)).toBe(true);
	});

	it('leaves session and code with private access', async () => {
		const a = await newPerson('a', [c1], { private_access: true });
		const { code } = await throughWindow(
			who('a', [c1], { private_access: true })
		);
		await apply(revoked('c1'));
		expect(await access('a')).toEqual([]);
		expect(await signedIn(a)).toBe(true);
		expect((await redeem(code)).statusCode).toBe(200);
	});

	it('is about the ids of WireCloud in exactly these letters', async () => {
		await newPerson('a', [c1]);
		await apply(revoked('C1'), revoked('c1', 'A'));
		expect(await access('a')).toEqual(['c1:member:t1,t2']);
	});
});

it('membership.role_changed sets the role', async () => {
	const a = await newPerson('a', [c1, c2]);
	await newPerson('b', [c1]);
	const fields = { company: 'c1', account: 'a', role: 'admin' };
	expect(await apply(event('membership.role_changed', fields))).toEqual(
		APPLIED
	);
	expect(await access('a')).toEqual(['c1:admin:t1,t2', 'c2:member:t3']);
	expect(await access('b')).toEqual(['c1:member:t1,t2']);
	expect(await signedIn(a)).toBe(true);
	// Makes nobody a member
	await apply(
		event('membership.role_changed', {
			...fields,
			company: 'c2',
			account: 'b',
		})
	);
	expect(await access('b')).toEqual(['c1:member:t1,t2']);
});

it('org.deleted takes the company from everyone', async () => {
	const a = await newPerson('a', [c1]);
	const b = await newPerson('b', [c1, c2]);
	const c = await newPerson('c', [c1], { private_access: true });
	const { code } = await throughWindow(who('a', [c1]));
	expect(await apply(event('org.deleted', { company: 'c1' }))).toEqual(
		APPLIED
	);
	expect(await access('a')).toEqual([]);
	expect(await access('b')).toEqual(['c2:member:t3']);
	expect(await access('c')).toEqual([]);
	expect([await signedIn(a), await signedIn(b), await signedIn(c)]).toEqual([
		false,
		true,
		true,
	]);
	expect((await redeem(code)).statusCode).toBe(401);
});

describe('org.suspended and org.resumed', () => {
	it('of a company: note it, the members stay', async () => {
		const a = await newPerson('a', [c1]);
		const owner = `o:${await localId('company', 'c1')}`;
		const suspend = () => event('org.suspended', { company: 'c1' });
		expect(await apply(suspend(), suspend())).toEqual({
			...APPLIED,
			applied: 2,
		});
		expect(await suspended()).toEqual([owner]);
		expect(await access('a')).toEqual(['c1:member:t1,t2']);
		expect(await signedIn(a)).toBe(true);
		// A sign-in does not end it.
		await signIn(who('a', [c1]));
		expect(await suspended()).toEqual([owner]);
		expect(await apply(event('org.resumed', { company: 'c1' }))).toEqual(
			APPLIED
		);
		expect(await suspended()).toEqual([]);
	});

	it('of a person: end and begin private access', async () => {
		const a = await newPerson('a', [], { private_access: true });
		const b = await newPerson('b', [c1], { private_access: true });
		const { code } = await throughWindow(
			who('a', [], { private_access: true })
		);
		await apply(
			event('org.suspended', { account: 'a' }),
			event('org.suspended', { account: 'b' })
		);
		const owners = [`u:${a.userId}`, `u:${b.userId}`].sort();
		expect(await suspended()).toEqual(owners);
		expect((await userOfSub('a')).privateAccess).toBe(false);
		expect((await userOfSub('b')).privateAccess).toBe(false);
		expect(await signedIn(a)).toBe(false);
		expect((await redeem(code)).statusCode).toBe(401);
		expect(await signedIn(b)).toBe(true);
		expect(await access('b')).toEqual(['c1:member:t1,t2']);

		await apply(event('org.resumed', { account: 'b' }));
		expect(await suspended()).toEqual([`u:${a.userId}`]);
		expect((await userOfSub('b')).privateAccess).toBe(true);
	});
});

it.each(['account.suspended', 'account.deleted'])(
	'%s ends everything but the data',
	async (type) => {
		const a = await newPerson('a', [c1, c2], { private_access: true });
		const b = await newPerson('b', [c1]);
		const account = who('a', [c1, c2], { private_access: true });
		const { code } = await throughWindow(account);
		expect(await apply(event(type, { account: 'a' }))).toEqual(APPLIED);
		expect(await access('a')).toEqual([]);
		expect((await userOfSub('a')).privateAccess).toBe(false);
		expect(await signedIn(a)).toBe(false);
		expect((await redeem(code)).statusCode).toBe(401);
		expect(await signedIn(b)).toBe(true);
		expect(await access('b')).toEqual(['c1:member:t1,t2']);
		// Back at WireCloud, the person finds the same vault.
		const again = await signIn(account);
		expect(again.userId).toBe(a.userId);
		const answer = await post(
			'sync',
			{ accountId: a.accountId, keys: 0, vaults: {} },
			again.headers
		);
		expect(answer.body).toContain(id('item-a'));
	}
);

it('a sign-in ends the suspension of a person only with private access', async () => {
	const a = await newPerson('a', [c1], { private_access: true });
	await apply(event('org.suspended', { account: 'a' }));
	await signIn(who('a', [c1]));
	expect(await suspended()).toEqual([`u:${a.userId}`]);
	await signIn(who('a', [c1], { private_access: true }));
	expect(await suspended()).toEqual([]);
});

describe('teams', () => {
	it('team.deleted takes it from everyone, only with its own company', async () => {
		const a = await newPerson('a', [c1, c2]);
		await newPerson('b', [c1]);
		await apply(event('team.deleted', { company: 'c2', team: 't1' }));
		expect(await prisma.team.count()).toBe(3);
		expect(
			await apply(event('team.deleted', { company: 'c1', team: 't1' }))
		).toEqual(APPLIED);
		expect(await access('a')).toEqual(['c1:member:t2', 'c2:member:t3']);
		expect(await access('b')).toEqual(['c1:member:t2']);
		expect(await prisma.team.count()).toBe(2);
		expect((await userOfSub('a')).accessEndedAt).not.toBeNull();
		expect(await signedIn(a)).toBe(true);
	});

	it('team.member_added adds members, also to a new team', async () => {
		await newPerson('a', [c1]);
		await newPerson('b', [c2]);
		const added = (account: string, team: string, team_name = 'New') =>
			event('team.member_added', {
				company: 'c1',
				account,
				team,
				team_name,
			});
		expect(await apply(added('a', 't9'))).toEqual(APPLIED);
		await apply(added('a', 't9', 'Newer'), added('b', 't8'));
		expect(await access('a')).toEqual(['c1:member:t1,t2,t9']);
		// Not a member of the company: that comes with the next sign-in.
		expect(await access('b')).toEqual(['c2:member:t3']);
		const names = (await prisma.team.findMany()).map(({ name }) => name);
		expect(names.sort()).toEqual([
			'Newer',
			'Team t1',
			'Team t2',
			'Team t3',
		]);
	});

	it('team.member_removed takes one team from one person', async () => {
		const a = await newPerson('a', [c1]);
		await newPerson('b', [c1]);
		const removed = (company: string) =>
			event('team.member_removed', { company, account: 'a', team: 't1' });
		await newPerson('c', [c2]);
		await apply(removed('c2'));
		expect(await access('a')).toEqual(['c1:member:t1,t2']);
		expect(await apply(removed('c1'))).toEqual(APPLIED);
		expect(await access('a')).toEqual(['c1:member:t2']);
		expect(await access('b')).toEqual(['c1:member:t1,t2']);
		expect(await signedIn(a)).toBe(true);
	});
});

describe('membership.snapshot', () => {
	it('ends what is not listed and sets the roles, in the companies it names', async () => {
		const a = await newPerson('a', [c1, c2]);
		const b = await newPerson('b', [c1]);
		const c = await newPerson('c', [c2]);
		const { code } = await throughWindow(who('b', [c1]));
		expect(await apply(snapshot([['c1', 'a', 'owner']]))).toEqual(APPLIED);
		expect(await access('a')).toEqual(['c1:owner:t1,t2', 'c2:member:t3']);
		expect(await access('b')).toEqual([]);
		expect(await signedIn(a)).toBe(true);
		expect(await signedIn(b)).toBe(false);
		expect((await redeem(code)).statusCode).toBe(401);
		// c2 is not in it.
		expect(await access('c')).toEqual(['c2:member:t3']);
		expect(await signedIn(c)).toBe(true);
	});

	it('empties a company that is only listed as one', async () => {
		await newPerson('a', [c1, c2]);
		await apply(
			snapshot([], { companies: [{ company: 'c1', plan: null }] })
		);
		expect(await access('a')).toEqual(['c2:member:t3']);
	});

	it('adds no membership and nobody', async () => {
		await newPerson('a', [c1]);
		await newPerson('b', [c2]);
		const rows: [string, string][] = [
			['c1', 'a'],
			['c1', 'b'],
			['c1', 'nobody'],
			['c9', 'a'],
		];
		await apply(
			snapshot(rows, {
				companies: [{ company: 'c9', plan: { key: 'p' } }],
				private_accounts: ['nobody'],
			})
		);
		expect(await access('a')).toEqual(['c1:member:t1,t2']);
		expect(await access('b')).toEqual(['c2:member:t3']);
		expect(await plans()).toEqual({});
	});

	it('never ends or gives private access, but spares the sessions of whom it lists', async () => {
		const a = await newPerson('a', [c1], { private_access: true });
		const b = await newPerson('b', [c1]);
		const c = await newPerson('c', [c1]);
		const companies = [{ company: 'c1', plan: null }];
		await apply(snapshot([], { companies, private_accounts: ['b'] }));
		expect(await signedIn(a)).toBe(true);
		expect((await userOfSub('a')).privateAccess).toBe(true);
		expect(await signedIn(b)).toBe(true);
		// WireCloud's list ignores bans and subscriptions: only a sign-in gives it.
		expect((await userOfSub('b')).privateAccess).toBe(false);
		expect((await userOfSub('b')).accessEndedAt).not.toBeNull();
		expect(await signedIn(c)).toBe(false);
	});

	it('sets the plans of the companies and ends their suspension', async () => {
		const plan = (key: string, limits?: object) => ({ key, limits });
		await newPerson('a', [
			{ ...c1, plan: plan('small', { vaults: 1 }) },
			{ ...c2, plan: plan('small') },
			company('c3', { plan: plan('small') }),
		]);
		const [o1, o2, o3] = await Promise.all(
			['c1', 'c2', 'c3'].map(
				async (c) => `o:${await localId('company', c)}`
			)
		);
		await apply(
			...['c1', 'c3'].map((c) => event('org.suspended', { company: c })),
			event('org.suspended', { account: 'a' })
		);
		const all: [string, string][] = [
			['c1', 'a'],
			['c2', 'a'],
			['c3', 'a'],
		];
		const limits = { vaults: 20, x: { y: [1, null] } };
		const user = `u:${await localId('user', 'a')}`;
		await apply(
			snapshot(all, {
				companies: [
					{ company: 'c1', plan: plan('big', limits), image: null },
					{ company: 'c2', plan: null },
				],
				private_accounts: ['a'],
			})
		);
		expect(await plans()).toEqual({
			[o1!]: ['big', limits],
			[o3!]: ['small', {}],
		});
		// c3 is not among `companies`, and that of a person ends by an event.
		expect(await suspended()).toEqual([o3!, user].sort());
		expect(o2).toBeDefined();
	});

	it.each([
		['membership', { memberships: [{ company: 'c1', account: 'a' }] }],
		[
			'role',
			{ memberships: [{ company: 'c1', account: 'a', role: 'boss' }] },
		],
		['company', { companies: [{ company: 'c1', plan: null }, {}] }],
		['plan', { companies: [{ company: 'c1', plan: { limits: {} } }] }],
		['private account', { private_accounts: [1] }],
		['list', { memberships: null }],
	])('is refused as a whole for a bad %s', async (_, fields) => {
		await newPerson('a', [c1]);
		await newPerson('b', [c1]);
		const good = { company: 'c1', account: 'b', role: 'admin' };
		const { memberships = [], ...others } = fields as {
			memberships?: object[] | null;
		};
		const bad = snapshot([], {
			...others,
			memberships: memberships && [good, ...memberships],
		});
		expect(await apply(bad)).toEqual(REJECTED);
		expect(await access('a')).toEqual(['c1:member:t1,t2']);
		expect(await access('b')).toEqual(['c1:member:t1,t2']);
	});
});

describe('a provisioner', () => {
	/// That of company c1, whose owner is `a`, with the org key.
	async function addProvisioner() {
		const { userId } = await newPerson('a', [
			company('c1', { tool_role: 'owner' }),
		]);
		const organizationId = await localId('company', 'c1');
		const orgKey = { keyId: 1, publicKey: 'org' };
		await prisma.orgKey.create({ data: { organizationId, ...orgKey } });
		const memberId = id('provisioner');
		const token = await provisioners.create(
			userId,
			organizationId,
			memberId
		);
		await provisioners.setup({
			...{ token, newToken: 'new', tag: 'tag' },
			key: { publicKey: vectors.account.record.publicKey, wrap: '' },
		});
		const grant = { keyId: 1, memberId, from: 'a', wrap: '' };
		await prisma.orgKeyGrant.create({ data: { organizationId, ...grant } });
		return memberId;
	}

	it('is left alone by the list of WireCloud, which does not know it', async () => {
		const memberId = await addProvisioner();
		const token = await provisioners.startSession('new', log);
		const listed = snapshot([['c1', 'a', 'owner']], {
			companies: [{ company: 'c1' }],
		});
		const empty = snapshot([], { companies: [{ company: 'c1' }] });
		expect((await deliver([listed, empty])).json()).toEqual({
			...APPLIED,
			applied: 2,
		});
		const where = { id: memberId };
		expect(await prisma.member.findUnique({ where })).toMatchObject({
			...{ restingAt: null, endsAt: null, role: 'member' },
		});
		expect(
			await prisma.session.count({ where: { userId: memberId } })
		).toBe(1);
		expect(token).toEqual(expect.any(String));
	});

	const about = { company: 'c1', account: 'a' };
	const events = (...all: object[]) => deliver(all);
	it.each([
		['an event', () => events(event('membership.revoked', about))],
		[
			'another role',
			() =>
				events(
					event('membership.role_changed', {
						...about,
						role: 'member',
					})
				),
		],
		[
			'the list',
			() => events(snapshot([], { companies: [{ company: 'c1' }] })),
		],
		[
			'the end of the account',
			() => events(event('account.suspended', { account: 'a' })),
		],
		['a sign-in without the company', () => signIn(who('a', [c2]))],
	])('loses its unused access when %s takes the admin', async (_, go) => {
		const { userId } = await newPerson('a', [
			company('c1', { tool_role: 'admin' }),
		]);
		const organizationId = await localId('company', 'c1');
		const orgKey = { keyId: 1, publicKey: 'org' };
		await prisma.orgKey.create({ data: { organizationId, ...orgKey } });
		const memberId = id('provisioner');
		await provisioners.create(userId, organizationId, memberId);
		await go();
		expect(await prisma.provisioner.count()).toBe(0);
		expect(
			await prisma.auditEvent.findMany({
				where: { action: 'provisioner.remove' },
			})
		).toMatchObject([{ actorId: null, data: { memberId } }]);
	});

	it.each([
		['the end of the membership', false],
		['another role before that', true],
	])(
		'keeps what was made since the admin rests at %s',
		async (_, isDemoted) => {
			const [a, b] = [
				await newPerson('a', [company('c1', { tool_role: 'admin' })]),
				await newPerson('b', [company('c1', { tool_role: 'admin' })]),
			];
			const organizationId = await localId('company', 'c1');
			const orgKey = { keyId: 1, publicKey: 'org' };
			await prisma.orgKey.create({ data: { organizationId, ...orgKey } });
			const create = (userId: string, name: string) =>
				provisioners.create(userId, organizationId, id(name));
			await create(a.userId, 'first');
			await deliver([event('membership.revoked', about)]);
			expect(await prisma.provisioner.count()).toBe(0);

			await create(b.userId, 'second');
			const role = event('membership.role_changed', {
				...about,
				role: 'member',
			});
			if (isDemoted) await deliver([role]);
			await prisma.member.updateMany({
				where: { userId: a.userId },
				data: { endsAt: new Date(0) },
			});
			await endDue(log);
			expect(
				await prisma.member.count({ where: { userId: a.userId } })
			).toBe(0);
			expect(await prisma.provisioner.findMany()).toMatchObject([
				{ memberId: id('second') },
			]);
		}
	);

	it('goes with the company after what it does at that moment', async () => {
		const id = await addProvisioner();
		const gone = event('org.deleted', { company: 'c1' });
		await besideIt(id, await localId('company', 'c1'), async () =>
			expect((await deliver([gone])).json()).toEqual(APPLIED)
		);
		expect(await prisma.user.count({ where: { id } })).toBe(0);
	});

	it('goes with the company', async () => {
		const id = await addProvisioner();
		const gone = event('org.deleted', { company: 'c1' });
		expect((await deliver([gone])).json()).toEqual(APPLIED);
		expect(await prisma.member.count()).toBe(0);
		expect(await prisma.provisioner.count()).toBe(0);
		expect(await prisma.user.count({ where: { id } })).toBe(0);
	});
});

describe('the plans of a sign-in', () => {
	it('are stored, and go when the token has none', async () => {
		const limits = { vaults: 5 };
		const a = await newPerson(
			'a',
			[{ ...c1, plan: { key: 'team', limits } }, c2],
			{ private_access: true, private_plan: { key: 'solo' } }
		);
		const o1 = `o:${await localId('company', 'c1')}`;
		expect(await plans()).toEqual({
			[o1]: ['team', limits],
			[`u:${a.userId}`]: ['solo', {}],
		});
		await signIn(who('a', [c1]));
		expect(await plans()).toEqual({});
	});
});

describe('delivery', () => {
	const role = (role: string, company = 'c1', account = 'a') =>
		event('membership.role_changed', { company, account, role });

	it('applies an id once and nothing older than the last', async () => {
		await newPerson('a', [c1, c2]);
		const [old, first] = [role('owner'), role('admin')];
		expect(await apply(first)).toEqual(APPLIED);
		const again = { ...first, role: 'owner', sequence: 99 };
		expect(await apply(again)).toEqual(IGNORED);
		expect(await apply(old)).toEqual(IGNORED);
		expect(await access('a')).toEqual(['c1:admin:t1,t2', 'c2:member:t3']);
	});

	it('counts for each company and each person', async () => {
		await newPerson('a', [c1, c2]);
		const early = [
			role('admin', 'c2'),
			event('account.suspended', { account: 'a' }),
		];
		expect(await apply(role('owner'))).toEqual(APPLIED);
		expect(await apply(early[0]!)).toEqual(APPLIED);
		expect(await access('a')).toEqual(['c1:owner:t1,t2', 'c2:admin:t3']);
		expect(await apply(early[1]!)).toEqual(APPLIED);
		expect(await access('a')).toEqual([]);
	});

	it('applies several of one company in their order', async () => {
		await newPerson('a', [c1]);
		const events = [role('owner'), role('admin'), role('member')];
		expect(await apply(...events, role('admin'))).toEqual({
			...APPLIED,
			applied: 4,
		});
		expect(await access('a')).toEqual(['c1:admin:t1,t2']);
	});

	it('applies a batch once that comes twice at the same moment', async () => {
		await newPerson('a', [c1]);
		const events = Array.from({ length: 20 }, (_, i) =>
			role(i % 2 ? 'admin' : 'owner')
		);
		const answers = await Promise.all(
			[1, 2, 3].map(async () =>
				(await deliver(events)).json<typeof APPLIED>()
			)
		);
		expect(answers.reduce((n, a) => n + a.applied, 0)).toBe(20);
		expect(answers.reduce((n, a) => n + a.ignored, 0)).toBe(40);
		expect(await access('a')).toEqual(['c1:admin:t1,t2']);
	});

	it('waits for another server that applies one', async () => {
		await newPerson('a', [c1]);
		const events = [role('owner'), role('admin')];
		let answer: ReturnType<typeof deliver> | undefined;
		await transaction(async (tx) => {
			await tx.$queryRaw`SELECT * FROM InstanceSetting
				WHERE \`key\` = 'events-lock' FOR UPDATE`;
			answer = deliver(events);
			await new Promise((resolve) => setTimeout(resolve, 300));
			await tx.contractEvent.create({
				data: {
					issuer: cloud.url,
					eventId: 'e2',
					scopeKey: 'company:c1',
					sequence: 2,
				},
			});
		});
		expect((await answer!).json()).toEqual({ ...IGNORED, ignored: 2 });
	});

	it('rejects what it does not understand and applies the rest', async () => {
		await newPerson('a', [c1]);
		const good = role('admin');
		expect(
			await apply(
				null as never,
				'text' as never,
				event('something.new', { company: 'c1' }),
				event('membership.revoked', { company: 'c1' }),
				event('membership.revoked', { company: 'c1', account: 'a b' }),
				role('boss'),
				event('org.suspended'),
				event('org.suspended', { company: 'c1', account: 'a' }),
				event('team.member_added', {
					company: 'c1',
					account: 'a',
					team: 't',
				}),
				{ ...role('owner'), id: '' },
				{ ...role('owner'), sequence: 1.5 },
				{ ...role('owner'), sequence: -1 },
				good
			)
		).toEqual({ applied: 1, ignored: 0, rejected: 12 });
		expect(await access('a')).toEqual(['c1:admin:t1,t2']);
		expect(await suspended()).toEqual([]);
		// Those that were rejected do not count for the order.
		expect(await prisma.contractEvent.count()).toBe(1);
	});

	it('understands every event of the description', async () => {
		await newPerson('a', [c1]);
		const { events } = (
			await inject({ url: '/.well-known/wirecloud-tool.json' })
		).json<{ events: string[] }>();
		expect(events).toHaveLength(11);
		for (const type of events) {
			const both = {
				company: 'x',
				account: type.startsWith('org.') ? undefined : 'x',
				team: 'x',
				team_name: 'X',
				role: 'member',
				memberships: [],
			};
			expect(await apply(event(type, both)), type).toEqual(APPLIED);
		}
	});

	it('changes and creates nothing for whom it does not know', async () => {
		await newPerson('a', [c1]);
		const mirror = async () => [
			await prisma.externalRef.count(),
			await prisma.member.count(),
			await prisma.team.count(),
			await prisma.teamMember.count(),
			await suspended(),
			(await userOfSub('a')).accessEndedAt,
		];
		const before = await mirror();
		const added = { team: 'n', team_name: 'N' };
		const events = [
			event('membership.revoked', { company: 'n', account: 'a' }),
			event('membership.revoked', { company: 'c1', account: 'n' }),
			event('membership.role_changed', {
				company: 'c1',
				account: 'n',
				role: 'admin',
			}),
			event('org.deleted', { company: 'n' }),
			event('org.suspended', { company: 'n' }),
			event('org.suspended', { account: 'n' }),
			event('org.resumed', { account: 'n' }),
			event('account.deleted', { account: 'n' }),
			event('team.deleted', { company: 'c1', team: 'n' }),
			event('team.member_added', {
				company: 'c1',
				account: 'n',
				...added,
			}),
			event('team.member_added', {
				company: 'n',
				account: 'a',
				...added,
			}),
			event('team.member_removed', {
				company: 'c1',
				account: 'a',
				team: 'n',
			}),
		];
		expect(await apply(...events)).toEqual({ ...APPLIED, applied: 12 });
		expect(await mirror()).toEqual(before);
	});

	it('takes at most 100 and nothing else', async () => {
		const events = Array.from({ length: 101 }, () => role('admin'));
		expect((await deliver(events)).statusCode).toBe(400);
		expect((await deliver(events)).json()).toEqual({ code: 'V-IP' });
		expect((await deliver(events.slice(1))).statusCode).toBe(200);
		expect((await deliver('x')).statusCode).toBe(400);
		expect((await deliver(undefined)).statusCode).toBe(400);
	});
});

it('the log tells of events without effect, but not whom they are about', async () => {
	await newPerson('a', [c1]);
	const lines: string[] = [];
	const app = await buildApp({ log: { write: (l) => lines.push(l) } });
	const token = await cloud.adminToken('events:write');
	const old = event('org.suspended', { company: 'c1' });
	const last = event('org.resumed', { company: 'c1' });
	const both = { company: 'c1', account: 'a' };
	const events = [
		last,
		last,
		old,
		event('secret.type', both),
		'secret',
		event('membership.revoked', { account: 'a' }),
		event('membership.role_changed', { ...both, role: 'boss' }),
		event('membership.role_changed', both),
		snapshot([['c1', 'a', 'boss']]),
	];
	const res = await app.inject({
		method: 'POST',
		url: URL_PATH,
		headers: { authorization: `Bearer ${token}` },
		payload: { events },
	});
	expect(res.json()).toEqual({ applied: 1, ignored: 2, rejected: 6 });
	const warned = lines
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter(({ level }) => level === 40)
		.map(({ code, type }) => [code, type]);
	expect(warned).toEqual([
		['WC-SQ', 'org.suspended'],
		['WC-EV', undefined],
		['WC-EV', undefined],
		['WC-EV', 'membership.revoked'],
		['WC-UR', 'membership.role_changed'],
		['WC-EV', 'membership.role_changed'],
		['WC-UR', 'membership.snapshot'],
	]);
	const log = lines.join('');
	for (const text of ['secret', 'boss', '"a"', '"c1"', '"e1"', token])
		expect(log).not.toContain(text);
});

describe('an error of the database', () => {
	/// Makes the last statement of a revocation fail.
	const trigger = (when: string) =>
		prisma.$executeRawUnsafe(
			`CREATE TRIGGER test_fail BEFORE ${when} FOR EACH ROW
			SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'test'`
		);
	afterEach(() =>
		prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_fail')
	);

	it.each([
		['membership.revoked', { company: 'c1', account: 'a' }],
		['account.deleted', { account: 'a' }],
		['org.deleted', { company: 'c1' }],
		[
			'membership.snapshot',
			{ memberships: [], companies: [{ company: 'c1' }] },
		],
	])(
		'leaves nothing half of %s, which then comes again',
		async (type, fields) => {
			const a = await newPerson('a', [c1]);
			const lines: string[] = [];
			const app = await buildApp({
				log: { write: (l) => lines.push(l) },
			});
			const first = event('team.member_added', {
				company: 'c1',
				account: 'a',
				team: 't9',
				team_name: 'New',
			});
			const events = [first, event(type, fields)];
			const token = await cloud.adminToken('events:write');
			const request = () =>
				app.inject({
					method: 'POST',
					url: URL_PATH,
					headers: { authorization: `Bearer ${token}` },
					payload: { events },
				});
			await trigger('DELETE ON Session');
			const res = await request();
			expect([res.statusCode, res.json()]).toEqual([500, { code: 'IE' }]);
			// The one before is whole, of this one there is nothing.
			expect(await access('a')).toEqual(['c1:member:t1,t2,t9']);
			expect(await signedIn(a)).toBe(true);
			expect((await userOfSub('a')).accessEndedAt).toBeNull();
			expect(await prisma.contractEvent.count()).toBe(1);
			await prisma.$executeRawUnsafe('DROP TRIGGER test_fail');
			expect((await request()).json()).toEqual({
				applied: 1,
				ignored: 1,
				rejected: 0,
			});
			expect(await access('a')).toEqual([]);
			expect(await signedIn(a)).toBe(false);

			const log = lines.join('');
			expect(log).toContain('request failed');
			for (const secret of [
				token,
				'c1',
				a.userId,
				await localId('company', 'c1'),
				'Company',
				'@example.com',
			]) {
				expect(log).not.toContain(secret);
			}
		}
	);
});

describe('the token', () => {
	const events = [{ type: 'x' }];

	it.each<[string, AdminTokenChanges | undefined, string?]>([
		['of a person', { typ: 'JWT' }],
		['for another audience', { aud: 'https://other.example.com' }],
		['without the scope', undefined, 'orgs:write'],
	])('%s is refused', async (_, changes, scope) => {
		const res = await deliver(events, changes, scope);
		expect([res.statusCode, res.json()]).toEqual([401, { code: 'A-UA' }]);
	});

	it('is needed', async () => {
		const res = await inject({ method: 'POST', url: URL_PATH });
		expect(res.statusCode).toBe(401);
	});

	it('is checked before the body is read, of up to 64 MiB', async () => {
		const app = await buildApp();
		await app.listen({ port: 0, host: '127.0.0.1' });
		try {
			const { port } = app.server.address() as AddressInfo;
			const url = `http://127.0.0.1:${port}${URL_PATH}`;
			/// The status, for a body that is announced but never sent.
			const announced = (token: string, length: number) =>
				new Promise<string>((resolve, reject) => {
					const socket = connect(port, '127.0.0.1', () =>
						socket.write(
							`POST ${URL_PATH} HTTP/1.1\r\nHost: x\r\n` +
								`Authorization: Bearer ${token}\r\n` +
								'Content-Type: application/json\r\n' +
								`Content-Length: ${length}\r\n\r\n{`
						)
					);
					socket.once('data', (data) => {
						resolve(data.toString().split(' ')[1]!);
						socket.destroy();
					});
					socket.once('error', reject);
				});
			const MIB = 1024 * 1024;
			expect(await announced('x', 64 * MIB - 1)).toBe('401');
			expect(await announced('x', 65 * MIB)).toBe('401');
			const token = await cloud.adminToken('events:write');
			expect(await announced(token, 64 * MIB + 1)).toBe('413');
			const send = (authorization: string) =>
				fetch(url, {
					method: 'POST',
					headers: {
						authorization,
						'content-type': 'application/json',
					},
					body: JSON.stringify({ events: ['x'.repeat(63 * MIB)] }),
				});
			expect(await (await send(`Bearer ${token}`)).json()).toEqual(
				REJECTED
			);
		} finally {
			await app.close();
		}
	});

	it('counts for the limit of requests also if it is wrong', async () => {
		let status = 0;
		for (let i = 0; i <= 300; i++) {
			const res = await inject({
				method: 'POST',
				url: URL_PATH,
				remoteAddress: '10.9.9.9',
			});
			status = res.statusCode;
		}
		expect(status).toBe(429);
	});
});

describe('beside a sign-in', () => {
	/// Runs `during` after WireCloud has issued the token and before it is used.
	async function signInBeside(
		account: ReturnType<typeof person>,
		during: () => Promise<unknown>
	) {
		const opened = await open();
		const url = await atCloud(opened, account);
		const real = globalThis.fetch;
		vi.spyOn(globalThis, 'fetch').mockImplementation(
			async (input, init) => {
				const res = await real(input, init);
				if (typeof input === 'string' && input.endsWith('/token'))
					await during();
				return res;
			}
		);
		const answer = await comeBack(url, cookieOf(opened));
		vi.restoreAllMocks();
		return answer;
	}

	it.each([
		[
			'membership.revoked',
			() => event('membership.revoked', { company: 'c1', account: 'a' }),
		],
		['membership.snapshot', () => snapshot([['c1', 'b']])],
		['org.deleted', () => event('org.deleted', { company: 'c1' })],
	])('%s is not undone by an older token', async (_, make) => {
		const a = await newPerson('a', [c1, c2]);
		await newPerson('b', [c1]);
		const { error } = await signInBeside(who('a', [c1, c2]), () =>
			apply(make())
		);
		expect(error).toBe('failed');
		expect(await access('a')).toEqual(['c2:member:t3']);
		expect(await signedIn(a)).toBe(true);
		await signIn(who('a', [c2]));
	});

	it('a revocation counts too if the membership is still to come', async () => {
		await newPerson('a', [c2]);
		await newPerson('b', [c1]);
		const { error } = await signInBeside(who('a', [c1, c2]), () =>
			apply(event('membership.revoked', { company: 'c1', account: 'a' }))
		);
		expect(error).toBe('failed');
		expect(await access('a')).toEqual(['c2:member:t3']);
	});

	const one = { company: 'c1', account: 'a' };
	it.each<[string, () => object]>([
		[
			'membership.role_changed',
			() => event('membership.role_changed', { ...one, role: 'admin' }),
		],
		[
			'team.member_removed',
			() => event('team.member_removed', { ...one, team: 't1' }),
		],
		[
			'team.deleted',
			() => event('team.deleted', { company: 'c1', team: 't1' }),
		],
		['a role of a snapshot', () => snapshot([['c1', 'a', 'admin']])],
	])('%s is not undone by an older token', async (_, make) => {
		const a = await newPerson('a', [c1]);
		const { error } = await signInBeside(who('a', [c1]), () =>
			apply(make())
		);
		expect(error).toBe('failed');
		expect(await access('a')).not.toEqual(['c1:member:t1,t2']);
		expect(await signedIn(a)).toBe(true);
		expect((await throughWindow(who('a', [c1]))).error).toBeNull();
	});

	it.each<[string, () => object]>([
		[
			'membership.role_changed',
			() => event('membership.role_changed', { ...one, role: 'member' }),
		],
		[
			'team.member_removed',
			() => event('team.member_removed', { ...one, team: 't3' }),
		],
		[
			'team.deleted',
			() => event('team.deleted', { company: 'c2', team: 't3' }),
		],
	])('%s that changes nothing does not disturb it', async (_, make) => {
		await newPerson('a', [c1]);
		await newPerson('b', [c2]);
		const { error } = await signInBeside(who('a', [c1]), () =>
			apply(make())
		);
		expect(error).toBeNull();
	});

	it.each<[string, string, () => object]>([
		['company', 'a', () => event('org.deleted', { company: 'c1' })],
		['company', 'new', () => event('org.deleted', { company: 'c1' })],
		[
			'team',
			'a',
			() => event('team.deleted', { company: 'c1', team: 't1' }),
		],
		[
			'team',
			'new',
			() => event('team.deleted', { company: 'c1', team: 't1' }),
		],
	])(
		'a deleted %s is not joined by an older token of %s',
		async (_, sub, make) => {
			await newPerson('a', [c2]);
			await newPerson('b', [c1]);
			const account = who(sub, [c1]);
			const { error } = await signInBeside(account, () => apply(make()));
			expect(error).toBe('failed');
			expect(await prisma.member.count()).toBeLessThan(3);
			const names = (await prisma.team.findMany()).map(
				({ name }) => name
			);
			if (_ === 'team') expect(names).not.toContain('Team t1');
			expect(await access('a')).toEqual(['c2:member:t3']);
			// Asked later, WireCloud knows better than the event.
			expect((await throughWindow(account)).error).toBeNull();
			expect(await access(sub)).toContain('c1:member:t1,t2');
		}
	);

	it('a company is taken from someone who is just joining it', async () => {
		const { userId } = await newPerson('a', [c2]);
		const b = await newPerson('b', [c1]);
		const organizationId = await localId('company', 'c1');
		let answer: ReturnType<typeof deliver> | undefined;
		await transaction(async (tx) => {
			await lockUser(tx, userId);
			await tx.member.create({
				data: { organizationId, userId, role: 'member' },
			});
			answer = deliver([event('org.deleted', { company: 'c1' })]);
			await new Promise((resolve) => setTimeout(resolve, 300));
		});
		expect((await answer!).json()).toEqual(APPLIED);
		expect(await access('a')).toEqual(['c2:member:t3']);
		expect(await signedIn(b)).toBe(false);
	});

	it('a sign-in that waits for the end of a company fails', async () => {
		await newPerson('a', [c2]);
		await newPerson('b', [c1]);
		const id = await localId('company', 'c1');
		const opened = await open();
		const url = await atCloud(opened, who('a', [c1]));
		let answer: ReturnType<typeof comeBack> | undefined;
		await transaction(async (tx) => {
			await tx.$queryRaw`SELECT id FROM Organization
				WHERE id = ${id} FOR UPDATE`;
			answer = comeBack(url, cookieOf(opened));
			await new Promise((resolve) => setTimeout(resolve, 300));
			await tx.organization.update({
				where: { id },
				data: { deletedAt: new Date() },
			});
		});
		expect((await answer!).error).toBe('failed');
		expect(await access('a')).toEqual(['c2:member:t3']);
	});

	it('a snapshot that changes nothing does not disturb it', async () => {
		await newPerson('a', [c1]);
		const { error } = await signInBeside(who('a', [c1]), () =>
			apply(snapshot([['c1', 'a']]))
		);
		expect(error).toBeNull();
	});

	it.each([
		['membership.revoked', { company: 'c1', account: 'a' }],
		['account.suspended', { account: 'a' }],
	])('%s waits for one that is being written', async (type, fields) => {
		const { userId } = await newPerson('a', [c2]);
		await newPerson('b', [c1]);
		const organizationId = await localId('company', 'c1');
		let answer: ReturnType<typeof deliver> | undefined;
		await transaction(async (tx) => {
			await lockUser(tx, userId);
			answer = deliver([event(type, fields)]);
			await new Promise((resolve) => setTimeout(resolve, 300));
			await tx.member.create({
				data: { organizationId, userId, role: 'member' },
			});
		});
		expect((await answer!).json()).toEqual(APPLIED);
		expect(await access('a')).not.toContain('c1:member:');
	});

	it('a code is not redeemed beside the end of the access', async () => {
		const a = await newPerson('a', [c1]);
		const { code } = await throughWindow(who('a', [c1]));
		let applied: ReturnType<typeof deliver> | undefined;
		let answer: ReturnType<typeof redeem> | undefined;
		await transaction(async (tx) => {
			await lockUser(tx, a.userId);
			applied = deliver([event('account.suspended', { account: 'a' })]);
			await new Promise((resolve) => setTimeout(resolve, 150));
			answer = redeem(code);
			await new Promise((resolve) => setTimeout(resolve, 150));
		});
		expect((await applied!).json()).toEqual(APPLIED);
		expect((await answer!).statusCode).toBe(401);
		expect(await prisma.session.count()).toBe(0);
	});

	it('everything at once ends without an error', async () => {
		const subs = Array.from({ length: 6 }, (_, i) => `p${i}`);
		const people = [];
		for (const sub of subs) people.push(await newPerson(sub, [c1, c2]));
		const roles = ['owner', 'admin', 'member'];
		const before = await data();
		const events = Array.from({ length: 5 }, (_, round) => [
			snapshot(
				subs.flatMap((sub, i): [string, string, string][] => [
					['c1', sub, roles[(round + i) % 3]!],
				]),
				{ companies: [{ company: 'c1', plan: { key: `p${round}` } }] }
			),
			event('team.deleted', { company: 'c1', team: 't1' }),
			event('org.deleted', { company: 'c2' }),
		]).flat();
		const batches = Array.from({ length: 5 }, (_, i) =>
			events.slice(i * 3, i * 3 + 3)
		);
		const [delivered, signedInAgain, synced] = await Promise.all([
			(async () => {
				const answers = [];
				for (const batch of batches) answers.push(await deliver(batch));
				return answers;
			})(),
			(async () => {
				const answers = [];
				for (const sub of [...subs, ...subs])
					answers.push(await throughWindow(who(sub, [c2, c1])));
				return answers;
			})(),
			Promise.all(
				people.map((user, i) =>
					post(
						'changes',
						{
							epochs: user.epochs,
							changes: [item(`more-${i}`, `vault-p${i}`)],
						},
						user.headers
					)
				)
			),
		]);
		expect(delivered.map((r) => r.statusCode)).toEqual(Array(5).fill(200));
		// A sign-in may fail, but only because access was taken meanwhile.
		for (const { code, error } of signedInAgain)
			expect(code || error === 'failed').toBeTruthy();
		// Written, or signed out before
		for (const res of synced) expect([200, 401]).toContain(res.statusCode);
		const after = await data();
		expect(after.keys).toEqual(before.keys);
		expect(after.items).toEqual(expect.arrayContaining(before.items));
	});
});

it('a change of the keys and an event about the person both get through', async () => {
	const a = await newPerson('a', [c1, c2]);
	const [res, ...changes] = await Promise.all([
		deliver([
			event('membership.revoked', { company: 'c1', account: 'a' }),
			snapshot([['c2', 'a', 'admin']]),
		]),
		...Array.from({ length: 10 }, (_, i) =>
			post(
				'changes',
				{
					epochs: a.epochs,
					changes: [
						{ ...item(`i${i}`, 'vault-a'), d: sealed(`text ${i}`) },
					],
				},
				a.headers
			)
		),
	]);
	expect(res.json()).toEqual({ ...APPLIED, applied: 2 });
	expect(changes.map((c) => c.statusCode)).toEqual(Array(10).fill(200));
	expect(await prisma.item.count()).toBe(11);
	expect(await access('a')).toEqual(['c2:admin:t3']);
});

it('events older than 90 days go, except the latest of each', async () => {
	const at = (days: number) => new Date(Date.now() - days * DAY);
	const row = (
		eventId: string,
		scopeKey: string,
		sequence: number,
		days: number,
		issuer = cloud.url
	) => ({ issuer, eventId, scopeKey, sequence, createdAt: at(days) });
	await prisma.contractEvent.createMany({
		data: [
			row('old', 'company:c1', 1, 91),
			row('young', 'company:c1', 2, 89),
			row('latest', 'company:c1', 3, 1),
			row('old-only', 'account:a', 1, 400),
			row('old-first', 'snapshot', 7, 200),
			row('old-latest', 'snapshot', 8, 100),
			row('other-issuer', 'company:c1', 2, 100, 'https://x'),
		],
	});
	await clearEvents();
	const left = await prisma.contractEvent.findMany();
	expect(left.map((e) => e.eventId).sort()).toEqual([
		'latest',
		'old-latest',
		'old-only',
		'other-issuer',
		'young',
	]);
});
