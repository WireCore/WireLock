import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import { clearAudit, list, record } from '../src/services/AuditService.js';
import { auth, bearerOf, PASSWORD, signUp } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { inject } from './helpers/http.js';

const DAY = 86_400_000;
// Named, so that it is set back: without a mode it is `local`.
const original = { ...env, AUTH_MODE: undefined };
afterEach(() => Object.assign(env, original));

type Headers = Record<string, string>;
interface Person {
	headers: Headers;
	userId: string;
	email: string;
}
interface Org {
	id: string;
	name: string;
	role: string;
	memberId: string;
}
interface Invite {
	id: string;
	code: string;
	email: string;
	role: string;
	expiresAt: string;
	usedAt: string | null;
}
interface Event {
	id: number;
	at: string;
	actorId: string | null;
	action: string;
	data: object;
}

const call = (
	method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
	path: string,
	headers: Headers = {},
	payload?: object
) => inject({ method, url: `/api/v1/${path}`, headers, payload });

/// Status and code of an answer, only the status without one.
async function result(answer: ReturnType<typeof call>) {
	const res = await answer;
	const { statusCode } = res;
	if (statusCode < 400) return statusCode;
	return `${statusCode} ${res.json<{ code: string }>().code}`;
}

async function newPerson(name: string): Promise<Person> {
	const email = `${name}@example.com`;
	const headers = bearerOf(await signUp(email));
	const { id: userId } = await prisma.user.findUniqueOrThrow({
		where: { email },
	});
	return { headers, userId, email };
}

async function newOrg(by: Person, name = 'Acme'): Promise<Org> {
	const res = await call('POST', 'orgs', by.headers, { name });
	expect(res.statusCode).toBe(201);
	return res.json();
}

/// Puts `who` into the organisation; the id of the membership.
const add = async (org: Org, who: Person, role: string) =>
	(
		await prisma.member.create({
			data: { organizationId: org.id, userId: who.userId, role },
		})
	).id;

async function invite(org: Org, by: Person, email: string, role = 'member') {
	const res = await call('POST', `orgs/${org.id}/invites`, by.headers, {
		email,
		role,
	});
	expect(res.statusCode).toBe(201);
	return res.json<Invite>();
}

const accept = (code: string, headers: Headers) =>
	call('POST', `org-invites/${code}/accept`, headers);

const roles = async (org: Org) =>
	(
		await prisma.member.findMany({
			where: { organizationId: org.id },
			include: { user: true },
			orderBy: { user: { email: 'asc' } },
		})
	).map((m) => `${m.user.email.split('@')[0]} ${m.role}`);

const log = async (org: Org) =>
	(await list(org.id, {})).map(({ actorId, action, data }) => ({
		actorId,
		action,
		data,
	}));

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/// Runs `work` while another transaction holds the row, as a second server would.
const whileLocked = <T>(
	table: 'Organization' | 'User',
	id: string,
	work: (tx: Tx) => Promise<T>
) =>
	prisma.$transaction(
		async (tx) => {
			await tx.$queryRawUnsafe(
				`SELECT id FROM ${table} WHERE id = ? FOR UPDATE`,
				id
			);
			return work(tx);
		},
		{ isolationLevel: 'ReadCommitted', timeout: 20_000 }
	);

/// Waits until this many statements of the server hang, on whatever row.
const blocked = (count: number) =>
	vi.waitFor(
		async () => {
			const found = await prisma.$queryRaw<unknown[]>`
				SELECT ID FROM information_schema.PROCESSLIST
				WHERE DB = DATABASE() AND COMMAND <> 'Sleep' AND TIME_MS > 100`;
			expect(found).toHaveLength(count);
		},
		{ timeout: 5_000 }
	);

/// The answers to requests that all wait for the organisation, in this order.
async function queued<T>(org: Org, ...requests: (() => Promise<T>)[]) {
	const answers: Promise<T>[] = [];
	await whileLocked('Organization', org.id, async () => {
		for (const request of requests) {
			answers.push(request());
			await blocked(answers.length);
		}
	});
	return Promise.all(answers);
}

// The admin of the server; no member of the organisations of `olga`.
let root: Person;
let olga: Person;
let org: Org;
beforeEach(async () => {
	await resetDb();
	root = await newPerson('root');
	olga = await newPerson('olga');
	env.REGISTRATION = 'open';
	org = await newOrg(olga);
	env.REGISTRATION = 'invite';
});

