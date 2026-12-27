import {
	createMembershipKey,
	createOrgKey,
	openMembershipKey,
	openOrgKey,
	wrapOrgKey,
	type KeyPair,
	type MembershipRecord,
} from '@wirelock/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import vectors from '../../../packages/core/test/vectors/vectors.json' with { type: 'json' };
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import { list } from '../src/services/AuditService.js';
import { transaction } from '../src/services/KeyService.js';
import { ageSessions, bearerOf, signIn } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { blocked, queued } from './helpers/locks.js';
import {
	base64,
	call,
	newMember,
	newOrg,
	prove,
	result,
	userKey,
	wrap,
} from './helpers/orgs.js';
import { newUser, type User } from './helpers/sync.js';

const original = { ...env, AUTH_MODE: undefined };
afterEach(() => Object.assign(env, original));

const MINUTE = 60_000;
const { record } = vectors.account;
type Headers = Record<string, string>;
interface Person extends User {
	email: string;
	/// Of the membership, and its public key once it has one
	id: string;
	key: string;
}
interface Request {
	id: string;
	kind: string;
	memberId: string;
	keyId: number;
	publicKey: string;
	orgKeyId: number;
}

const ageProofs = (ms: number) =>
	prisma.sessionKeyProof.updateMany({
		data: { verifiedAt: new Date(Date.now() - ms) },
	});

let orgId: string;

/// Somebody with keys and a proof, with `role` in the organisation.
async function newPerson(name: string, role?: string): Promise<Person> {
	const email = `${name}@example.com`;
	const user = await newUser(email, name);
	await prove(user.headers);
	const { userId } = user;
	const data = { organizationId: orgId, userId, role: role ?? '' };
	const id = role ? (await prisma.member.create({ data })).id : '';
	return { ...user, email, id, key: '' };
}

const send = (
	who: Person,
	method: Parameters<typeof call>[0],
	path: string,
	body?: object
) => result(call(method, `orgs/${orgId}/${path}`, who.headers, body));

/// Gives the person a membership key, which nobody can open.
async function addKey(who: Person, keyId = 1) {
	who.key = base64(32);
	const body = { keyId, publicKey: who.key, wrap: wrap() };
	expect(await send(who, 'PUT', 'membership-key', body)).toBe(204);
}

const orgKeyOf = (who: Person) => ({
	publicKey: base64(32),
	from: who.key,
	wrap: wrap(),
});
const addOrgKey = async (who: Person) =>
	expect(await send(who, 'PUT', 'keys', orgKeyOf(who))).toBe(204);

async function requestsFor(who: Person) {
	const path = `orgs/${orgId}/key-requests`;
	const res = await call('GET', path, who.headers);
	expect(res.statusCode).toBe(200);
	return res.json<Request[]>();
}

const fulfill = (who: Person, request: Request, over: object = {}) =>
	result(
		call('POST', `key-requests/${request.id}/fulfill`, who.headers, {
			from: who.key,
			wrap: wrap(),
			keyId: request.keyId,
			...over,
		})
	);

/// Gives everyone who waits the org key of `who`.
async function giveAll(who: Person) {
	for (const request of await requestsFor(who))
		expect(await fulfill(who, request)).toBe(204);
}

const setRole = (by: Person, who: Person, role: string) =>
	send(by, 'PATCH', `members/${who.id}`, { role });
const remove = (by: Person, who: Person) =>
	send(by, 'DELETE', `members/${who.id}`);

/// Who has the org key, who waits for it, and whether it is stale.
async function state() {
	const emails = new Map(
		(await prisma.member.findMany({ include: { user: true } })).map((m) => [
			m.id,
			m.user.email.split('@')[0]!,
		])
	);
	const names = (rows: { memberId: string }[]) =>
		rows.map((row) => emails.get(row.memberId) ?? 'nobody').sort();
	const orgKey = await prisma.orgKey.findFirst();
	return {
		holders: names(await prisma.orgKeyGrant.findMany()),
		waiting: names(await prisma.keyRequest.findMany()),
		stale: orgKey?.stale,
	};
}

const log = async (...actions: string[]) =>
	(await list(orgId, {}))
		.filter(({ action }) => actions.includes(action))
		.map(({ actorId, action, data }) => ({ actorId, action, data }))
		.reverse();