describe('creating', () => {
	it('is for the admin of the server, or everyone when it is open', async () => {
		const create = (who?: Person, name: unknown = 'Acme') =>
			result(call('POST', 'orgs', who?.headers, { name }));
		expect(await create()).toBe('401 A-UA');
		expect(await create(root)).toBe(201);
		expect(await create(olga)).toBe('403 A-NATR');
		env.REGISTRATION = 'open';
		expect(await create(olga)).toBe(201);
		for (const name of ['', '  ', 'x'.repeat(256), 1]) {
			expect(await create(olga, name)).toBe('400 V-IP');
		}
	});

	it('makes the creator the owner', async () => {
		expect(org).toEqual({
			id: expect.any(String) as string,
			name: 'Acme',
			role: 'owner',
			memberId: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/) as string,
		});
		const res = await call('GET', `orgs/${org.id}/members`, olga.headers);
		expect(res.json()).toEqual([
			{
				id: org.memberId,
				userId: olga.userId,
				name: '',
				email: olga.email,
				role: 'owner',
				resting: false,
				key: null,
			},
		]);
		expect(await log(org)).toEqual([
			{ actorId: olga.userId, action: 'org.create', data: {} },
		]);
	});
});

describe('writing', () => {
	it('of one account leaves room for the others', async () => {
		const url = `orgs/${org.id}`;
		const renamed: Promise<unknown>[] = [];
		await whileLocked('Organization', org.id, async () => {
			for (let i = 0; i < 6; i++) {
				const name = `Name ${i}`;
				renamed.push(
					result(call('PATCH', url, olga.headers, { name }))
				);
			}
			await blocked(1);
			const other = result(
				call('POST', 'orgs', root.headers, { name: 'Other' })
			);
			const late = new Promise((resolve) => setTimeout(resolve, 3_000));
			expect(await Promise.race([other, late])).toBe(201);
		});
		expect(await Promise.all(renamed)).toEqual(Array(6).fill(204));
	});

	it('stops at 20 organisations that a person owns', async () => {
		const own = (count: number) =>
			prisma.$transaction(
				Array.from({ length: count }, () =>
					prisma.organization.create({
						data: {
							name: 'x',
							members: {
								create: { userId: root.userId, role: 'owner' },
							},
						},
					})
				)
			);
		await own(18);
		// Those of others do not count.
		await add(org, root, 'admin');
		const create = () =>
			result(call('POST', 'orgs', root.headers, { name: 'New' }));
		// Another server would not know the turns of this one.
		const all = await Promise.all([create(), create(), create()]);
		expect(all.sort()).toEqual([201, 201, '409 O-MO']);
		const { organizationId } = await prisma.member.findFirstOrThrow({
			where: { userId: root.userId, role: 'owner' },
		});
		const url = `orgs/${organizationId}`;
		expect(await result(call('DELETE', url, root.headers))).toBe(204);
		expect(await create()).toBe(201);
	});

	it('counts the organisations while the person is locked', async () => {
		let created: Promise<unknown>;
		await whileLocked('User', root.userId, async (tx) => {
			created = result(
				call('POST', 'orgs', root.headers, { name: 'New' })
			);
			await blocked(1);
			for (let i = 0; i < 20; i++) {
				await tx.organization.create({
					data: {
						name: 'x',
						members: {
							create: { userId: root.userId, role: 'owner' },
						},
					},
				});
			}
		});
		expect(await created!).toBe('409 O-MO');
	});
});