// Without a membership key at first
let olga: Person;
beforeEach(async () => {
	await resetDb();
	orgId = (await prisma.organization.create({ data: { name: 'Acme' } })).id;
	olga = await newPerson('olga', 'owner');
});

/// The organisation has an org key: `olga` holds it, `adam` too, `mia` is a member
/// with a membership key.
async function withOrgKey() {
	const adam = await newPerson('adam', 'admin');
	const mia = await newPerson('mia', 'member');
	for (const who of [olga, adam, mia]) await addKey(who);
	await addOrgKey(olga);
	await giveAll(olga);
	expect(await state()).toEqual({
		holders: ['adam', 'olga'],
		waiting: [],
		stale: false,
	});
	return { adam, mia };
}

it('hands the org key from one manager to the next', async () => {
	const adam = await newPerson('adam', 'admin');
	const create = async (who: Person) => {
		const made = await createMembershipKey(who.userId, orgId, userKey);
		who.key = made.record.publicKey;
		expect(await send(who, 'PUT', 'membership-key', made.record)).toBe(204);
		return made.key;
	};
	const stored = async (who: Person): Promise<KeyPair> => {
		const where = { memberId: who.id };
		const { keyId, publicKey, wrap } =
			await prisma.membershipKey.findUniqueOrThrow({ where });
		const record: MembershipRecord = { keyId, publicKey, wrap };
		return openMembershipKey(who.userId, orgId, record, userKey);
	};
	const mine = await create(olga);
	await create(adam);

	const orgKey = await createOrgKey();
	const seal = (to: Request | Person, recipient: string) =>
		wrapOrgKey(
			orgId,
			1,
			'memberId' in to ? to.memberId : to.id,
			orgKey,
			mine,
			recipient
		);
	const first = {
		publicKey: orgKey.publicKey,
		from: mine.publicKey,
		wrap: await seal(olga, mine.publicKey),
	};
	expect(await send(olga, 'PUT', 'keys', first)).toBe(204);

	const [request, ...others] = await requestsFor(olga);
	expect(others).toEqual([]);
	expect(request).toEqual({
		id: expect.any(String) as string,
		kind: 'org_key',
		memberId: adam.id,
		keyId: 1,
		publicKey: adam.key,
		orgKeyId: 1,
	});
	const sealed = await seal(request!, request!.publicKey);
	expect(await fulfill(olga, request!, { wrap: sealed })).toBe(204);

	const open = async (who: Person) => {
		const { from, wrap, keyId } = await prisma.orgKeyGrant.findFirstOrThrow(
			{ where: { memberId: who.id } }
		);
		const { publicKey } = await prisma.orgKey.findFirstOrThrow();
		const own = await stored(who);
		return openOrgKey(orgId, keyId, who.id, wrap, own, from, publicKey);
	};
	expect((await open(adam)).publicKey).toBe(orgKey.publicKey);

	// From now on without the sender
	const adamKey = await stored(adam);
	const own = await wrapOrgKey(
		orgId,
		1,
		adam.id,
		await open(adam),
		adamKey,
		adam.key
	);
	const body = { keyId: 1, from: adam.key, wrap: own };
	expect(await send(adam, 'PUT', 'keys/mine', body)).toBe(204);
	expect(await prisma.orgKeyGrant.count({ where: body })).toBe(1);
	expect((await open(adam)).publicKey).toBe(orgKey.publicKey);
});

describe('access', () => {
	/// Every route, by the weakest role that may use it.
	const routes = () =>
		[
			['member', 'PUT', 'membership-key'],
			['member', 'PUT', 'membership-key/pins'],
			['member', 'GET', 'key-requests'],
			['admin', 'PUT', 'keys'],
			['admin', 'PUT', 'keys/mine'],
			['admin', 'PATCH', 'policy'],
		] as const;
	const bodies: Record<string, object> = {
		'membership-key': { keyId: 1, publicKey: base64(32), wrap: wrap() },
		'membership-key/pins': { revision: 0, pins: wrap() },
		keys: { publicKey: base64(32), from: base64(32), wrap: wrap() },
		'keys/mine': { keyId: 1, from: base64(32), wrap: wrap() },
		policy: { adminsSeeAll: false },
	};
	const all = async (who: Person) => {
		const answers: [string, number | string][] = [];
		for (const [least, method, path] of routes())
			answers.push([least, await send(who, method, path, bodies[path])]);
		return answers;
	};
	const only = async (who: Person, answer: string) => {
		for (const [, given] of await all(who)) expect(given).toBe(answer);
	};

	it('needs a session', async () => {
		await only({ ...olga, headers: {} }, '401 A-UA');
		const path = 'key-requests/x/fulfill';
		expect(await result(call('POST', path, {}, {}))).toBe('401 A-UA');
	});

	it('depends on the role', async () => {
		const mia = await newPerson('mia', 'member');
		for (const [least, answer] of await all(mia)) {
			if (least === 'member') expect(answer).toBeTypeOf('number');
			else expect(answer).toBe('403 A-NATR');
		}
	});

	it('is hidden from others and while the membership rests', async () => {
		const { adam } = await withOrgKey();
		const paul = await newPerson('paul', 'admin');
		await addKey(paul);
		const [request] = await requestsFor(olga);
		const eve = await newPerson('eve');
		await only(eve, '404 NF');
		expect(await fulfill(eve, request!, { from: olga.key })).toBe('404 NF');

		const data = { restingAt: new Date() };
		await prisma.member.update({ where: { id: adam.id }, data });
		await only(adam, '404 NF');
		expect(await fulfill(adam, request!)).toBe('404 NF');
		expect((await state()).holders).toEqual(['adam', 'olga']);
	});

	it('needs keys and a proof of the same session, for 10 minutes', async () => {
		await addKey(olga);
		const other = bearerOf(await signIn(olga.email));
		await only({ ...olga, headers: other }, '403 K-PR');
		const path = 'key-requests/x/fulfill';
		const body = { from: olga.key, wrap: wrap(), keyId: 1 };
		const send = (headers: Headers) =>
			result(call('POST', path, headers, body));
		expect(await send(other)).toBe('403 K-PR');

		await ageProofs(10 * MINUTE);
		await only(olga, '403 K-PR');
		await ageProofs(9.9 * MINUTE);
		// Any number of times
		expect(await send(olga.headers)).toBe('404 NF');
		expect(await requestsFor(olga)).toEqual([]);
		expect(await requestsFor(olga)).toEqual([]);

		await prisma.userKeys.deleteMany();
		await only(olga, '404 K-NF');
	});

	it('leaves the proof of PUT keys/me at one use within 2 minutes', async () => {
		const { password } = record;
		const change = async () => {
			const { revision } = await prisma.userKeys.findFirstOrThrow();
			return result(
				call('PUT', 'keys/me', olga.headers, {
					revision,
					change: { password },
				})
			);
		};
		await requestsFor(olga);
		await ageProofs(3 * MINUTE);
		expect(await change()).toBe('403 K-PR');
		expect(await requestsFor(olga)).toEqual([]);
		await prove(olga.headers);
		expect(await change()).toBe(200);
		expect(await send(olga, 'GET', 'key-requests')).toBe('403 K-PR');
	});

	it('is the same in the mode wirecloud', async () => {
		Object.assign(env, { AUTH_MODE: 'wirecloud' });
		const { adam } = await withOrgKey();
		const mine = { keyId: 1, from: adam.key, wrap: wrap() };
		expect(await send(adam, 'PUT', 'keys/mine', mine)).toBe(204);
		const pins = { revision: 0, pins: wrap() };
		expect(await send(adam, 'PUT', 'membership-key/pins', pins)).toBe(200);
		const policy = { adminsSeeAll: false };
		expect(await send(adam, 'PATCH', 'policy', policy)).toBe(204);
	});
});