describe('rights', () => {
	/// Every route of an organisation, by the weakest role that may use it.
	const routes = (memberId: string, inviteId: string) =>
		[
			['member', 'GET', 'members'],
			['admin', 'GET', 'audit'],
			['admin', 'GET', 'invites'],
			['admin', 'POST', 'invites', { email: 'n@x.org', role: 'member' }],
			['admin', 'DELETE', `invites/${inviteId}`],
			['admin', 'PATCH', '', { name: 'New' }],
			['admin', 'PATCH', `members/${memberId}`, { role: 'admin' }],
			['admin', 'DELETE', `members/${memberId}`],
			['owner', 'DELETE', ''],
		] as const;
	const send = async (org: Org, who?: Person) => {
		const mia = await newPerson('mia');
		const memberId = await add(org, mia, 'member');
		const { id } = await invite(org, olga, 'later@example.com');
		const answers: [string, number | string][] = [];
		for (const [least, method, path, payload] of routes(memberId, id)) {
			const url = `orgs/${org.id}${path && `/${path}`}`;
			answers.push([
				least,
				await result(call(method, url, who?.headers, payload)),
			]);
		}
		return answers;
	};

	it.each([
		['member', ['member']],
		['admin', ['member', 'admin']],
		['owner', ['member', 'admin', 'owner']],
	])('of a role: %s', async (role, enough) => {
		const paul = await newPerson('paul');
		await add(org, paul, role);
		for (const [least, answer] of await send(org, paul)) {
			if (enough.includes(least)) expect(answer).toBeTypeOf('number');
			else expect(answer).toBe('403 A-NATR');
		}
	});

	it('hides the organisation from others, also the admin of the server', async () => {
		for (const [, answer] of await send(org, root)) {
			expect(answer).toBe('404 NF');
		}
		const unknown = { ...org, id: 'unknown' };
		const url = `orgs/${unknown.id}/members`;
		expect(await result(call('GET', url, olga.headers))).toBe('404 NF');
	});

	it('needs a session', async () => {
		for (const [, answer] of await send(org)) {
			expect(answer).toBe('401 A-UA');
		}
	});

	it('gives a resting member nothing, but shows it to the others', async () => {
		const paul = await newPerson('paul');
		const id = await add(org, paul, 'owner');
		const restingAt = new Date();
		await prisma.member.update({ where: { id }, data: { restingAt } });
		for (const [, answer] of await send(org, paul)) {
			expect(answer).toBe('404 NF');
		}
		const res = await call('GET', `orgs/${org.id}/members`, olga.headers);
		expect(res.json<{ id: string }[]>().find((m) => m.id === id)).toEqual(
			expect.objectContaining({ resting: true })
		);
		// Nobody would be left who can do anything
		const own = `orgs/${org.id}/members/${org.memberId}`;
		expect(await result(call('DELETE', own, olga.headers))).toBe(
			'409 O-LO'
		);
	});

	it('are those of WireCloud in that mode, only reading works', async () => {
		const { code } = await invite(org, olga, 'later@example.com');
		Object.assign(env, { AUTH_MODE: 'wirecloud', REGISTRATION: 'open' });
		const answers: unknown[] = [];
		for (const [, method, path, payload] of routes(org.memberId, 'x')) {
			const url = `orgs/${org.id}${path && `/${path}`}`;
			answers.push(
				await result(call(method, url, olga.headers, payload))
			);
		}
		expect(answers).toEqual([
			200,
			200,
			...Array<string>(7).fill('403 WC-MG'),
		]);
		for (const answer of [
			call('POST', 'orgs', olga.headers, { name: 'B' }),
			call('GET', `org-invites/${code}`),
			accept(code, olga.headers),
		]) {
			expect(await result(answer)).toBe('403 WC-MG');
		}
	});
});

describe('changing', () => {
	it('renames, and the log has no name', async () => {
		const url = `orgs/${org.id}`;
		const name = ' Umbrella ';
		expect(await result(call('PATCH', url, olga.headers, { name }))).toBe(
			204
		);
		expect(await prisma.organization.findFirst()).toMatchObject({
			name: 'Umbrella',
		});
		expect((await log(org))[0]).toEqual({
			actorId: olga.userId,
			action: 'org.rename',
			data: {},
		});
	});

	it('deletes members, teams and invitations, but not the log', async () => {
		const other = await newOrg(root, 'Other');
		await invite(other, root, 'x@example.com');
		const { code } = await invite(org, olga, 'paul@example.com');
		await prisma.team.create({
			data: {
				id: 't',
				organizationId: org.id,
				name: 'Team',
				members: { create: { userId: olga.userId } },
			},
		});
		const url = `orgs/${org.id}`;
		expect(await result(call('DELETE', url, olga.headers))).toBe(204);
		expect(await prisma.organization.count()).toBe(1);
		expect(await prisma.member.count()).toBe(1);
		expect(await prisma.teamMember.count()).toBe(0);
		expect(
			await prisma.instanceInvite.count({
				where: { organizationId: { not: null } },
			})
		).toBe(1);
		expect(await result(call('GET', `org-invites/${code}`))).toBe(
			'403 I-IV'
		);
		expect((await log(org)).map((e) => e.action)).toEqual([
			'org.delete',
			'invite.create',
			'org.create',
		]);
	});
});