describe('membership key', () => {
	it('is stored once and shown to the other members', async () => {
		const put = (over: object = {}) =>
			send(olga, 'PUT', 'membership-key', {
				keyId: 1,
				publicKey: base64(32),
				wrap: wrap(),
				...over,
			});
		for (const bad of [
			{ keyId: 0 },
			{ keyId: '1' },
			{ publicKey: base64(31) },
			{ publicKey: `${base64(32)}=` },
			{ wrap: wrap(63) },
			{ wrap: wrap(65) },
			{ wrap: vectors.vault.record.name },
			{ more: 1 },
		])
			expect(await put(bad), JSON.stringify(bad)).toBe('400 V-IP');
		expect(await put({ keyId: 2 })).toBe('409 M-VER');
		const publicKey = base64(32);
		expect(await put({ publicKey })).toBe(204);
		expect(await put()).toBe('409 M-KE');

		const mia = await newPerson('mia', 'member');
		const path = `orgs/${orgId}/members`;
		const res = await call('GET', path, mia.headers);
		expect(res.json<{ key: object }[]>().map((m) => m.key)).toEqual([
			null,
			{ keyId: 1, publicKey },
		]);
		expect(await log('member.key')).toEqual([
			{
				actorId: olga.userId,
				action: 'member.key',
				data: { memberId: olga.id, keyId: 1 },
			},
		]);
	});

	it('is one, also if two devices make it at once', async () => {
		const make = () =>
			send(olga, 'PUT', 'membership-key', {
				keyId: 1,
				publicKey: base64(32),
				wrap: wrap(),
			});
		const both = await Promise.all([make(), make()]);
		expect(both.sort()).toEqual([204, '409 M-KE']);
	});

	it('has pins with a revision of their own', async () => {
		const put = async (revision: number, pins = wrap()) =>
			call('PUT', `orgs/${orgId}/membership-key/pins`, olga.headers, {
				revision,
				pins,
			});
		expect(await result(put(0))).toBe('409 M-NF');
		await addKey(olga);
		expect(await result(put(1))).toBe('409 S-CF');
		// The whole envelope has at most 256 KiB
		const room = 256 * 1024 - wrap(0).length;
		const full = Math.floor((room * 3) / 4);
		expect(await result(put(0, wrap(full + 1)))).toBe('400 V-IP');
		expect(await result(put(0, 'pins'))).toBe('400 V-IP');
		const pins = wrap(full);
		const res = await put(0, pins);
		const { revision } = res.json<{ revision: number }>();
		expect([res.statusCode, revision]).toEqual([
			200,
			expect.any(Number) as number,
		]);
		expect(revision).toBeGreaterThan(0);
		expect(await prisma.membershipKey.findFirst()).toMatchObject({
			pins,
			pinsRevision: revision,
		});
		const both = [result(put(revision)), result(put(revision))];
		expect((await Promise.all(both)).sort()).toEqual([200, '409 S-CF']);
	});
});

describe('org key', () => {
	it('is made by a manager with a membership key', async () => {
		const put = (over: object = {}) =>
			send(olga, 'PUT', 'keys', { ...orgKeyOf(olga), ...over });
		expect(await put({ from: base64(32) })).toBe('409 M-NF');
		await addKey(olga);
		expect(await put({ from: base64(32) })).toBe('400 V-IP');
		expect(await put({ wrap: wrap(65) })).toBe('400 V-IP');
		expect(await put({ publicKey: 'x' })).toBe('400 V-IP');
		expect(await prisma.orgKey.count()).toBe(0);
		const publicKey = base64(32);
		expect(await put({ publicKey })).toBe(204);
		expect(await prisma.orgKey.findMany()).toEqual([
			{
				organizationId: orgId,
				keyId: 1,
				publicKey,
				stale: false,
				adminsSeeAll: true,
				recovery: false,
			},
		]);
		expect(await put()).toBe('409 O-KE');
		expect(await log('orgkey.create')).toEqual([
			{
				actorId: olga.userId,
				action: 'orgkey.create',
				data: { keyId: 1 },
			},
		]);
	});

	it('is one, also if two managers make it at once', async () => {
		const adam = await newPerson('adam', 'admin');
		for (const who of [olga, adam]) await addKey(who);
		const make = (who: Person) => () =>
			send(who, 'PUT', 'keys', orgKeyOf(who));
		expect(await queued({ id: orgId }, make(adam), make(olga))).toEqual([
			204,
			'409 O-KE',
		]);
		expect(await state()).toEqual({
			holders: ['adam'],
			waiting: ['olga'],
			stale: false,
		});
	});

	it('is replaced by an own wrap, for the current key only', async () => {
		const { adam, mia } = await withOrgKey();
		const put = (who: Person, over: object = {}) =>
			send(who, 'PUT', 'keys/mine', {
				keyId: 1,
				from: who.key,
				wrap: wrap(),
				...over,
			});
		expect(await put(mia)).toBe('403 A-NATR');
		expect(await put(adam, { from: olga.key })).toBe('400 V-IP');
		expect(await put(adam, { keyId: 2 })).toBe('409 O-VER');
		const own = { from: adam.key, wrap: wrap() };
		expect(await put(adam, own)).toBe(204);
		const grants = await prisma.orgKeyGrant.findMany({ where: own });
		expect(grants.map((g) => g.memberId)).toEqual([adam.id]);

		// Who waits has none to replace
		const paul = await newPerson('paul', 'admin');
		expect(await put(paul, { from: base64(32) })).toBe('409 M-NF');
		await addKey(paul);
		expect(await put(paul)).toBe('404 NF');
	});
});

describe('somebody in another organisation who changes their own key', () => {
	/// Runs `work` beside it. If that waits for them, only until they are done.
	async function meanwhile<T>(work: () => Promise<T>) {
		const { id } = await newMember('eve', await newOrg('Other'));
		// The last one: only who has read a row before fails at a changed one
		const memberId = 'z'.repeat(22);
		await prisma.member.update({ where: { id }, data: { id: memberId } });
		let answer!: Promise<T>;
		let waited!: boolean;
		await prisma.$transaction(
			async (tx) => {
				await tx.membershipKey.update({
					where: { memberId },
					data: { pinsRevision: 1 },
				});
				answer = work();
				waited = await Promise.race([
					answer.then(() => false),
					blocked(1).then(() => true),
				]);
			},
			{ isolationLevel: 'ReadCommitted' }
		);
		return { answer: await answer, waited };
	}
	const done = { answer: 204, waited: false };

	it('does not keep a manager from making the org key', async () => {
		await addKey(olga);
		const make = () => send(olga, 'PUT', 'keys', orgKeyOf(olga));
		expect(await meanwhile(make)).toEqual(done);
	});

	it('does not keep a manager from losing it', async () => {
		const { adam } = await withOrgKey();
		await prisma.membershipKey.updateMany({ data: { escrowed: true } });
		const demote = () =>
			send(olga, 'PATCH', `members/${adam.id}`, { role: 'member' });
		expect(await meanwhile(demote)).toEqual(done);
		expect((await state()).holders).toEqual(['olga']);
	});

	it('lets a transaction that reads the keys of all begin again', async () => {
		await addKey(olga);
		let runs = 0;
		await meanwhile(() =>
			transaction((tx) => {
				runs++;
				return tx.membershipKey.updateMany({
					where: { member: { organizationId: orgId } },
					data: { stale: true },
				});
			})
		);
		expect(runs).toBe(2);
	});
});