describe('members', () => {
	const setRole = (by: Person, id: string, role: string) =>
		result(
			call('PATCH', `orgs/${org.id}/members/${id}`, by.headers, { role })
		);
	const remove = (by: Person, id: string) =>
		result(call('DELETE', `orgs/${org.id}/members/${id}`, by.headers));

	it('only owners make, change and remove owners', async () => {
		const anna = await newPerson('anna');
		const paul = await newPerson('paul');
		const annaId = await add(org, anna, 'admin');
		const paulId = await add(org, paul, 'member');
		expect(await setRole(anna, paulId, 'owner')).toBe('403 A-NATR');
		expect(await setRole(anna, annaId, 'owner')).toBe('403 A-NATR');
		for (const role of ['owner', 'admin', 'member']) {
			expect(await setRole(anna, org.memberId, role)).toBe('403 A-NATR');
		}
		expect(await remove(anna, org.memberId)).toBe('403 A-NATR');
		expect(await setRole(anna, paulId, 'boss')).toBe('400 V-IP');
		expect(await setRole(anna, 'x'.repeat(22), 'admin')).toBe('404 NF');
		expect(await setRole(anna, paulId, 'admin')).toBe(204);
		expect(await setRole(olga, paulId, 'owner')).toBe(204);
		expect(await setRole(olga, paulId, 'owner')).toBe(204);
		expect(await roles(org)).toEqual([
			'anna admin',
			'olga owner',
			'paul owner',
		]);
		const data = { memberId: paulId, userId: paul.userId };
		// The last one changed nothing.
		expect((await log(org)).slice(0, -1)).toEqual([
			{
				actorId: olga.userId,
				action: 'member.role',
				data: { ...data, from: 'admin', to: 'owner' },
			},
			{
				actorId: anna.userId,
				action: 'member.role',
				data: { ...data, from: 'member', to: 'admin' },
			},
		]);
	});

	it('leave or are removed, with their teams of this organisation', async () => {
		const anna = await newPerson('anna');
		const paul = await newPerson('paul');
		const annaId = await add(org, anna, 'member');
		const paulId = await add(org, paul, 'member');
		const other = await newOrg(root, 'Other');
		await add(other, paul, 'member');
		for (const { id } of [org, other]) {
			await prisma.team.create({
				data: {
					id: `t-${id}`,
					organizationId: id,
					name: 'Team',
					members: { create: { userId: paul.userId } },
				},
			});
		}
		expect(await remove(anna, paulId)).toBe('403 A-NATR');
		expect(await remove(anna, 'x'.repeat(22))).toBe('403 A-NATR');
		expect(await remove(anna, annaId)).toBe(204);
		expect(await remove(olga, paulId)).toBe(204);
		expect(await remove(olga, paulId)).toBe('404 NF');
		expect(await roles(org)).toEqual(['olga owner']);
		expect(await roles(other)).toEqual(['paul member', 'root owner']);
		expect(await prisma.teamMember.findMany()).toEqual([
			{ teamId: `t-${other.id}`, userId: paul.userId },
		]);
		expect((await log(org)).slice(0, 2)).toEqual([
			{
				actorId: olga.userId,
				action: 'member.remove',
				data: {
					memberId: paulId,
					userId: paul.userId,
					role: 'member',
				},
			},
			{
				actorId: anna.userId,
				action: 'member.leave',
				data: { memberId: annaId, role: 'member' },
			},
		]);
	});

	it.each([
		['removal', (id: string) => remove(olga, id)],
		['change of role', (id: string) => setRole(olga, id, 'admin')],
	])('are locked before the organisation: %s', async (_, change) => {
		const paul = await newPerson('paul');
		const id = await add(org, paul, 'member');
		let answer: Promise<unknown>;
		await whileLocked('User', paul.userId, async (tx) => {
			answer = change(id);
			await blocked(1);
			// Fails if the request holds it already
			await tx.$queryRaw`
				SELECT id FROM Organization WHERE id = ${org.id}
				FOR UPDATE NOWAIT`;
		});
		expect(await answer!).toBe(204);
	});

	it('are not reached through another organisation', async () => {
		const other = await newOrg(root, 'Other');
		expect(await setRole(olga, other.memberId, 'member')).toBe('404 NF');
		expect(await remove(olga, other.memberId)).toBe('404 NF');
	});

	it('keep their last owner', async () => {
		const anna = await newPerson('anna');
		await add(org, anna, 'admin');
		expect(await setRole(olga, org.memberId, 'admin')).toBe('409 O-LO');
		expect(await remove(olga, org.memberId)).toBe('409 O-LO');
		expect(await roles(org)).toEqual(['anna admin', 'olga owner']);
	});

	it.each([
		['demotes', (by: Person, id: string) => setRole(by, id, 'member')],
		['removes', remove],
	])('keep one owner if each %s the other at once', async (_, change) => {
		const paul = await newPerson('paul');
		for (let i = 0; i < 5; i++) {
			await prisma.member.deleteMany();
			const one = await add(org, olga, 'owner');
			const two = await add(org, paul, 'owner');
			const answers = await Promise.all([
				change(olga, two),
				change(paul, one),
			]);
			expect(answers.filter((answer) => answer === 204)).toHaveLength(1);
			const owners = { where: { role: 'owner' } };
			expect(await prisma.member.count(owners)).toBe(1);
		}
	});

	it('keep one owner if both step down at once', async () => {
		const paul = await newPerson('paul');
		const id = await add(org, paul, 'owner');
		const answers = await Promise.all([
			setRole(olga, org.memberId, 'member'),
			setRole(paul, id, 'member'),
		]);
		expect(answers.sort()).toEqual([204, '409 O-LO']);
	});
});