describe('key requests', () => {
	it('come with the org key, the membership key or the role', async () => {
		const adam = await newPerson('adam', 'admin');
		const paul = await newPerson('paul', 'admin');
		const mia = await newPerson('mia', 'member');
		const max = await newPerson('max', 'member');
		for (const who of [olga, adam, mia]) await addKey(who);
		expect((await state()).waiting).toEqual([]);
		await addOrgKey(olga);
		expect((await state()).waiting).toEqual(['adam']);
		await addKey(paul);
		expect((await state()).waiting).toEqual(['adam', 'paul']);
		expect(await setRole(olga, mia, 'admin')).toBe(204);
		// Only with a key
		expect(await setRole(olga, max, 'admin')).toBe(204);
		expect((await state()).waiting).toEqual(['adam', 'mia', 'paul']);
		await addKey(max);
		expect((await state()).waiting).toEqual(['adam', 'max', 'mia', 'paul']);
		// Still a manager
		expect(await setRole(olga, mia, 'owner')).toBe(204);
		await giveAll(olga);
		expect(await setRole(olga, mia, 'admin')).toBe(204);
		expect(await state()).toEqual({
			holders: ['adam', 'max', 'mia', 'olga', 'paul'],
			waiting: [],
			stale: false,
		});
	});

	it('are listed for those who hold the org key, 50 at once', async () => {
		const { adam, mia } = await withOrgKey();
		const paul = await newPerson('paul', 'admin');
		await addKey(paul);
		expect(await requestsFor(adam)).toHaveLength(1);
		expect(await requestsFor(paul)).toEqual([]);
		expect(await requestsFor(mia)).toEqual([]);
		for (let i = 0; i < 50; i++) {
			const { id } = await prisma.member.create({
				data: {
					organization: { connect: { id: orgId } },
					role: 'admin',
					user: {
						create: {
							id: `u${i}`,
							name: '',
							email: `u${i}@example.com`,
						},
					},
					membershipKey: {
						create: { keyId: 1, publicKey: base64(32), wrap: '' },
					},
				},
			});
			await prisma.keyRequest.create({
				data: {
					kind: 'org_key',
					organizationId: orgId,
					memberId: id,
					keyId: 1,
				},
			});
		}
		expect(await requestsFor(adam)).toHaveLength(50);
	});

	it('are fulfilled once, by who holds the key, for the current keys', async () => {
		const { adam, mia } = await withOrgKey();
		const paul = await newPerson('paul', 'admin');
		await addKey(paul);
		const [request] = await requestsFor(adam);
		expect(await fulfill(paul, request!)).toBe('403 A-NATR');
		expect(await fulfill(mia, request!)).toBe('403 A-NATR');
		expect(await fulfill(adam, request!, { from: olga.key })).toBe(
			'400 V-IP'
		);
		expect(await fulfill(adam, request!, { wrap: wrap(65) })).toBe(
			'400 V-IP'
		);
		expect(await fulfill(adam, request!, { keyId: 2 })).toBe('409 M-VER');
		expect((await state()).waiting).toEqual(['paul']);

		const sent = wrap();
		expect(await fulfill(adam, request!, { wrap: sent })).toBe(204);
		expect(
			await prisma.orgKeyGrant.findMany({ where: { memberId: paul.id } })
		).toEqual([
			{
				organizationId: orgId,
				keyId: 1,
				memberId: paul.id,
				from: adam.key,
				wrap: sent,
			},
		]);
		expect(await fulfill(adam, request!)).toBe('404 NF');
		expect(await fulfill(olga, request!)).toBe('404 NF');
		expect((await log('orgkey.give')).at(-1)).toEqual({
			actorId: adam.userId,
			action: 'orgkey.give',
			data: { memberId: paul.id, keyId: 1 },
		});
	});

	it('are neither shown nor fulfilled for an older org key', async () => {
		const { adam } = await withOrgKey();
		await addKey(await newPerson('paul', 'admin'));
		const [request] = await requestsFor(adam);
		await prisma.orgKey.updateMany({ data: { keyId: 2 } });
		await prisma.orgKeyGrant.updateMany({ data: { keyId: 2 } });
		expect(await requestsFor(adam)).toEqual([]);
		expect(await fulfill(adam, request!)).toBe('409 O-VER');
	});

	it('give nothing to somebody who is no manager any more', async () => {
		await withOrgKey();
		const paul = await newPerson('paul', 'admin');
		await addKey(paul);
		const [request] = await requestsFor(olga);
		// As an event of WireCloud does
		await prisma.member.update({
			where: { id: paul.id },
			data: { role: 'member' },
		});
		expect(await requestsFor(olga)).toEqual([]);
		expect(await fulfill(olga, request!)).toBe('404 NF');
	});

	it('are fulfilled once by two at the same moment', async () => {
		const { adam } = await withOrgKey();
		await addKey(await newPerson('paul', 'admin'));
		const [request] = await requestsFor(adam);
		expect(
			await queued(
				{ id: orgId },
				() => fulfill(adam, request!),
				() => fulfill(olga, request!)
			)
		).toEqual([204, '404 NF']);
	});

	it('are void once the person is removed or demoted, also meanwhile', async () => {
		const { adam } = await withOrgKey();
		for (const [name, end] of [
			['paul', (who: Person) => remove(olga, who)],
			['pia', (who: Person) => setRole(olga, who, 'member')],
		] as const) {
			const who = await newPerson(name, 'admin');
			await addKey(who);
			const [request] = await requestsFor(adam);
			expect(
				await queued(
					{ id: orgId },
					() => end(who),
					() => fulfill(adam, request!)
				)
			).toEqual([204, '404 NF']);
		}
		expect(await state()).toEqual({
			holders: ['adam', 'olga'],
			waiting: [],
			stale: false,
		});
	});
});

describe('who goes', () => {
	const lost = async (memberId: string, actorId: string) =>
		expect(await log('orgkey.lose')).toEqual([
			{ actorId, action: 'orgkey.lose', data: { memberId, keyId: 1 } },
		]);

	it('loses the org key as a plain member, not the membership key', async () => {
		const { adam } = await withOrgKey();
		expect(await setRole(olga, adam, 'member')).toBe(204);
		expect(await state()).toEqual({
			holders: ['olga'],
			waiting: [],
			stale: true,
		});
		expect(
			await prisma.membershipKey.count({ where: { memberId: adam.id } })
		).toBe(1);
		await lost(adam.id, olga.userId);
		// Asks again as a manager
		expect(await setRole(olga, adam, 'admin')).toBe(204);
		expect((await state()).waiting).toEqual(['adam']);
	});

	it.each(['removed', 'leaving'])('loses all keys: %s', async (how) => {
		const { adam } = await withOrgKey();
		const by = how === 'leaving' ? adam : olga;
		expect(await remove(by, adam)).toBe(204);
		expect(await state()).toEqual({
			holders: ['olga'],
			waiting: [],
			stale: true,
		});
		expect(
			await prisma.membershipKey.count({ where: { memberId: adam.id } })
		).toBe(0);
		await lost(adam.id, by.userId);
	});

	it('leaves the org key as it is without having held it', async () => {
		const { mia } = await withOrgKey();
		const paul = await newPerson('paul', 'admin');
		await addKey(paul);
		expect(await setRole(olga, paul, 'member')).toBe(204);
		expect(await remove(olga, paul)).toBe(204);
		expect(await remove(olga, mia)).toBe(204);
		expect(await state()).toEqual({
			holders: ['adam', 'olga'],
			waiting: [],
			stale: false,
		});
		expect(await log('orgkey.lose')).toEqual([]);
	});

	it('is not the only one with the org key while others stay', async () => {
		const adam = await newPerson('adam', 'admin');
		await addKey(adam);
		await addOrgKey(adam);
		expect(await setRole(olga, adam, 'member')).toBe('409 O-LK');
		expect(await remove(olga, adam)).toBe('409 O-LK');
		expect(await remove(adam, adam)).toBe('409 O-LK');
		expect((await state()).holders).toEqual(['adam']);
		expect(await setRole(olga, adam, 'owner')).toBe(204);
		// A resting holder counts
		await addKey(olga);
		await giveAll(adam);
		await prisma.member.update({
			where: { id: olga.id },
			data: { restingAt: new Date() },
		});
		const paul = await newPerson('paul', 'owner');
		expect(await setRole(paul, adam, 'member')).toBe(204);
		expect((await state()).holders).toEqual(['olga']);
	});

	it('is told of the last owner first when alone', async () => {
		await addKey(olga);
		await addOrgKey(olga);
		expect(await remove(olga, olga)).toBe('409 O-LO');
	});

	it('leaves one holder if the last two go at once', async () => {
		const adam = await newPerson('adam', 'admin');
		const paul = await newPerson('paul', 'admin');
		for (const who of [adam, paul]) await addKey(who);
		await addOrgKey(adam);
		await giveAll(adam);
		expect(
			await queued(
				{ id: orgId },
				() => remove(adam, adam),
				() => remove(paul, paul)
			)
		).toEqual([204, '409 O-LK']);
		expect(await state()).toEqual({
			holders: ['paul'],
			waiting: [],
			stale: true,
		});
	});

	it('takes everything along with the organisation', async () => {
		await withOrgKey();
		await addKey(await newPerson('paul', 'admin'));
		const path = `orgs/${orgId}`;
		expect(await result(call('DELETE', path, olga.headers))).toBe(204);
		expect([
			await prisma.membershipKey.count(),
			await prisma.orgKey.count(),
			await prisma.orgKeyGrant.count(),
			await prisma.keyRequest.count(),
		]).toEqual([0, 0, 0, 0]);
	});
});

describe('policy', () => {
	const set = (who: Person, adminsSeeAll: unknown) =>
		send(who, 'PATCH', 'policy', { adminsSeeAll });

	it('is stored and logged, only when it changes', async () => {
		expect(await set(olga, false)).toBe('409 O-NK');
		const { adam } = await withOrgKey();
		expect(await set(adam, 'no')).toBe('400 V-IP');
		expect(await set(adam, true)).toBe(204);
		expect(await set(adam, false)).toBe(204);
		expect(await prisma.orgKey.findFirst()).toMatchObject({
			adminsSeeAll: false,
		});
		expect(await log('policy.change')).toEqual([
			{
				actorId: adam.userId,
				action: 'policy.change',
				data: { adminsSeeAll: false },
			},
		]);
	});

	it('needs a session younger than 10 minutes', async () => {
		await withOrgKey();
		await ageSessions(10);
		expect(await set(olga, false)).toBe('403 A-RA');
		expect(await requestsFor(olga)).toEqual([]);
	});
});