describe('invitations', () => {
	const register = (email: string, inviteCode: string) =>
		auth('sign-up/email', { email, password: PASSWORD, inviteCode });

	it('are listed, withdrawn and logged without address and code', async () => {
		const url = `orgs/${org.id}/invites`;
		const made = await invite(org, olga, 'Paul@Example.com', 'admin');
		expect(made).toEqual({
			id: expect.any(String) as string,
			code: expect.stringMatching(/^\w{4}-\w{4}-\w{4}$/) as string,
			email: 'paul@example.com',
			role: 'admin',
			expiresAt: expect.any(String) as string,
			usedAt: null,
		});
		const left = Date.parse(made.expiresAt) - Date.now();
		expect(Math.round(left / DAY)).toBe(14);
		expect((await call('GET', url, olga.headers)).json()).toEqual([made]);
		for (const payload of [
			{ email: 'p@example.com', role: 'owner' },
			{ email: 'p@example.com' },
			{ role: 'member' },
			{ email: 'p', role: 'member' },
		]) {
			expect(await result(call('POST', url, olga.headers, payload))).toBe(
				'400 V-IP'
			);
		}
		const one = `${url}/${made.id}`;
		expect(await result(call('DELETE', one, olga.headers))).toBe(204);
		expect(await result(call('DELETE', one, olga.headers))).toBe('404 NF');
		expect(await result(accept(made.code, olga.headers))).toBe('403 I-IV');
		const data = { inviteId: made.id };
		expect((await log(org)).slice(0, 2)).toEqual([
			{ actorId: olga.userId, action: 'invite.delete', data },
			{
				actorId: olga.userId,
				action: 'invite.create',
				data: { ...data, role: 'admin' },
			},
		]);
	});

	it('of the server and of each organisation are kept apart', async () => {
		// Those that signed the two up
		await prisma.instanceInvite.deleteMany();
		const other = await newOrg(root, 'Other');
		const ofServer = (
			await call('POST', 'invites', root.headers, {})
		).json<Invite>();
		const ofOrg = await invite(org, olga, 'a@example.com');
		const ofOther = await invite(other, root, 'a@example.com');
		const lists = [
			['invites', root, ofServer],
			[`orgs/${org.id}/invites`, olga, ofOrg],
			[`orgs/${other.id}/invites`, root, ofOther],
		] as const;
		for (const [url, { headers }, own] of lists) {
			expect((await call('GET', url, headers)).json()).toEqual([own]);
			for (const [, , { id }] of lists.filter(([, , i]) => i !== own)) {
				const path = `${url}/${id}`;
				expect(await result(call('DELETE', path, headers))).toBe(
					'404 NF'
				);
			}
		}
		// Neither does a code of the server lead into an organisation.
		for (const answer of [
			call('GET', `org-invites/${ofServer.code}`),
			accept(ofServer.code, root.headers),
		]) {
			expect(await result(answer)).toBe('403 I-IV');
		}
	});

	it('show organisation and role to whoever has the code', async () => {
		const { id, code } = await invite(org, olga, 'paul@example.com');
		const typed = code.toLowerCase().replaceAll('-', '');
		const res = await call('GET', `org-invites/${typed}`);
		expect(res.json()).toEqual({ orgName: 'Acme', role: 'member' });
		const wrong = 'org-invites/0000-0000-0000';
		expect(await result(call('GET', wrong))).toBe('403 I-IV');
		const expiresAt = new Date(Date.now() - 1000);
		await prisma.instanceInvite.update({
			where: { id },
			data: { expiresAt },
		});
		expect(await result(call('GET', `org-invites/${code}`))).toBe(
			'403 I-IV'
		);
	});

	it('are looked up 20 times per minute and address', async () => {
		const get = () =>
			inject({
				url: '/api/v1/org-invites/0000-0000-0000',
				remoteAddress: '10.9.0.1',
			});
		for (let i = 0; i < 20; i++) expect((await get()).statusCode).toBe(403);
		expect((await get()).json()).toEqual({ code: 'RL' });
	});

	it('sign up exactly the invited address, which then accepts', async () => {
		const { code } = await invite(org, olga, 'paul@example.com');
		expect((await register('eve@example.com', code)).json()).toEqual({
			code: 'I-IV',
		});
		const headers = bearerOf(await register('Paul@example.com', code));
		expect(await roles(org)).toEqual(['olga owner']);
		expect(await result(accept(code, root.headers))).toBe('403 I-IV');
		expect(await result(accept(code, {}))).toBe('401 A-UA');
		const res = await accept(code, headers);
		expect([res.statusCode, res.json()]).toEqual([
			200,
			{
				id: org.id,
				name: 'Acme',
				role: 'member',
				memberId: expect.any(String) as string,
			},
		]);
		expect(await roles(org)).toEqual(['olga owner', 'paul member']);
		expect(await result(accept(code, headers))).toBe('403 I-IV');
		const [invited] = (
			await call('GET', `orgs/${org.id}/invites`, olga.headers)
		).json<Invite[]>();
		expect(invited!.usedAt).not.toBeNull();
		expect((await log(org))[0]).toEqual({
			actorId: (
				await prisma.user.findUniqueOrThrow({
					where: { email: 'paul@example.com' },
				})
			).id,
			action: 'member.join',
			data: {
				memberId: res.json<Org>().memberId,
				inviteId: invited!.id,
				role: 'member',
			},
		});
	});

	/// Takes something from `who`, as an owner does or as they do themselves.
	const take = (id: string, headers: Headers, role?: string) =>
		result(
			call(
				role ? 'PATCH' : 'DELETE',
				`orgs/${org.id}/members/${id}`,
				headers,
				role ? { role } : undefined
			)
		);

	it.each([
		['is removed', 'admin', false, undefined],
		['leaves', 'admin', true, undefined],
		['becomes a member', 'admin', false, 'member'],
		['steps down', 'admin', true, 'member'],
		['is removed', 'owner', false, undefined],
		['becomes a member', 'owner', false, 'member'],
	])('all end when somebody who saw them %s (%s)', async (...how) => {
		const [, role, self, to] = how;
		const anna = await newPerson('anna');
		const paul = await newPerson('paul');
		const id = await add(org, anna, role);
		const own = await invite(org, anna, paul.email, 'admin');
		const other = await invite(org, olga, 'x@example.com');
		const expired = await invite(org, olga, 'y@example.com');
		await prisma.instanceInvite.update({
			where: { id: expired.id },
			data: { expiresAt: new Date(Date.now() - 1000) },
		});
		const foreign = await newOrg(root, 'Other');
		const kept = await invite(foreign, root, paul.email);
		const by = self ? anna : olga;
		expect(await take(id, by.headers, to)).toBe(204);
		expect(await result(accept(own.code, paul.headers))).toBe('403 I-IV');
		const events = (await log(org)).filter(
			({ action }) => action === 'invite.delete'
		);
		expect(events).toHaveLength(2);
		for (const { id: inviteId } of [own, other]) {
			expect(events).toContainEqual({
				actorId: by.userId,
				action: 'invite.delete',
				data: { inviteId },
			});
		}
		expect(await result(accept(kept.code, paul.headers))).toBe(200);
	});

	it('stay when a member goes or a manager stays one', async () => {
		const anna = await newPerson('anna');
		const paul = await newPerson('paul');
		const id = await add(org, anna, 'admin');
		const { code } = await invite(org, anna, paul.email);
		expect(await take(id, olga.headers, 'owner')).toBe(204);
		expect(await take(id, olga.headers, 'admin')).toBe(204);
		const mia = await newPerson('mia');
		const miaId = await add(org, mia, 'member');
		expect(await take(miaId, olga.headers)).toBe(204);
		expect(await result(accept(code, paul.headers))).toBe(200);
	});

	it.each(['removal', 'demotion'])(
		'let nobody in after the %s of a manager they waited for',
		async (what) => {
			const anna = await newPerson('anna');
			const paul = await newPerson('paul');
			const id = await add(org, anna, 'admin');
			const { code } = await invite(org, anna, paul.email, 'admin');
			const role = what === 'demotion' ? 'member' : undefined;
			const answers = await queued<number | string>(
				org,
				() => take(id, olga.headers, role),
				() => result(accept(code, paul.headers))
			);
			expect(answers).toEqual([204, '403 I-IV']);
			expect((await roles(org)).join()).not.toContain('paul');
		}
	);

	it('let in who came before the removal of a manager', async () => {
		const anna = await newPerson('anna');
		const paul = await newPerson('paul');
		const id = await add(org, anna, 'admin');
		const { code } = await invite(org, anna, paul.email);
		const answers = await queued<number | string>(
			org,
			() => result(accept(code, paul.headers)),
			() => take(id, olga.headers)
		);
		expect(answers).toEqual([200, 204]);
		expect(await roles(org)).toEqual(['olga owner', 'paul member']);
	});

	it('are at most 500 open ones, also of two at once', async () => {
		const at = (ms: number) => new Date(Date.now() + ms);
		const row = (i: number, over: object = {}) => ({
			code: `C${i}`,
			organizationId: org.id,
			email: 'x@example.com',
			role: 'member',
			expiresAt: at(DAY),
			...over,
		});
		await prisma.instanceInvite.createMany({
			data: [
				...Array.from({ length: 499 }, (_, i) => row(i)),
				// Neither open nor of this organisation
				row(500, { usedAt: at(0) }),
				row(501, { expiresAt: at(-1000) }),
				row(502, { organizationId: null }),
			],
		});
		const anna = await newPerson('anna');
		await add(org, anna, 'admin');
		const send = (by: Person) => () =>
			result(
				call('POST', `orgs/${org.id}/invites`, by.headers, {
					email: 'new@example.com',
					role: 'member',
				})
			);
		expect(
			await queued<number | string>(org, send(olga), send(anna))
		).toEqual([201, '409 O-MI']);
	});

	it('are not for members, and none is left to come back with', async () => {
		const paul = await newPerson('paul');
		const first = await invite(org, olga, paul.email);
		const second = await invite(org, olga, paul.email, 'admin');
		const { memberId } = (
			await accept(first.code, paul.headers)
		).json<Org>();
		const again = { email: paul.email, role: 'admin' };
		const url = `orgs/${org.id}/invites`;
		expect(await result(call('POST', url, olga.headers, again))).toBe(
			'409 O-MB'
		);
		await call(
			'DELETE',
			`orgs/${org.id}/members/${memberId}`,
			olga.headers
		);
		for (const { code } of [first, second]) {
			expect(await result(accept(code, paul.headers))).toBe('403 I-IV');
		}
		expect(await log(org)).toContainEqual({
			actorId: paul.userId,
			action: 'invite.delete',
			data: { inviteId: second.id },
		});
	});

	it('stay usable if the person is a member already', async () => {
		const paul = await newPerson('paul');
		const { code } = await invite(org, olga, paul.email, 'admin');
		const id = await add(org, paul, 'member');
		expect(await result(accept(code, paul.headers))).toBe('409 O-MB');
		expect(await roles(org)).toEqual(['olga owner', 'paul member']);
		await prisma.member.delete({ where: { id } });
		expect(await result(accept(code, paul.headers))).toBe(200);
	});

	it('let one in who accepts twice at the same moment', async () => {
		const paul = await newPerson('paul');
		const { code } = await invite(org, olga, paul.email);
		const answers = await Promise.all(
			[1, 2, 3].map(() => result(accept(code, paul.headers)))
		);
		expect(answers.sort()).toEqual([200, '403 I-IV', '403 I-IV']);
	});

	it('let nobody in once withdrawn, also at the same moment', async () => {
		const paul = await newPerson('paul');
		const url = `orgs/${org.id}/invites`;
		for (let i = 0; i < 5; i++) {
			const { id, code } = await invite(org, olga, paul.email);
			const [joined, withdrawn] = await Promise.all([
				result(accept(code, paul.headers)),
				result(call('DELETE', `${url}/${id}`, olga.headers)),
			]);
			expect([
				[200, '404 NF'],
				['403 I-IV', 204],
			]).toContainEqual([joined, withdrawn]);
			await prisma.member.deleteMany({ where: { userId: paul.userId } });
		}
	});

	it('leave nobody in an organisation that is deleted meanwhile', async () => {
		const paul = await newPerson('paul');
		for (let i = 0; i < 5; i++) {
			const other = await newOrg(root, 'Other');
			const { code } = await invite(other, root, paul.email);
			const [joined, deleted] = await Promise.all([
				result(accept(code, paul.headers)),
				result(call('DELETE', `orgs/${other.id}`, root.headers)),
			]);
			expect([200, '403 I-IV']).toContain(joined);
			expect(deleted).toBe(204);
		}
		expect(await prisma.member.count()).toBe(1);
	});

	it('let two people take the last place only once', async () => {
		const users = Array.from({ length: 498 }, (_, i) => ({
			id: `u${i}`,
			name: '',
			email: `u${i}@example.com`,
		}));
		await prisma.user.createMany({ data: users });
		await prisma.member.createMany({
			data: users.map(({ id: userId }) => ({
				organizationId: org.id,
				userId,
				role: 'member',
			})),
		});
		const people = [await newPerson('anna'), await newPerson('paul')];
		const codes: string[] = [];
		for (const { email } of people) {
			codes.push((await invite(org, olga, email)).code);
		}
		const joins = people.map(
			(p, i) => () => result(accept(codes[i]!, p.headers))
		);
		expect(await queued<number | string>(org, ...joins)).toEqual([
			200,
			'409 O-FL',
		]);
		expect(await prisma.member.count()).toBe(500);
		// The code of the other one is still good.
		await prisma.member.deleteMany({ where: { userId: 'u0' } });
		expect(await joins[1]!()).toBe(200);
	});
});