describe('DELETE keys/me', () => {
	const reset = (who: Person) =>
		result(call('DELETE', 'keys/me', who.headers));

	/// Keys and a proof again, after a reset.
	async function comeBack(who: Person) {
		const accountId = base64(16);
		const { id, record: sealed } = vectors.vault;
		const vault = { id, key: sealed.key, name: sealed.name };
		const body = { accountId, record, vaults: [vault] };
		expect(await result(call('POST', 'keys/me', who.headers, body))).toBe(
			201
		);
		// The proof of the old key is gone
		expect(await send(who, 'GET', 'key-requests')).toBe('403 K-PR');
		await prove(who.headers);
	}

	it('takes the keys in all organisations, not the memberships', async () => {
		const { adam } = await withOrgKey();
		const first = orgId;
		orgId = (await prisma.organization.create({ data: { name: 'B' } })).id;
		await prisma.member.create({
			data: { organizationId: orgId, userId: adam.userId, role: 'admin' },
		});
		const paul = await newPerson('paul', 'owner');
		await addKey(paul);
		await addOrgKey(paul);
		await addKey(adam);
		expect((await state()).waiting).toEqual(['adam']);

		expect(await reset(adam)).toBe(204);
		expect((await state()).holders).toEqual(['olga', 'paul']);
		expect((await state()).waiting).toEqual([]);
		const keys = await prisma.orgKey.findMany();
		expect(
			new Map(keys.map((key) => [key.organizationId, key.stale]))
		).toEqual(
			new Map([
				[first, true],
				[orgId, false],
			])
		);
		const where = { userId: adam.userId };
		expect(await prisma.member.count({ where })).toBe(2);
		expect(
			await prisma.membershipKey.count({ where: { member: where } })
		).toBe(0);
		expect(await prisma.membershipKey.count()).toBe(3);
		orgId = first;
		expect(await send(adam, 'GET', 'key-requests')).toBe('404 K-NF');
		expect(await log('orgkey.lose')).toEqual([
			{
				actorId: adam.userId,
				action: 'orgkey.lose',
				data: { memberId: adam.id, keyId: 1 },
			},
		]);
	});

	it('is followed by a key with a higher id, which no old wrap fits', async () => {
		const { adam } = await withOrgKey();
		for (const keyId of [2, 3]) {
			expect(await reset(adam)).toBe(204);
			await comeBack(adam);
			const body = { publicKey: base64(32), wrap: wrap() };
			for (const old of [1, keyId - 1, keyId + 1]) {
				const key = { ...body, keyId: old };
				expect(await send(adam, 'PUT', 'membership-key', key)).toBe(
					'409 M-VER'
				);
			}
			await addKey(adam, keyId);
			const [request] = await requestsFor(olga);
			expect(request).toMatchObject({
				memberId: adam.id,
				keyId,
				publicKey: adam.key,
			});
			// Made for the key before
			expect(await fulfill(olga, request!, { keyId: 1 })).toBe(
				'409 M-VER'
			);
		}
		const grants = { where: { memberId: adam.id } };
		expect(await prisma.orgKeyGrant.count(grants)).toBe(0);
	});

	it('and a removal at the same moment both work', async () => {
		const { adam } = await withOrgKey();
		expect(
			await queued(
				{ id: orgId },
				() => reset(adam),
				() => remove(olga, adam)
			)
		).toEqual([204, 204]);
		expect(await state()).toEqual({
			holders: ['olga'],
			waiting: [],
			stale: true,
		});
		expect(await log('orgkey.lose')).toHaveLength(1);
	});

	it('marks an org key that nobody holds any more, too', async () => {
		await newPerson('mia', 'member');
		await addKey(olga);
		await addOrgKey(olga);
		expect(await reset(olga)).toBe(204);
		expect(await state()).toEqual({
			holders: [],
			waiting: [],
			stale: true,
		});
	});

	it('leaves nothing if the org key comes at the same moment', async () => {
		await withOrgKey();
		const paul = await newPerson('paul', 'admin');
		await addKey(paul);
		const [request] = await requestsFor(olga);
		expect(
			await queued(
				{ id: orgId },
				() => fulfill(olga, request!),
				() => reset(paul)
			)
		).toEqual([204, 204]);
		expect(await state()).toEqual({
			holders: ['adam', 'olga'],
			waiting: [],
			stale: true,
		});
	});
});