describe('log', () => {
	const read = (query = '') =>
		call('GET', `orgs/${org.id}/audit${query}`, olga.headers);
	const fill = (count: number, organizationId = org.id) =>
		prisma.auditEvent.createMany({
			data: Array.from({ length: count }, () => ({
				organizationId,
				action: 'member.join',
				data: {},
			})),
		});

	it('comes in pages of 100, the newest first', async () => {
		await fill(149);
		await fill(1, 'other');
		const first = (await read()).json<Event[]>();
		expect(first).toHaveLength(100);
		const next = (await read(`?before=${first[99]!.id}`)).json<Event[]>();
		expect(next).toHaveLength(50);
		const ids = [...first, ...next].map((event) => event.id);
		expect(ids).toEqual(ids.toSorted((a, b) => b - a));
		expect(next[49]).toEqual({
			id: expect.any(Number) as number,
			at: expect.any(String) as string,
			actorId: olga.userId,
			action: 'org.create',
			data: {},
		});
	});

	it('is searched by person and action', async () => {
		await fill(2);
		const found = async (query: string) =>
			(await read(query)).json<Event[]>().map((event) => event.action);
		expect(await found(`?actor=${olga.userId}`)).toEqual(['org.create']);
		expect(await found('?action=member.join')).toHaveLength(2);
		const both = `?actor=${olga.userId}&action=member.join`;
		expect(await found(both)).toEqual([]);
		for (const query of [
			'?before=x',
			'?before=0',
			'?action=x',
			'?actor=a&actor=b',
			'?other=1',
		]) {
			expect(await result(read(query))).toBe('400 V-IP');
		}
	});

	it('is written only together with the change', async () => {
		const failed = prisma.$transaction(async (tx) => {
			await record(tx, org.id, olga.userId, 'org.rename');
			throw new Error('no');
		});
		await expect(failed).rejects.toThrow('no');
		expect(await log(org)).toHaveLength(1);
	});

	it('is kept for 90 days', async () => {
		await fill(2);
		const [old, young] = await prisma.auditEvent.findMany({
			where: { action: 'member.join' },
		});
		for (const [event, days] of [
			[old, 91],
			[young, 89],
		] as const) {
			await prisma.auditEvent.update({
				where: { id: event!.id },
				data: { at: new Date(Date.now() - days * DAY) },
			});
		}
		await clearAudit();
		expect((await log(org)).map((e) => e.action)).toEqual([
			'member.join',
			'org.create',
		]);
	});
});
