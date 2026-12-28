import { randomBytes } from 'node:crypto';
import {
	createAccount,
	createMembershipKey,
	createOrgKey,
	createSharedVault,
	createVault,
	openAccount,
	openItem,
	openMembershipKey,
	openOrgKey,
	openRecovery,
	openReleased,
	openVault,
	openVaultKey,
	randomId,
	releaseMembershipKey,
	sealItem,
	vouch,
	wrapMembershipKey,
	wrapOrgKey,
	wrapRecovery,
	wrapVaultKey,
	type AccountRecord,
	type KeyPair,
	type UserKey,
} from '@wirelock/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import vectors from '../../../packages/core/test/vectors/vectors.json' with { type: 'json' };
import prisma from '../src/database.js';
import { env } from '../src/lib/env.js';
import { purgeTrash } from '../src/services/ChangeService.js';
import { clearRecoveries } from '../src/services/RecoveryService.js';
import type { SyncAnswer } from '../src/services/SyncService.js';
import { ageSessions, bearerOf, signIn, signUp } from './helpers/auth.js';
import { dump, resetDb } from './helpers/db.js';
import { beside, blocked, queued, whileLocked } from './helpers/locks.js';
import {
	addOrgKey,
	base64,
	call,
	changeProofs,
	give,
	join,
	logOf,
	newMember,
	newOrg,
	newTeam,
	newVault,
	proof,
	prove,
	removeFromTeam,
	removeMember,
	result,
	setRole,
	shareTeam,
	userKey,
	vaultOf,
	withdraw,
	withdrawTeam,
	wrap,
	type Member,
} from './helpers/orgs.js';
import {
	id,
	item,
	KEY,
	NAME,
	post,
	remove,
	removeVault,
	send,
	vault,
	type User,
} from './helpers/sync.js';

const { record } = vectors.account;
const DAY = 24 * 60 * 60_000;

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
	await addOrgKey(olga, adam);
	expect(await setPolicy(olga, { recovery: true })).toBe(204);
});
afterEach(() => void Object.assign(env, { AUTH_MODE: undefined }));

const setPolicy = (by: Member, body: object) =>
	result(call('PATCH', `orgs/${by.org}/policy`, by.headers, body));
/// Only a stale org key is renewed.
const markOrgKey = () => prisma.orgKey.updateMany({ data: { stale: true } });
const rest = (who: Member, restingAt: Date | null = new Date()) =>
	prisma.member.update({ where: { id: who.id }, data: { restingAt } });
/// As after a recovery in another organisation.
const lockOut = (who: Member, userKeyId = 9) =>
	prisma.membershipKey.update({
		where: { memberId: who.id },
		data: { userKeyId },
	});
const adopt = async (who: Member) =>
	result(
		call('PUT', `orgs/${who.org}/membership-key/mine`, who.headers, {
			keyId: 1,
			publicKey: who.key,
			wrap: wrap(),
		})
	);
const giveUp = (who: Member) =>
	result(call('DELETE', `orgs/${who.org}/membership-key`, who.headers));
const membershipKeyOf = (who: Member) =>
	prisma.membershipKey.findUniqueOrThrow({ where: { memberId: who.id } });
const orgKeyOf = (organizationId = org) =>
	prisma.orgKey.findUniqueOrThrow({ where: { organizationId } });

/// Stores the recovery wrap of `who`.
async function putWrap(who: Member, over: object = {}) {
	const { keyId } = await membershipKeyOf(who);
	const { keyId: orgKeyId } = await orgKeyOf(who.org);
	const body = { keyId, orgKeyId, wrap: wrap(), ...over };
	const path = `orgs/${who.org}/membership-key/recovery`;
	return result(call('PUT', path, who.headers, body));
}

/// The form of an account record, with a key that can be proven.
async function newRecord(keyId = 2) {
	const key = await createOrgKey();
	return { key, record: { ...record, keyId, publicKey: key.publicKey } };
}
const putNext = (who: User, sent: object, over: object = {}) =>
	result(
		call('PUT', 'keys/me/next', who.headers, {
			accountId: who.accountId,
			record: sent,
			...over,
		})
	);
const dropNext = (who: User) =>
	result(call('DELETE', 'keys/me/next', who.headers));

const postRequest = (who: Member, organizationId = who.org) =>
	call('POST', `orgs/${organizationId}/recovery-requests`, who.headers);
async function ask(who: Member) {
	const res = await postRequest(who);
	expect([res.statusCode, res.body]).toEqual([201, expect.any(String)]);
	return res.json<{ id: string }>().id;
}
interface Asked {
	id: string;
	memberId: string;
	userKeyId: number;
	publicKey: string;
	membershipKeyId: number;
	membershipPublicKey: string;
	orgKeyId: number;
	wrap: string;
	since: number;
}
const getRequests = (by: Member, organizationId = by.org) =>
	call('GET', `orgs/${organizationId}/recovery-requests`, by.headers);
async function requestsFor(by: Member) {
	const res = await getRequests(by);
	expect(res.statusCode).toBe(200);
	return res.json<Asked[]>();
}
const bodyOf = (request: Asked, over: object = {}) => {
	const { userKeyId, publicKey, membershipKeyId, orgKeyId } = request;
	const basis = { userKeyId, publicKey, membershipKeyId, orgKeyId };
	return { ...basis, wrap: wrap(), ...over };
};
const approve = (by: Member, request: Asked, over: object = {}) =>
	result(
		call(
			'POST',
			`recovery-requests/${request.id}/approve`,
			by.headers,
			bodyOf(request, over)
		)
	);
const dropRequest = (by: User, requestId: string) =>
	result(call('DELETE', `recovery-requests/${requestId}`, by.headers));

/// `who` has a recovery wrap, lost everything, has a new record and asks for help.
async function askForHelp(who: Member, keyId = 2) {
	expect(await putWrap(who)).toBe(204);
	const next = await newRecord(keyId);
	expect(await putNext(who, next.record)).toBe(204);
	await ask(who);
	const [request] = (await requestsFor(olga)).filter(
		(r) => r.memberId === who.id
	);
	return { ...next, request: request! };
}
/// The same, and `olga` approves.
async function recovered(who: Member, keyId = 2) {
	const { key, record, request } = await askForHelp(who, keyId);
	expect(await approve(olga, request)).toBe(204);
	return { key, record };
}

async function syncOf(who: User, keys = 0): Promise<SyncAnswer> {
	const { accountId, headers } = who;
	const res = await post('sync', { accountId, keys, vaults: {} }, headers);
	expect(res.statusCode).toBe(200);
	return res.json<SyncAnswer>();
}
const orgIn = async (who: Member) =>
	(await syncOf(who)).orgs.find((o) => o.id === who.org)!;

const codes = async (who: User, ...changes: object[]) =>
	(await send(who, ...changes)).map((r) => (r.ok ? 'ok' : r.code));
const restore = (who: User, body: object) =>
	result(call('POST', 'keys/me/restore', who.headers, body));

describe('the policy', () => {
	it('needs an org key, and that managers see all vaults', async () => {
		const other = await newOrg('B');
		const bob = await newMember('bob', other, 'owner');
		expect(await setPolicy(bob, { recovery: true })).toBe('409 O-NK');
		expect(await setPolicy(mia, { recovery: false })).toBe('403 A-NATR');
		expect(await setPolicy(olga, {})).toBe('400 V-IP');
		// It is on
		for (const body of [
			{ adminsSeeAll: false },
			{ adminsSeeAll: false, recovery: true },
		])
			expect(await setPolicy(olga, body)).toBe('409 RC-D36');
		expect(await orgKeyOf()).toMatchObject({
			adminsSeeAll: true,
			recovery: true,
		});
		const off = { adminsSeeAll: false, recovery: false };
		expect(await setPolicy(olga, off)).toBe(204);
		expect(await setPolicy(olga, { recovery: true })).toBe('409 RC-D36');
		const on = { adminsSeeAll: true, recovery: true };
		expect(await setPolicy(adam, on)).toBe(204);
		expect(await setPolicy(adam, { recovery: true })).toBe(204);
		expect(await setPolicy(adam, { recovery: false })).toBe(204);
		expect(await setPolicy(adam, { adminsSeeAll: false })).toBe(204);
		const events = await logOf(org, 'policy.change');
		expect(events.map(({ data }) => data)).toEqual([
			{ recovery: true },
			off,
			on,
			{ recovery: false },
			{ adminsSeeAll: false },
		]);
	});

	it('takes wraps and requests when it is switched off', async () => {
		await askForHelp(mia);
		expect(await putWrap(adam)).toBe(204);
		expect(await setPolicy(olga, { recovery: false })).toBe(204);
		expect(await prisma.recoveryRequest.count()).toBe(0);
		expect(await membershipKeyOf(mia)).toMatchObject({
			recoveryWrap: null,
			recoveryOrgKeyId: null,
			// Who held the org key may have opened it
			escrowed: true,
			stale: false,
		});
		// The new record waits on, for another organisation
		expect(await prisma.inactiveKeys.count()).toBe(1);
		expect((await postRequest(mia)).json()).toEqual({ code: 'RC-OFF' });
		expect(await putWrap(mia)).toBe('409 RC-OFF');
	});
});

describe('the recovery wrap', () => {
	it('is stored for the current keys, and its owner hears of it', async () => {
		expect(await orgIn(mia)).toMatchObject({
			recovery: true,
			recoverable: false,
		});
		expect(await putWrap(mia, { keyId: 2 })).toBe('409 M-VER');
		expect(await putWrap(mia, { orgKeyId: 2 })).toBe('409 O-VER');
		expect(await putWrap(mia, { wrap: wrap(48) })).toBe('400 V-IP');
		await prisma.orgKey.updateMany({ data: { stale: true } });
		expect(await putWrap(mia)).toBe('409 R-ORD');
		await prisma.orgKey.updateMany({ data: { stale: false } });
		const sent = wrap();
		expect(await putWrap(mia, { wrap: sent })).toBe(204);
		expect(await orgIn(mia)).toMatchObject({ recoverable: true });
		expect(await membershipKeyOf(mia)).toMatchObject({
			recoveryWrap: sent,
			recoveryOrgKeyId: 1,
			escrowed: true,
		});
		// Nobody else gets it without a request
		for (const who of [olga, adam]) {
			const seen = [
				(await post('sync', { keys: 0, vaults: {} }, who.headers)).body,
				(await call('GET', `orgs/${org}/members`, who.headers)).body,
				(await getRequests(who)).body,
			].join();
			expect(seen).not.toContain(sent);
		}
		await prisma.membershipKey.delete({ where: { memberId: mia.id } });
		const body = { keyId: 1, orgKeyId: 1, wrap: wrap() };
		const path = `orgs/${org}/membership-key/recovery`;
		expect(await result(call('PUT', path, mia.headers, body))).toBe(
			'409 M-NF'
		);
	});

	it('is not mentioned while the policy is off', async () => {
		expect(await setPolicy(olga, { recovery: false })).toBe(204);
		const dto = await orgIn(mia);
		expect(dto).not.toHaveProperty('recovery');
		expect(dto).not.toHaveProperty('recoverable');
	});
});

describe('the next account record', () => {
	it('has the same account and the next id', async () => {
		const { record: next } = await newRecord();
		expect(await putNext(mia, { ...next, keyId: 1 })).toBe('409 K-VER');
		expect(await putNext(mia, { ...next, keyId: 3 })).toBe('409 K-VER');
		expect(await putNext(mia, next, { accountId: randomId() })).toBe(
			'409 K-VER'
		);
		const same = { ...next, publicKey: record.publicKey };
		expect(await putNext(mia, same)).toBe('400 V-IP');
		expect(await prisma.inactiveKeys.count()).toBe(0);
		const none = bearerOf(await signUp('none@example.com'));
		expect(await putNext({ ...mia, headers: none }, next)).toBe('404 K-NF');
		await ageSessions(10);
		expect(await putNext(mia, next)).toBe('403 A-RA');
	});

	it('is stored five times an hour, and the last one counts', async () => {
		await putWrap(mia);
		const first = await newRecord();
		expect(await putNext(mia, first.record)).toBe(204);
		const old = await ask(mia);
		for (let i = 0; i < 3; i++)
			expect(await putNext(mia, (await newRecord()).record)).toBe(204);
		// Its request was for another key
		expect(await dropRequest(mia, old)).toBe('404 NF');
		expect(await logOf(org, 'recovery.')).toEqual([
			{
				actorId: mia.userId,
				action: 'recovery.request',
				data: { memberId: mia.id, keyId: 1 },
			},
			{
				actorId: mia.userId,
				action: 'recovery.withdraw',
				data: { memberId: mia.id },
			},
		]);
		const last = await newRecord();
		expect(await putNext(mia, last.record)).toBe(204);
		expect(await putNext(mia, last.record)).toBe('429 RL');
		expect(await prisma.inactiveKeys.findMany()).toMatchObject([
			{ userId: mia.userId, keyId: 2, record: last.record },
		]);
		// Nothing has changed for the active one
		const { keys, vaults } = await syncOf(mia);
		expect(keys!.record).toEqual(record);
		expect(keys).not.toHaveProperty('sealed');
		expect(vaults[0]).not.toHaveProperty('sealed');
	});

	it('shows on every device, and the old key can cancel it', async () => {
		const { request, key } = await askForHelp(mia);
		const headers = bearerOf(await signIn('mia@example.com'));
		const other = { ...mia, headers };
		const { recovery } = await syncOf(other);
		expect(recovery).toEqual({
			next: {
				keyId: 2,
				publicKey: key.publicKey,
				since: expect.any(Number) as number,
			},
			requests: [
				{
					id: request.id,
					org,
					since: expect.any(Number) as number,
				},
			],
		});
		expect(Date.now() - recovery!.next!.since).toBeLessThan(60_000);
		expect(await syncOf(olga)).not.toHaveProperty('recovery');

		expect(await dropNext(other)).toBe('403 K-PR');
		// Nobody can prove the new key, which is not active
		const path = 'keys/me/proof/challenge';
		expect(await result(call('POST', path, headers, { keyId: 2 }))).toBe(
			'404 NF'
		);
		await prove(headers);
		// A session of any age
		await ageSessions(60);
		expect(await dropNext(other)).toBe(204);
		expect(await dropNext(other)).toBe('404 NF');
		expect(await syncOf(other)).not.toHaveProperty('recovery');
		expect(await approve(olga, request)).toBe('404 NF');
		expect((await logOf(org, 'recovery.')).at(-1)).toEqual({
			actorId: mia.userId,
			action: 'recovery.withdraw',
			data: { memberId: mia.id },
		});
	});
});

describe('a request', () => {
	it('needs the policy, a wrap and a new key', async () => {
		const code = async (who = mia) =>
			(await postRequest(who)).json<{ code: string }>().code;
		expect(await code()).toBe('RC-NW');
		await putWrap(mia);
		expect(await code()).toBe('RC-NK');
		await putNext(mia, (await newRecord()).record);
		const requestId = await ask(mia);
		// Again, after a lost answer
		expect(await ask(mia)).toBe(requestId);
		expect(await logOf(org, 'recovery.')).toHaveLength(1);
		const max = await newMember('max', org);
		await prisma.membershipKey.delete({ where: { memberId: max.id } });
		expect(await code(max)).toBe('M-NF');
	});

	it('needs somebody else who can approve it', async () => {
		await putWrap(olga);
		await putNext(olga, (await newRecord()).record);
		const code = () => result(postRequest(olga));
		// Waits for the org key only
		await newMember('ann', org, 'admin');
		await rest(adam);
		expect(await code()).toBe('409 RC-NH');
		await rest(adam, null);
		await lockOut(adam);
		expect(await code()).toBe('409 RC-NH');
		await lockOut(adam, 1);
		expect(await code()).toBe(201);
		expect(await dropRequest(olga, (await requestsFor(adam))[0]!.id)).toBe(
			204
		);
		expect(
			await queued<unknown>(
				{ id: org },
				() => removeMember(adam, adam),
				code
			)
		).toEqual([204, '409 RC-NH']);
		expect(await prisma.recoveryRequest.count()).toBe(0);
	});

	it('is withdrawn also while the membership rests', async () => {
		const { request } = await askForHelp(mia);
		await rest(mia);
		expect(await dropRequest(mia, request.id)).toBe(204);
		expect(await prisma.recoveryRequest.count()).toBe(0);
	});

	it('is over after seven days, also before the daily job', async () => {
		const { request } = await askForHelp(mia);
		const old = { createdAt: new Date(Date.now() - 7 * DAY) };
		const now = { createdAt: new Date() };
		const isOver = async () => {
			expect(await requestsFor(olga)).toEqual([]);
			expect(await orgIn(olga)).not.toHaveProperty('recoveryRequests');
			expect(await approve(olga, request)).toBe('404 NF');
			expect(await membershipKeyOf(mia)).toMatchObject({ userKeyId: 1 });
		};
		await prisma.recoveryRequest.updateMany({ data: old });
		await isOver();
		expect((await syncOf(mia)).recovery).toMatchObject({ requests: [] });
		// Another one takes its place
		expect(await ask(mia)).not.toBe(request.id);
		expect(await requestsFor(olga)).toHaveLength(1);

		await prisma.recoveryRequest.updateMany({ data: now });
		await prisma.inactiveKeys.updateMany({ data: old });
		await isOver();
		expect(await syncOf(mia)).not.toHaveProperty('recovery');
		expect((await postRequest(mia)).json()).toEqual({ code: 'RC-NK' });
	});

	it('of one account does not keep the job from the others', async () => {
		for (const who of [mia, adam]) {
			await putWrap(who);
			await putNext(who, (await newRecord()).record);
			await ask(who);
		}
		await prisma.inactiveKeys.updateMany({
			data: { createdAt: new Date(Date.now() - 7 * DAY) },
		});
		vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(
			new Error('down')
		);
		await expect(clearRecoveries()).rejects.toThrow('down');
		vi.restoreAllMocks();
		expect(await prisma.inactiveKeys.count()).toBe(1);
		await clearRecoveries();
		expect(await prisma.inactiveKeys.count()).toBe(0);
		expect(await prisma.recoveryRequest.count()).toBe(0);
	});

	it('is sent at most five times an hour to an organisation', async () => {
		await putWrap(mia);
		await putNext(mia, (await newRecord()).record);
		for (let i = 0; i < 5; i++)
			expect(await dropRequest(mia, await ask(mia))).toBe(204);
		const res = await postRequest(mia);
		expect([res.statusCode, res.json()]).toEqual([429, { code: 'RL' }]);
	});

	it('is shown to who holds the org key, with all that it takes', async () => {
		const { key, request } = await askForHelp(mia);
		const { recoveryWrap } = await membershipKeyOf(mia);
		expect(request).toEqual({
			id: expect.any(String) as string,
			memberId: mia.id,
			userKeyId: 2,
			publicKey: key.publicKey,
			membershipKeyId: 1,
			membershipPublicKey: mia.key,
			orgKeyId: 1,
			wrap: recoveryWrap,
			since: expect.any(Number) as number,
		});
		expect(await requestsFor(adam)).toEqual([request]);
		expect(await orgIn(adam)).toMatchObject({ recoveryRequests: 1 });
		await prisma.member.update({
			where: { id: adam.id },
			data: { service: true },
		});
		expect(await orgIn(adam)).not.toHaveProperty('recoveryRequests');
		expect(await orgIn(mia)).not.toHaveProperty('recoveryRequests');
	});

	it('is answered by who holds the org key only', async () => {
		const { request } = await askForHelp(mia);
		const max = await newMember('max', org);
		const eve = await newMember('eve', await newOrg('B'), 'owner');
		// A manager who waits for the org key
		const ann = await newMember('ann', org, 'admin');
		const resting = await newMember('rob', org, 'admin');
		await prisma.member.update({
			where: { id: resting.id },
			data: { restingAt: new Date() },
		});
		const before = await dump();
		for (const [who, answer] of [
			[max, '403 A-NATR'],
			[ann, '403 A-NATR'],
			[eve, '404 NF'],
			[resting, '404 NF'],
		] as const) {
			expect([who.name, await result(getRequests(who, org))]).toEqual([
				who.name,
				answer,
			]);
			expect(await approve(who, request)).toBe(answer);
			expect(await dropRequest(who, request.id)).toBe(answer);
		}
		expect((await postRequest(eve, org)).statusCode).toBe(404);
		expect((await postRequest(resting)).statusCode).toBe(404);
		expect(await dump()).toBe(before);
		await prisma.sessionKeyProof.deleteMany();
		expect(await result(getRequests(olga))).toBe('403 K-PR');
		expect(await approve(olga, request)).toBe('403 K-PR');
		expect(await dropRequest(olga, request.id)).toBe('403 K-PR');
		// The member has lost the key and needs none
		expect(await dropRequest(mia, request.id)).toBe(204);
	});

	it('is withdrawn or denied, and the new record stays', async () => {
		await askForHelp(mia);
		expect(await dropRequest(mia, (await requestsFor(olga))[0]!.id)).toBe(
			204
		);
		const again = await ask(mia);
		expect(await dropRequest(adam, again)).toBe(204);
		expect(await dropRequest(adam, again)).toBe('404 NF');
		expect((await logOf(org, 'recovery.')).slice(1)).toEqual([
			{
				actorId: mia.userId,
				action: 'recovery.withdraw',
				data: { memberId: mia.id },
			},
			expect.objectContaining({ action: 'recovery.request' }),
			{
				actorId: adam.userId,
				action: 'recovery.deny',
				data: { memberId: mia.id },
			},
		]);
		expect((await syncOf(mia)).recovery).toMatchObject({
			next: { keyId: 2 },
			requests: [],
		});
	});

	it('ends after seven days, like the new record', async () => {
		await askForHelp(mia);
		const createdAt = (days: number) => ({
			data: { createdAt: new Date(Date.now() - days * DAY) },
		});
		await prisma.inactiveKeys.updateMany(createdAt(6.9));
		await prisma.recoveryRequest.updateMany(createdAt(6.9));
		await clearRecoveries();
		expect((await syncOf(mia)).recovery).toMatchObject({
			next: { keyId: 2 },
			requests: [{ org }],
		});
		// The request is younger, but nothing without the record
		await prisma.inactiveKeys.updateMany(createdAt(7));
		await clearRecoveries();
		expect(await syncOf(mia)).not.toHaveProperty('recovery');
		expect(await requestsFor(olga)).toEqual([]);

		await putNext(mia, (await newRecord()).record);
		await ask(mia);
		await prisma.recoveryRequest.updateMany(createdAt(7));
		await clearRecoveries();
		expect((await syncOf(mia)).recovery).toMatchObject({
			next: { keyId: 2 },
			requests: [],
		});
	});

	it('goes with the membership', async () => {
		await askForHelp(mia);
		expect(await removeMember(olga, mia)).toBe(204);
		expect(await prisma.recoveryRequest.count()).toBe(0);
		expect(await prisma.inactiveKeys.count()).toBe(1);
	});
});

describe('an approval', () => {
	it('makes the new key the active one and gives it the membership key', async () => {
		const own = await vaultOf('mia');
		const { record: next, key, request } = await askForHelp(mia);
		const before = await membershipKeyOf(mia);
		const revision = (await syncOf(mia)).keys!.revision;
		const sent = wrap();
		expect(await approve(olga, request, { wrap: sent })).toBe(204);

		expect(await membershipKeyOf(mia)).toEqual({
			...before,
			wrap: sent,
			userKeyId: 2,
			releasedBy: (await orgKeyOf()).publicKey,
		});
		const answer = await syncOf(mia);
		expect(answer.keys).toEqual({
			accountId: mia.accountId,
			record: next,
			revision: expect.any(Number) as number,
			sealed: [{ keyId: 1, record }],
		});
		expect(answer.keys!.revision).toBeGreaterThan(revision);
		expect(answer).not.toHaveProperty('recovery');
		const [mine] = answer.orgs;
		expect(mine!.key).toEqual({
			keyId: 1,
			publicKey: mia.key,
			wrap: sent,
			stale: false,
			from: (await orgKeyOf()).publicKey,
		});
		// The private vault is as it was, and every device hears of it
		expect(answer.vaults).toMatchObject([{ id: id('mia'), sealed: 1 }]);
		expect(await vaultOf('mia')).toEqual({ ...own, seq: own.seq + 1 });
		expect(await requestsFor(olga)).toEqual([]);
		expect(await approve(olga, request)).toBe('404 NF');
		expect((await logOf(org, 'recovery.')).at(-1)).toEqual({
			actorId: olga.userId,
			action: 'recovery.approve',
			data: { memberId: mia.id, keyId: 1 },
		});

		// The member seals the key to themselves
		await prove(mia.headers, key);
		const path = `orgs/${org}/membership-key/mine`;
		const wrapped = { keyId: 1, publicKey: mia.key, wrap: wrap() };
		const adopt = (over: object) =>
			result(call('PUT', path, mia.headers, { ...wrapped, ...over }));
		expect(await adopt({ keyId: 2 })).toBe('409 M-VER');
		expect(await adopt({ publicKey: base64(32) })).toBe('409 M-VER');
		expect(await adopt({})).toBe(204);
		expect((await orgIn(mia)).key).toEqual({ ...wrapped, stale: false });
	});

	it('ends all other sessions and what the old key has proven', async () => {
		const others = [
			bearerOf(await signIn('mia@example.com')),
			bearerOf(await signIn('mia@example.com')),
		];
		await prove(others[0]!);
		const path = 'keys/me/proof/challenge';
		const open = await call('POST', path, mia.headers);
		expect(open.statusCode).toBe(201);
		const { request, key } = await askForHelp(mia);
		expect(await approve(adam, request)).toBe(204);
		for (const headers of others)
			expect(await result(call('GET', 'keys/me', headers))).toBe(
				'401 A-UA'
			);
		expect(await result(call('GET', 'keys/me', mia.headers))).toBe(200);
		const where = { session: { userId: mia.userId } };
		expect(await prisma.keyChallenge.count({ where })).toBe(0);
		expect(await prisma.sessionKeyProof.count({ where })).toBe(0);
		expect(await dropNext(mia)).toBe('403 K-PR');
		await expect(prove(mia.headers)).rejects.toThrow();
		await prove(mia.headers, key);
		// Olga stays signed in
		expect(await result(getRequests(olga))).toBe(200);
	});

	it.each(['reset', 'approval'])(
		'waits for nobody else who is just proving a key: %s',
		async (what) => {
			const eve = await newMember('eve', await newOrg('Other'));
			const { request } = await askForHelp(mia);
			const { answer, waited } = await beside(
				(tx) => changeProofs(tx, eve.userId),
				() =>
					what === 'reset'
						? result(call('DELETE', 'keys/me', mia.headers))
						: approve(adam, request)
			);
			expect({ answer, waited }).toEqual({ answer: 204, waited: false });
		}
	);

	it('ends all sessions if the one of the new record is gone', async () => {
		const headers = bearerOf(await signIn('mia@example.com'));
		await askForHelp(mia);
		const { sessionId } = await prisma.inactiveKeys.findFirstOrThrow();
		await prisma.session.delete({ where: { id: sessionId! } });
		const [request] = await requestsFor(olga);
		expect(await approve(olga, request!)).toBe(204);
		expect(await result(call('GET', 'keys/me', headers))).toBe('401 A-UA');
	});

	it('is only for what the admin has seen', async () => {
		const { request } = await askForHelp(mia);
		const before = await dump();
		for (const over of [
			{ userKeyId: 3 },
			{ publicKey: base64(32) },
			{ membershipKeyId: 2 },
			{ orgKeyId: 2 },
		])
			expect([over, await approve(olga, request, over)]).toEqual([
				over,
				'409 RC-GONE',
			]);
		expect(await dump()).toBe(before);
		// Swapped where it is stored
		const { record: swapped } = await newRecord();
		await prisma.inactiveKeys.updateMany({ data: { record: swapped } });
		expect(await approve(olga, request)).toBe('409 RC-GONE');
		await prisma.inactiveKeys.deleteMany();
		expect(await approve(olga, request)).toBe('404 NF');
		expect(await requestsFor(olga)).toEqual([]);
	});

	it('ends sign-ins of WireCloud that are under way', async () => {
		const { request } = await askForHelp(mia);
		await prisma.cloudSignIn.create({
			data: {
				id: randomBytes(32),
				challenge: base64(32),
				userId: mia.userId,
				expiresAt: new Date(Date.now() + 60_000),
			},
		});
		expect(await approve(olga, request)).toBe(204);
		expect(await prisma.cloudSignIn.count()).toBe(0);
		expect(
			(await prisma.user.findUniqueOrThrow({ where: { id: mia.userId } }))
				.accessEndedAt
		).not.toBeNull();
	});

	it('with a wrap that does not open can be asked for again', async () => {
		const { key } = await recovered(mia);
		await ask(mia);
		const [again] = await requestsFor(olga);
		expect(again).toMatchObject({
			userKeyId: 2,
			publicKey: key.publicKey,
		});
		const sent = wrap();
		expect(await approve(olga, again!, { wrap: sent })).toBe(204);
		expect(await membershipKeyOf(mia)).toMatchObject({
			wrap: sent,
			userKeyId: 2,
			releasedBy: (await orgKeyOf()).publicKey,
		});
		// The user key is the same: the session goes on
		await prove(mia.headers, key);
		await ask(mia);
		expect(await adopt(mia)).toBe(204);
		// It opened, so there is nothing to ask for or to give up
		expect(await requestsFor(olga)).toEqual([]);
		expect((await postRequest(mia)).json()).toEqual({ code: 'RC-NK' });
		expect(await giveUp(mia)).toBe('409 M-KE');
	});

	it('with a wrap that does not open can be given up', async () => {
		const { key } = await recovered(mia);
		await prove(mia.headers, key);
		expect(await giveUp(mia)).toBe(204);
		expect(await prisma.membershipKey.count()).toBe(2);
	});

	it('is given up by who then leaves, and nothing stays behind', async () => {
		await newVault(olga, 'v', true);
		await give(olga, 'v', adam, 'write');
		await lockOut(adam);
		expect(await giveUp(adam)).toBe(204);
		expect(await orgKeyOf()).toMatchObject({ stale: true });
		const { exposedAt } = await vaultOf('v');
		expect(exposedAt).toBeNull();
		expect(await removeMember(adam, adam)).toBe(204);
		expect(await prisma.member.count({ where: { id: adam.id } })).toBe(0);
		const granteeId = adam.id;
		for (const left of [
			prisma.vaultGrant.count({ where: { granteeId } }),
			prisma.teamKeyGrant.count({ where: { granteeId } }),
			prisma.orgKeyGrant.count({ where: { memberId: granteeId } }),
			prisma.membershipKey.count({ where: { memberId: granteeId } }),
			prisma.keyRequest.count({ where: { memberId: granteeId } }),
		])
			expect(await left).toBe(0);
	});

	it('is never given by oneself', async () => {
		await putWrap(adam);
		await putNext(adam, (await newRecord()).record);
		await ask(adam);
		const [request] = await requestsFor(olga);
		expect(await requestsFor(adam)).toEqual([]);
		expect(await orgIn(adam)).not.toHaveProperty('recoveryRequests');
		expect(await approve(adam, request!)).toBe('403 RC-SELF');
		expect(await approve(olga, request!)).toBe(204);
	});

	it('works in the mode wirecloud', async () => {
		Object.assign(env, { AUTH_MODE: 'wirecloud' });
		expect(await setPolicy(olga, { recovery: false })).toBe(204);
		expect(await setPolicy(olga, { recovery: true })).toBe(204);
		const { key } = await recovered(mia);
		await prove(mia.headers, key);
		expect(
			await restore(mia, { keyId: 1, vaults: [], memberships: [] })
		).toBe('403 K-PR');
	});
});

describe('sealed private vaults', () => {
	it('take no change but their deletion', async () => {
		await send(mia, item('a', 'mia'), item('b', 'mia'));
		const [a] = await prisma.item.findMany({ where: { id: id('a') } });
		await send(mia, vault('second'));
		await newVault(olga, 'shared', true);
		await recovered(mia);
		await give(olga, 'shared', mia, 'write');
		const epochs = await prisma.vault.findMany();
		mia.epochs = Object.fromEntries(epochs.map((v) => [v.id, v.epoch]));
		const { revision } = await vaultOf('mia');
		const before = await dump();
		expect(
			await codes(
				mia,
				item('new', 'mia'),
				item('a', 'mia', a!.revision, 'other'),
				remove('a', a!.revision),
				vault('mia', revision, NAME.replace(/.$/, 'A')),
				// Made with the old key, by a device that has not heard of it
				vault('late'),
				{ ...vault('shared'), keyId: 2 }
			)
		).toEqual(['S-SL', 'S-SL', 'S-SL', 'S-SL', 'S-SL', 'V-IP']);
		expect(await dump()).toBe(before);
		// With the new key, and moving into it
		const [created] = await send(mia, { ...vault('fresh'), keyId: 2 });
		expect(created).toMatchObject({ ok: true });
		mia.epochs[id('fresh')] = (created as { epoch: string }).epoch;
		expect(
			await codes(
				mia,
				item('c', 'fresh'),
				item('a', 'fresh', a!.revision, 'other'),
				item('s', 'shared')
			)
		).toEqual(['ok', 'S-SL', 'ok']);

		// They count
		expect(
			await prisma.vault.count({ where: { userId: mia.userId } })
		).toBe(3);
		await prisma.item.updateMany({
			where: { id: id('b') },
			data: { deletedAt: new Date(Date.now() - 31 * DAY), t: 1 },
		});
		expect(await purgeTrash()).toBe(1);

		const sealed = await vaultOf('mia');
		expect(
			await codes(mia, removeVault('mia', sealed.revision, sealed.seq))
		).toEqual(['ok']);
	});

	it('come back with the old key, all at once', async () => {
		await send(mia, vault('second'));
		const { key, record: next } = await recovered(mia);
		const one = { id: id('mia'), key: KEY };
		const two = { id: id('second'), key: KEY.replace(/.$/, 'A') };
		const body = { keyId: 1, vaults: [one, two], memberships: [] };
		expect(await restore(mia, body)).toBe('403 K-PR');
		await prove(mia.headers, key);
		expect(await restore(mia, body)).toBe('403 K-PR');
		await expect(prove(mia.headers, key, 1)).rejects.toThrow();
		await prove(mia.headers, userKey, 1);
		const before = await dump();
		for (const vaults of [
			[one],
			[one, one],
			[one, two, { id: id('other'), key: KEY }],
		])
			expect(await restore(mia, { ...body, vaults })).toBe('409 R-SET');
		const membership = { orgId: org, keyId: 1, wrap: wrap() };
		expect(await restore(mia, { ...body, memberships: [membership] })).toBe(
			'409 R-SET'
		);
		expect(await dump()).toBe(before);
		const old = await vaultOf('second');
		const res = await call('POST', 'keys/me/restore', mia.headers, body);
		expect(res.statusCode).toBe(200);
		const { revision } = res.json<{ revision: number }>();
		const answer = await syncOf(mia);
		expect(answer.keys).toEqual({
			accountId: mia.accountId,
			record: next,
			revision,
		});
		expect(answer.vaults.map(({ key }) => key)).toEqual([KEY, two.key]);
		expect(answer.vaults[0]).not.toHaveProperty('sealed');
		const now = await vaultOf('second');
		expect(now).toMatchObject({ userKeyId: 2, seq: old.seq + 1 });
		expect(now.revision).toBeGreaterThan(old.revision);
		expect(await codes(mia, item('a', 'mia'))).toEqual(['ok']);
		expect(await restore(mia, body)).toBe('404 NF');
	});

	it('of two recoveries are kept apart', async () => {
		const first = await recovered(mia);
		await prove(mia.headers, first.key);
		await send(mia, { ...vault('fresh'), keyId: 2 });
		const second = await recovered(mia, 3);
		const { keys, vaults } = await syncOf(mia);
		expect(keys!.sealed).toEqual([
			{ keyId: 1, record },
			{ keyId: 2, record: first.record },
		]);
		expect(new Map(vaults.map((v) => [v.id, v.sealed]))).toEqual(
			new Map([
				[id('fresh'), 2],
				[id('mia'), 1],
			])
		);
		await prove(mia.headers, second.key);
		await prove(mia.headers, userKey, 1);
		expect(
			await restore(mia, {
				keyId: 1,
				vaults: [{ id: id('mia'), key: KEY }],
				memberships: [],
			})
		).toBe(200);
		expect((await syncOf(mia)).keys!.sealed).toMatchObject([{ keyId: 2 }]);
		expect((await vaultOf('mia')).userKeyId).toBe(3);
	});

	it('keep the old record until the last of them is gone', async () => {
		await send(mia, vault('second'));
		mia.epochs[id('second')] = (await vaultOf('second')).epoch;
		await recovered(mia);
		const records = async () =>
			(await syncOf(mia)).keys!.sealed?.length ?? 0;
		for (const [name, left] of [
			['second', 1],
			['mia', 0],
		] as const) {
			const { revision, seq } = await vaultOf(name);
			expect(await codes(mia, removeVault(name, revision, seq))).toEqual([
				'ok',
			]);
			expect(await records()).toBe(left);
		}
	});

	it('go with a reset, and all that waits', async () => {
		const { key } = await recovered(mia);
		await prove(mia.headers, key);
		await putNext(mia, (await newRecord(3)).record);
		await ask(mia);
		expect(await prisma.inactiveKeys.count()).toBe(2);
		expect(await result(call('DELETE', 'keys/me', mia.headers))).toBe(204);
		expect(await prisma.inactiveKeys.count()).toBe(0);
		expect(await prisma.recoveryRequest.count()).toBe(0);
		// A device can bring the account back with its later key
		const body = {
			accountId: mia.accountId,
			record: { ...record, keyId: 3 },
			vaults: [{ id: id('back'), key: KEY, name: NAME }],
			again: true,
		};
		expect(await result(call('POST', 'keys/me', mia.headers, body))).toBe(
			201
		);
		const { keys, vaults } = await syncOf(mia);
		expect(keys!.record.keyId).toBe(3);
		expect(vaults[0]).not.toHaveProperty('sealed');
	});
});

describe('a membership key in another organisation', () => {
	let other: string;
	let paul: Member;
	/// The membership of `mia` there, as an owner
	let there: Member;
	let key: KeyPair;
	beforeEach(async () => {
		other = await newOrg('B');
		paul = await newMember('paul', other, 'owner');
		there = await join(mia, other, 'owner');
		await addOrgKey(paul, there);
		expect(await setPolicy(paul, { recovery: true })).toBe(204);
		expect(await putWrap(there)).toBe(204);
		({ key } = await recovered(mia));
		await prove(mia.headers, key);
	});
	const stored = () => membershipKeyOf(there);
	const replaceOrgKey = async (by: Member) => {
		const body = {
			keyId: 2,
			publicKey: base64(32),
			from: by.key,
			wrap: wrap(),
		};
		return result(call('PUT', `orgs/${other}/keys`, by.headers, body));
	};
	/// Leaves only `mia` with the org key, and `ann` waiting for it
	const onlyMia = async () => {
		expect(await result(call('DELETE', 'keys/me', paul.headers))).toBe(204);
		return newMember('ann', other, 'owner');
	};
	const off = { adminsSeeAll: false, recovery: false };

	it('stays sealed to the old key, and opens nothing there', async () => {
		expect((await orgIn(there)).key).toEqual({
			keyId: 1,
			publicKey: there.key,
			wrap: '',
			stale: false,
			userKeyId: 1,
		});
		expect((await orgIn(mia)).key).not.toHaveProperty('userKeyId');
		// Nothing can be sealed with a key that nobody can open
		const mine = { keyId: 1, from: there.key, wrap: wrap() };
		const path = `orgs/${other}`;
		expect(
			await result(call('PUT', `${path}/keys/mine`, mia.headers, mine))
		).toBe('409 M-SL');
		const own = { keyId: 1, publicKey: there.key, wrap: wrap() };
		expect(
			await result(
				call('PUT', `${path}/membership-key/mine`, mia.headers, own)
			)
		).toBe('409 M-SL');
		expect(await putWrap(there)).toBe('409 M-SL');
		// Nor can they help others
		const max = await newMember('max', other);
		await putWrap(max);
		await putNext(max, (await newRecord()).record);
		await ask(max);
		const [request] = await requestsFor(paul);
		expect(await approve(there, request!)).toBe('409 M-SL');
	});

	it('makes nobody a holder there any more', async () => {
		await newTeam(paul, 't', [there], true);
		await newVault(paul, 'v', true);
		expect(await shareTeam(paul, 'v', 't', 'manage')).toBe(204);
		await newVault(paul, 'u', true);
		await give(paul, 'u', there, 'manage');
		const ofOrg = { granteeType: 'org' };
		await prisma.teamKeyGrant.deleteMany({
			where: { ...ofOrg, teamId: id('t') },
		});
		await prisma.vaultGrant.deleteMany({
			where: { ...ofOrg, vaultId: { in: [id('u'), id('v')] } },
		});
		const ann = await newMember('ann', other, 'admin');
		await putWrap(ann);
		const { id: seq } = await prisma.auditEvent.findFirstOrThrow({
			orderBy: { id: 'desc' },
		});
		const putTeam = (body: object) =>
			result(call('PUT', `teams/${id('t')}/keys`, ann.headers, body));

		// Only `paul` can open anything
		expect(await removeMember(paul, paul)).toBe('409 O-LK');
		expect(await setRole(paul, paul, 'member')).toBe('409 O-LK');
		expect(await removeFromTeam(paul, 't', paul)).toBe('409 T-LK');
		expect(await withdraw(paul, 'u', paul)).toBe('409 O-LM');
		expect(await replaceOrgKey(ann)).toBe('409 O-KE');
		expect(await result(call('DELETE', 'keys/me', paul.headers))).toBe(204);

		// What only `mia` has is replaced
		await prisma.vault.updateMany({ data: { keyStale: false } });
		await prisma.membershipKey.updateMany({ data: { stale: false } });
		expect(await replaceOrgKey(ann)).toBe(204);
		expect(
			await prisma.orgKeyGrant.findMany({
				where: { organizationId: other },
			})
		).toMatchObject([{ memberId: ann.id, keyId: 2 }]);
		// She can have kept what the old one opened
		expect(await membershipKeyOf(ann)).toMatchObject({ stale: true });
		expect(await vaultOf('v')).toMatchObject({ keyStale: false });
		const teamKey = {
			keyId: 2,
			publicKey: base64(32),
			grants: [
				{
					granteeType: 'org',
					granteeId: other,
					keyId: 2,
					from: ann.key,
					wrap: wrap(),
				},
			],
		};
		expect(await putTeam(teamKey)).toBe(204);
		expect(await vaultOf('v')).toMatchObject({
			keyStale: true,
			exposedAt: null,
		});
		expect(
			await prisma.teamKeyGrant.findMany({ where: { teamId: id('t') } })
		).toMatchObject([{ granteeType: 'org', keyId: 2 }]);
		const events = await prisma.auditEvent.findMany({
			where: {
				id: { gt: seq },
				actorId: ann.userId,
				action: { in: ['orgkey.lose', 'teamkey.lose'] },
			},
		});
		expect(events.map(({ data }) => data)).toMatchObject([
			{ memberId: there.id, keyId: 1 },
			{ memberId: there.id, keyId: 1 },
		]);
		// Back, she waits for both like everybody else
		const requests = await prisma.keyRequest.findMany({
			where: { memberId: there.id },
			orderBy: { kind: 'asc' },
		});
		expect(requests.map(({ kind }) => kind)).toEqual([
			'org_key',
			'team_key',
		]);
	});

	it('keeps a vault that only the org key opens', async () => {
		await newVault(paul, 'v', true);
		const ann = await onlyMia();
		const grants = () =>
			prisma.vaultGrant.findMany({ where: { vaultId: id('v') } });
		const before = await grants();
		expect(before).toMatchObject([{ granteeType: 'org' }]);

		expect(await setPolicy(ann, off)).toBe('409 O-LM');
		expect(await setRole(ann, there, 'member')).toBe('409 O-LM');
		expect(await removeMember(ann, there)).toBe('409 O-LM');
		expect(await grants()).toEqual(before);
		expect(await orgKeyOf(other)).toMatchObject({ adminsSeeAll: true });

		// Who accepts the loss replaces the key first
		expect(await replaceOrgKey(ann)).toBe(204);
		expect(await setPolicy(ann, off)).toBe(204);
	});

	it('keeps a team key that only the org key opens', async () => {
		await newTeam(paul, 't', [], true);
		const ann = await onlyMia();
		const wraps = () =>
			prisma.teamKeyGrant.findMany({ where: { teamId: id('t') } });
		const before = await wraps();
		expect(before).toMatchObject([{ granteeType: 'org' }]);

		expect(await setPolicy(ann, off)).toBe('409 T-LK');
		expect(await setRole(ann, there, 'member')).toBe('409 T-LK');
		expect(await removeMember(ann, there)).toBe('409 T-LK');
		expect(await wraps()).toEqual(before);

		expect(await replaceOrgKey(ann)).toBe(204);
		expect(await removeMember(ann, there)).toBe(204);
		expect(await setPolicy(ann, off)).toBe(204);
	});

	it('does not let its owner see who else asks', async () => {
		const max = await newMember('max', other);
		await putWrap(max);
		await putNext(max, (await newRecord()).record);
		const requestId = await ask(max);
		expect(await result(getRequests(there))).toBe('409 M-SL');
		expect(await dropRequest(there, requestId)).toBe('409 M-SL');
		expect(await orgIn(there)).not.toHaveProperty('recoveryRequests');
		expect(await orgIn(paul)).toMatchObject({ recoveryRequests: 1 });
	});

	it('is brought back without ending requests elsewhere', async () => {
		await ask(mia);
		await ask(there);
		await prove(mia.headers, userKey, 1);
		expect(
			await restore(mia, {
				keyId: 1,
				vaults: [{ id: id('mia'), key: KEY }],
				memberships: [{ orgId: other, keyId: 1, wrap: wrap() }],
			})
		).toBe(200);
		expect((await syncOf(mia)).recovery!.requests).toMatchObject([{ org }]);
	});

	it('needs the old record until it is gone, also while it rests', async () => {
		const { revision, seq } = await vaultOf('mia');
		const gone = removeVault('mia', revision, seq);
		await rest(there);
		expect(await codes(mia, gone)).toEqual(['ok']);
		const sealed = () =>
			prisma.inactiveKeys.count({ where: { state: 'sealed' } });
		await clearRecoveries();
		expect(await sealed()).toBe(1);
		await rest(there, null);
		const before = (await syncOf(mia)).keys!.revision;
		expect(await giveUp(there)).toBe(204);
		expect(await sealed()).toBe(0);
		// So that every device hears of it
		const { keys } = await syncOf(mia, before);
		expect(keys).not.toHaveProperty('sealed');
	});

	it('takes the old record along with the last approval, or the exit', async () => {
		const { revision, seq } = await vaultOf('mia');
		await codes(mia, removeVault('mia', revision, seq));
		await ask(there);
		const [request] = await requestsFor(paul);
		const before = (await syncOf(mia)).keys!.revision;
		expect(await approve(paul, request!)).toBe(204);
		expect(await prisma.inactiveKeys.count()).toBe(0);
		expect((await syncOf(mia, before)).keys).toBeDefined();

		await prisma.inactiveKeys.create({
			data: { userId: mia.userId, keyId: 1, state: 'sealed', record },
		});
		// By others, without the keys of the person: the daily job does it
		await lockOut(there, 1);
		expect(await removeMember(paul, there)).toBe(204);
		expect(await prisma.inactiveKeys.count()).toBe(1);
		await clearRecoveries();
		expect(await prisma.inactiveKeys.count()).toBe(0);
	});

	it('is recovered there too, and the sessions stay', async () => {
		const headers = bearerOf(await signIn('mia@example.com'));
		await ask(there);
		const [request] = await requestsFor(paul);
		expect(request).toMatchObject({
			userKeyId: 2,
			publicKey: key.publicKey,
		});
		expect(await approve(there, request!)).toBe('403 RC-SELF');
		expect(await approve(paul, request!)).toBe(204);
		expect(await stored()).toMatchObject({
			userKeyId: 2,
			releasedBy: (await orgKeyOf(other)).publicKey,
		});
		expect(await result(call('GET', 'keys/me', headers))).toBe(200);
		expect(await prisma.inactiveKeys.count()).toBe(1);
		// Once it has opened nothing is left to recover
		expect(await adopt(there)).toBe(204);
		expect((await postRequest(there)).json()).toEqual({ code: 'RC-NK' });
	});

	it('was asked for before the first approval, which changes nothing', async () => {
		const max = await newMember('max', org);
		const maxB = await join(max, other);
		for (const who of [max, maxB]) expect(await putWrap(who)).toBe(204);
		await putNext(max, (await newRecord()).record);
		await ask(max);
		await ask(maxB);
		const [first] = await requestsFor(olga);
		const [second] = await requestsFor(paul);
		expect(await approve(olga, first!)).toBe(204);
		expect((await syncOf(max)).recovery).toEqual({
			next: null,
			requests: [
				{
					id: second!.id,
					org: other,
					since: expect.any(Number) as number,
				},
			],
		});
		expect(await requestsFor(paul)).toEqual([second]);
		expect(await approve(paul, second!)).toBe(204);
		expect(await membershipKeyOf(maxB)).toMatchObject({ userKeyId: 2 });
	});

	it('comes back with the old key', async () => {
		await prove(mia.headers, userKey, 1);
		const body = {
			keyId: 1,
			vaults: [{ id: id('mia'), key: KEY }],
			memberships: [{ orgId: other, keyId: 1, wrap: wrap() }],
		};
		expect(await restore(mia, { ...body, memberships: [] })).toBe(
			'409 R-SET'
		);
		expect(await restore(mia, body)).toBe(200);
		expect(await stored()).toMatchObject({
			wrap: body.memberships[0]!.wrap,
			userKeyId: 2,
			releasedBy: null,
		});
		expect(await prisma.inactiveKeys.count()).toBe(0);
	});

	it('waits with the old record while the membership rests', async () => {
		await prove(mia.headers, userKey, 1);
		await rest(there);
		const vaults = [{ id: id('mia'), key: KEY }];
		const memberships = [{ orgId: other, keyId: 1, wrap: wrap() }];
		// The person does not see it
		expect(await restore(mia, { keyId: 1, vaults, memberships })).toBe(
			'409 R-SET'
		);
		expect(await restore(mia, { keyId: 1, vaults, memberships: [] })).toBe(
			200
		);
		expect((await syncOf(mia)).keys!.sealed).toMatchObject([{ keyId: 1 }]);
		await rest(there, null);
		expect(await restore(mia, { keyId: 1, vaults: [], memberships })).toBe(
			200
		);
		expect(await prisma.inactiveKeys.count()).toBe(0);
	});

	it('is given up, like in a reset of this organisation alone', async () => {
		await newTeam(paul, 't', [there], true);
		await newVault(paul, 'v', true);
		const drop = (who: Member) =>
			result(
				call('DELETE', `orgs/${who.org}/membership-key`, who.headers)
			);
		expect(await adopt(mia)).toBe(204);
		expect(await drop(mia)).toBe('409 M-KE');
		const before = await membershipKeyOf(mia);
		await ask(there);
		expect(await drop(there)).toBe(204);
		expect(await drop(there)).toBe('409 M-NF');
		expect(await membershipKeyOf(mia)).toEqual(before);
		expect(await orgKeyOf(other)).toMatchObject({ stale: true });
		expect(await orgKeyOf()).toMatchObject({ stale: false });
		expect(
			await prisma.teamKey.findFirst({ where: { teamId: id('t') } })
		).toMatchObject({ stale: true });
		expect(await vaultOf('v')).toMatchObject({
			keyStale: true,
			exposedAt: null,
		});
		expect(await prisma.recoveryRequest.count()).toBe(0);
		expect(await logOf(other, 'orgkey.lose', 'teamkey.lose')).toHaveLength(
			2
		);
		// Another one can follow
		const path = `orgs/${other}/membership-key`;
		const next = { keyId: 2, publicKey: base64(32), wrap: wrap() };
		expect(await result(call('PUT', path, mia.headers, next))).toBe(204);
		expect(await stored()).toMatchObject({ userKeyId: 2, keyId: 2 });
	});
});

describe('renewals', () => {
	const recipients = async (...who: Member[]) =>
		Promise.all(
			who.map(async (one) => ({
				memberId: one.id,
				keyId: (await membershipKeyOf(one)).keyId,
			}))
		);
	async function orgBody(by: Member, over: object = {}) {
		const sent = { from: by.key, wrap: wrap() };
		const vouches = await recipients(
			...[olga, adam, mia].filter((m) => m !== by)
		);
		return {
			keyId: (await orgKeyOf()).keyId + 1,
			publicKey: base64(32),
			grants: (await recipients(olga, adam)).map((one) => ({
				...one,
				...sent,
			})),
			teams: [],
			vaults: [],
			vouches: vouches.map((one) => ({ ...one, wrap: wrap(48) })),
			...over,
		};
	}
	const path = () => `orgs/${org}/keys/renew`;
	const renewOrg = (by: Member, body: object) =>
		result(call('POST', path(), by.headers, body));

	it('of the org key are refused unless it is stale', async () => {
		await putWrap(mia);
		const { recoveryWrap } = await membershipKeyOf(mia);
		const before = await dump();
		const res = await call('GET', path(), olga.headers);
		expect([res.statusCode, res.json()]).toEqual([409, { code: 'R-NS' }]);
		const sent = { memberId: mia.id, keyId: 1, wrap: wrap() };
		const body = await orgBody(olga, { recoveries: [sent] });
		expect(await renewOrg(olga, body)).toBe('409 R-NS');
		expect(await dump()).toBe(before);
		await markOrgKey();
		const now = await call('GET', path(), olga.headers);
		expect(now.body).toContain(recoveryWrap);
		expect(await renewOrg(olga, body)).toBe(204);
		// The answer got lost
		expect(await renewOrg(olga, body)).toBe('409 R-NS');
	});

	it('of the org key carry the recovery wraps over', async () => {
		const { request } = await askForHelp(mia);
		await putWrap(adam);
		await markOrgKey();
		const res = await call('GET', path(), olga.headers);
		const { recoveries } = res.json<{
			recoveries: { memberId: string }[];
		}>();
		const old = await membershipKeyOf(mia);
		expect(recoveries).toHaveLength(2);
		expect(recoveries).toContainEqual({
			memberId: mia.id,
			keyId: 1,
			publicKey: mia.key,
			wrap: old.recoveryWrap,
		});
		const sent = wrap();
		const forMia = { memberId: mia.id, keyId: 1, wrap: sent };
		// Does not open: `adam` has to store another one
		const forAdam = { memberId: adam.id, keyId: 1, wrap: null };
		const body = await orgBody(olga);
		for (const wrong of [
			undefined,
			[forMia],
			[forMia, { ...forAdam, keyId: 2 }],
		])
			expect(await renewOrg(olga, { ...body, recoveries: wrong })).toBe(
				'409 R-SET'
			);
		const right = { ...body, recoveries: [forAdam, forMia] };
		expect(await renewOrg(olga, right)).toBe(204);
		expect(await membershipKeyOf(mia)).toEqual({
			...old,
			recoveryWrap: sent,
			recoveryOrgKeyId: 2,
		});
		expect(await orgIn(mia)).toMatchObject({ recoverable: true });
		expect(await orgIn(adam)).toMatchObject({ recoverable: false });
		// The request goes on, for the new org key
		expect(await approve(olga, request)).toBe('409 RC-GONE');
		const [now] = await requestsFor(olga);
		expect(now).toEqual({ ...request, orgKeyId: 2, wrap: sent });
		expect(await approve(olga, now!)).toBe(204);
	});

	it('of the membership key end its wrap and request', async () => {
		await askForHelp(mia);
		await prisma.membershipKey.updateMany({ data: { stale: true } });
		const vouches = await recipients(olga, adam);
		const publicKey = base64(32);
		const body = {
			keyId: 2,
			publicKey,
			wrap: wrap(),
			pinsRevision: 0,
			pins: wrap(),
			teams: [],
			vaults: [],
			vouches: vouches.map((one) => ({ ...one, wrap: wrap(48) })),
		};
		const renew = `orgs/${org}/membership-key/renew`;
		expect(await result(call('POST', renew, mia.headers, body))).toBe(204);
		expect(await membershipKeyOf(mia)).toMatchObject({
			keyId: 2,
			recoveryWrap: null,
			recoveryOrgKeyId: null,
			escrowed: false,
			stale: false,
		});
		expect(await requestsFor(olga)).toEqual([]);
		// Nobody has had the new one
		expect(await setRole(olga, adam, 'member')).toBe(204);
		expect((await membershipKeyOf(mia)).stale).toBe(false);
	});

	it('follow when somebody with the org key goes', async () => {
		const max = await newMember('max', org);
		for (const who of [olga, adam, mia])
			expect(await putWrap(who)).toBe(204);
		// It does not help that the policy was switched off meanwhile
		expect(await setPolicy(olga, { recovery: false })).toBe(204);
		expect(await setRole(olga, max, 'admin')).toBe(204);
		const stale = async () =>
			(
				await prisma.membershipKey.findMany({
					where: { stale: true },
				})
			).map(({ memberId }) => memberId);
		// Without the org key nobody has opened anything
		expect(await removeMember(olga, max)).toBe(204);
		expect(await stale()).toEqual([]);
		expect(await setRole(olga, adam, 'member')).toBe(204);
		// Not the own one
		expect((await stale()).sort()).toEqual([mia.id, olga.id].sort());
		expect(await orgIn(mia)).toMatchObject({ key: { stale: true } });
	});

	it('do not carry over what the old org key can not open any more', async () => {
		await askForHelp(mia);
		for (const who of [olga, adam])
			expect(await result(call('DELETE', 'keys/me', who.headers))).toBe(
				204
			);
		const ann = await newMember('ann', org, 'admin');
		const body = {
			keyId: 2,
			publicKey: base64(32),
			from: ann.key,
			wrap: wrap(),
		};
		expect(
			await result(call('PUT', `orgs/${org}/keys`, ann.headers, body))
		).toBe(204);
		expect(await orgKeyOf()).toMatchObject({ recovery: true });
		expect(await membershipKeyOf(mia)).toMatchObject({
			recoveryWrap: null,
			escrowed: true,
			stale: true,
		});
		expect(await prisma.recoveryRequest.count()).toBe(0);
	});

	it('of a vault are needed when a team loses it that the org could open', async () => {
		await newVault(mia, 'v', true);
		await newVault(mia, 'w', true);
		await newTeam(adam, 't', [mia], true);
		for (const name of ['v', 'w'])
			expect(await shareTeam(mia, name, 't', 'read')).toBe(204);
		await prisma.vaultGrant.deleteMany({
			where: { vaultId: id('v'), granteeType: 'org' },
		});
		// So that nobody loses it who is in the team
		await prisma.teamKeyGrant.deleteMany({
			where: { granteeId: adam.id },
		});
		for (const name of ['v', 'w'])
			expect(await withdrawTeam(mia, name, 't')).toBe(204);
		expect(await vaultOf('v')).toMatchObject({
			keyStale: true,
			exposedAt: null,
		});
		expect(await vaultOf('w')).toMatchObject({ keyStale: false });
	});

	it('and an approval at the same moment', async () => {
		const { request } = await askForHelp(mia);
		await markOrgKey();
		const body = await orgBody(adam, {
			recoveries: [{ memberId: mia.id, keyId: 1, wrap: wrap() }],
		});
		expect(
			await queued(
				{ id: org },
				() => renewOrg(adam, body),
				() => approve(olga, request)
			)
		).toEqual([204, '409 RC-GONE']);
		expect(await membershipKeyOf(mia)).toMatchObject({ userKeyId: 1 });
		await markOrgKey();
		const next = await orgBody(adam, {
			recoveries: [{ memberId: mia.id, keyId: 1, wrap: wrap() }],
		});
		const [now] = await requestsFor(olga);
		expect(
			await queued(
				{ id: org },
				() => approve(olga, now!),
				() => renewOrg(adam, next)
			)
		).toEqual([204, 204]);
		expect(await membershipKeyOf(mia)).toMatchObject({
			userKeyId: 2,
			recoveryOrgKeyId: 3,
		});
	});
});

describe('at the same moment as an approval', () => {
	let request: Asked;
	beforeEach(async () => {
		({ request } = await askForHelp(mia));
	});
	const reset = (who: Member) =>
		result(call('DELETE', 'keys/me', who.headers));
	const active = async () =>
		(await prisma.userKeys.findUnique({ where: { userId: mia.userId } }))
			?.keyId;
	/// Runs both while the keys of `mia` are locked, in this order.
	async function atKeys<T>(...requests: (() => Promise<T>)[]) {
		const answers: Promise<T>[] = [];
		await prisma.$transaction(
			async (tx) => {
				await tx.$queryRaw`SELECT userId FROM UserKeys
					WHERE userId = ${mia.userId} FOR UPDATE`;
				for (const one of requests) {
					answers.push(one());
					await blocked(answers.length);
				}
			},
			{ isolationLevel: 'ReadCommitted', timeout: 20_000 }
		);
		return Promise.all(answers);
	}

	it('another admin approves: one does it', async () => {
		expect(
			await atKeys(
				() => approve(olga, request),
				() => approve(adam, request)
			)
		).toEqual([204, '404 NF']);
		expect(await active()).toBe(2);
		expect(await prisma.inactiveKeys.count()).toBe(1);
		expect(await logOf(org, 'recovery.approve')).toHaveLength(1);
	});

	it('the request is deleted by the daily job', async () => {
		const answer = await prisma.$transaction(
			async (tx) => {
				await tx.recoveryRequest.delete({ where: { id: request.id } });
				const waiting = approve(olga, request);
				await blocked(1);
				return { waiting };
			},
			{ isolationLevel: 'ReadCommitted', timeout: 20_000 }
		);
		expect(await answer.waiting).toBe('404 NF');
		expect(await active()).toBe(1);
	});

	it('the member resets the account', async () => {
		expect(
			await atKeys(
				() => reset(mia),
				() => approve(olga, request)
			)
		).toEqual([204, '404 NF']);
		expect(await active()).toBeUndefined();
		expect(await prisma.membershipKey.count()).toBe(2);
	});

	it('the member resets it right after', async () => {
		expect(
			await atKeys(
				() => approve(olga, request),
				() => reset(mia)
			)
		).toEqual([204, 204]);
		expect(await active()).toBeUndefined();
		expect(await prisma.inactiveKeys.count()).toBe(0);
	});

	it('the member sends another record, or cancels', async () => {
		const { record: next } = await newRecord();
		expect(
			await atKeys(
				() => putNext(mia, next),
				() => approve(olga, request)
			)
		).toEqual([204, '404 NF']);
		expect(await active()).toBe(1);
		await ask(mia);
		const [again] = await requestsFor(olga);
		expect(
			await atKeys(
				() => dropNext(mia),
				() => approve(olga, again!)
			)
		).toEqual([204, '404 NF']);
		expect(await active()).toBe(1);
	});

	it('a device makes a vault with the old key', async () => {
		expect(
			await atKeys<unknown>(
				() => approve(olga, request),
				() => codes(mia, vault('late'))
			)
		).toEqual([204, ['S-SL']]);
	});

	it('the member is removed', async () => {
		expect(
			await queued(
				{ id: org },
				() => removeMember(adam, mia),
				() => approve(olga, request)
			)
		).toEqual([204, '404 NF']);
		expect(await active()).toBe(1);
		expect(await prisma.member.count()).toBe(2);
	});

	it('the admin becomes a member', async () => {
		expect(
			await queued(
				{ id: org },
				() => setRole(olga, adam, 'member'),
				() => approve(adam, request)
			)
		).toEqual([204, '403 A-NATR']);
		expect(await active()).toBe(1);
	});

	it('the policy is switched off', async () => {
		expect(
			await queued(
				{ id: org },
				() => setPolicy(olga, { recovery: false }),
				() => approve(adam, request)
			)
		).toEqual([204, '404 NF']);
		expect(await active()).toBe(1);
	});

	it('two people approve each other, without a deadlock', async () => {
		// A third one makes the two able to approve while they wait themselves
		const deadlocks = async () => {
			const [row] = await prisma.$queryRaw<{ Value: string }[]>`
				SHOW GLOBAL STATUS LIKE 'Innodb_deadlocks'`;
			return Number(row?.Value);
		};
		await prisma.recoveryRequest.deleteMany();
		await prisma.inactiveKeys.deleteMany();
		for (const who of [olga, adam]) {
			await putWrap(who);
			await putNext(who, (await newRecord()).record);
			await ask(who);
		}
		const [ofAdam] = await requestsFor(olga);
		const [ofOlga] = await requestsFor(adam);
		const before = await deadlocks();
		const answers = await Promise.all([
			approve(olga, ofAdam!),
			approve(adam, ofOlga!),
			removeMember(olga, mia),
		]);
		// The first approval ends the proof of the other one
		expect(answers.slice(0, 2).sort()).toEqual([204, '403 K-PR']);
		expect(await deadlocks()).toBe(before);
	});

	it('waits for the person before the organisation', async () => {
		await whileLocked('User', mia.userId, async (tx) => {
			const waiting = approve(olga, request);
			await blocked(1);
			// Free: a removal would take it now
			await tx.$queryRaw`
				SELECT id FROM Organization WHERE id = ${org} FOR UPDATE`;
			return { waiting };
		}).then(async ({ waiting }) => expect(await waiting).toBe(204));
	});
});

describe('with real keys', () => {
	const PASSWORD = 'new master password';

	/// Somebody whose account, private vault and memberships can be opened.
	interface Real {
		who: User & { name: string };
		password: string;
		key: UserKey;
		keyId: number;
	}
	async function newPerson(name: string): Promise<Real> {
		const password = `password of ${name}`;
		const {
			id: accountId,
			record,
			userKey: key,
		} = await createAccount(password);
		const { id: vaultId, record: sealed } = await createVault(
			accountId,
			key,
			`private ${name}`
		);
		const headers = bearerOf(await signUp(`${name}@example.com`));
		const vaults = [{ id: vaultId, key: sealed.key, name: sealed.name }];
		const body = { accountId, record, vaults };
		expect(await result(call('POST', 'keys/me', headers, body))).toBe(201);
		const { id: userId } = await prisma.user.findUniqueOrThrow({
			where: { email: `${name}@example.com` },
		});
		await prove(headers, key);
		const who = { headers, userId, accountId, epochs: {}, name };
		return { who, password, key, keyId: 1 };
	}

	/// A membership with a key made here.
	interface Joined {
		member: Member;
		key: KeyPair;
	}
	async function enter(person: Real, to: string, role = 'member') {
		const { who } = person;
		const { id: memberId } = await prisma.member.create({
			data: { organizationId: to, userId: who.userId, role },
		});
		const { record, key } = await createMembershipKey(
			who.userId,
			to,
			person.key
		);
		const path = `orgs/${to}/membership-key`;
		expect(await result(call('PUT', path, who.headers, record))).toBe(204);
		const member = {
			...who,
			org: to,
			id: memberId,
			key: key.publicKey,
		};
		return { member, key } satisfies Joined;
	}

	/// A new organisation of one owner with an org key and both policies.
	async function found(name: string) {
		const orgId = await newOrg(name);
		const person = await newPerson(`owner${name.toLowerCase()}`);
		const owner = await enter(person, orgId, 'owner');
		const orgKey = await createOrgKey();
		const { member, key } = owner;
		const sealed = await wrapOrgKey(
			orgId,
			1,
			member.id,
			orgKey,
			key,
			key.publicKey
		);
		const body = {
			publicKey: orgKey.publicKey,
			from: key.publicKey,
			wrap: sealed,
		};
		const path = `orgs/${orgId}/keys`;
		expect(await result(call('PUT', path, member.headers, body))).toBe(204);
		expect(await setPolicy(member, { recovery: true })).toBe(204);
		return { orgId, person, owner, orgKey };
	}
	type Org = Awaited<ReturnType<typeof found>>;

	async function storeWrap({ member, key }: Joined, at: Org) {
		const sealed = await wrapRecovery(
			at.orgId,
			1,
			member.id,
			1,
			key,
			at.orgKey.publicKey
		);
		expect(await putWrap(member, { wrap: sealed })).toBe(204);
	}

	/// The vault `v` of the organisation, with an entry, shared with these members.
	async function share(at: Org, ...others: Joined[]) {
		const { member, key } = at.owner;
		const shared = await createSharedVault('shared');
		const grantFor = async (
			type: string,
			to: string,
			recipient: string
		) => ({
			granteeType: type,
			granteeId: to,
			keyId: 1,
			keyVersion: 1,
			from: key.publicKey,
			wrap: await wrapVaultKey(shared.id, 1, shared.raw, key, recipient),
			...(type === 'member' && { proof: proof() }),
		});
		const own = await grantFor('member', member.id, key.publicKey);
		const body = {
			id: shared.id,
			name: shared.name,
			grants: [
				{ ...own, right: 'manage' },
				await grantFor('org', at.orgId, at.orgKey.publicKey),
			],
		};
		const path = `orgs/${at.orgId}/vaults`;
		expect(await result(call('POST', path, member.headers, body))).toBe(
			201
		);
		for (const other of others) {
			const grant = await grantFor(
				'member',
				other.member.id,
				other.key.publicKey
			);
			expect(
				await result(
					call('POST', `vaults/${shared.id}/grants`, member.headers, {
						...grant,
						right: 'write',
					})
				)
			).toBe(204);
		}
		return shared.id;
	}

	/// Signs in without any secret, makes a new record and asks at these places.
	async function loseAll(person: Real, ...at: Joined[]) {
		const { who } = person;
		const headers = bearerOf(await signIn(`${who.name}@example.com`));
		who.headers = headers;
		for (const { member } of at) member.headers = headers;
		const keyId = person.keyId + 1;
		const next = await createAccount(PASSWORD, keyId, who.accountId);
		expect(await putNext(who, next.record)).toBe(204);
		for (const { member } of at) await ask(member);
		return next.record.publicKey;
	}

	/// What the owner does, after comparing `publicKey` with the person.
	async function help(at: Org, to: Joined, publicKey: string) {
		const { member } = at.owner;
		const [request] = await requestsFor(member);
		expect(request!.publicKey).toBe(publicKey);
		const opened = await openRecovery(
			at.orgId,
			request!.orgKeyId,
			request!.memberId,
			request!.membershipKeyId,
			request!.wrap,
			at.orgKey,
			to.key.publicKey
		);
		const released = await releaseMembershipKey(
			to.member.userId,
			at.orgId,
			request!.membershipKeyId,
			opened,
			at.orgKey,
			request!.publicKey
		);
		expect(await approve(member, request!, { wrap: released })).toBe(204);
	}

	/// Unlocks with the new password, only from what the sync has.
	async function unlock(person: Real) {
		const { who } = person;
		const { keys } = await syncOf(who);
		const { keyId } = keys!.record;
		const key = await openAccount(
			keys!.accountId,
			keys!.record as unknown as AccountRecord,
			'password',
			PASSWORD,
			keyId
		);
		Object.assign(person, { key: key!, keyId });
		await prove(who.headers, key!);
	}

	/// Opens the released membership key and seals it to the person again.
	async function takeBack(person: Real, at: Joined) {
		const { org: orgId } = at.member;
		const dto = (await orgIn(at.member)).key!;
		const { userId, headers } = person.who;
		const key = await openReleased(
			userId,
			orgId,
			dto.keyId,
			dto.wrap,
			person.key,
			dto.from!,
			dto.publicKey
		);
		const own = await wrapMembershipKey(
			userId,
			orgId,
			dto.keyId,
			key,
			person.key
		);
		const path = `orgs/${orgId}/membership-key/mine`;
		expect(await result(call('PUT', path, headers, own))).toBe(204);
		return openOwn(person, at);
	}
	async function openOwn(person: Real, at: Joined) {
		const { key } = await orgIn(at.member);
		expect(key).not.toHaveProperty('from');
		const { userId } = person.who;
		return openMembershipKey(userId, at.member.org, key!, person.key);
	}

	async function writeInto(person: Real, vaultId: string, by: KeyPair) {
		const { vaults } = await syncOf(person.who);
		const { key, epoch, shared } = vaults.find((v) => v.id === vaultId)!;
		const { from, version } = shared!;
		const opened = await openVaultKey(vaultId, { from, key, version }, by);
		const itemId = randomId();
		const content = {
			type: 'note',
			parentId: null,
			createdAt: 1,
			content: `by ${person.who.name}`,
		} as const;
		const sealed = await sealItem(vaultId, opened.key, itemId, content);
		person.who.epochs[vaultId] = epoch;
		const change = { kind: 'item', id: itemId, revision: 0, t: null };
		expect(await codes(person.who, { ...change, ...sealed })).toEqual([
			'ok',
		]);
		const stored = await prisma.item.findUniqueOrThrow({
			where: { id: itemId },
		});
		const { k, d } = stored;
		const row = { v: vaultId, k: k!, d: d! };
		expect(await openItem(itemId, row, opened.key)).toMatchObject(content);
	}

	it('gives back one organisation, and the rest with the old password', async () => {
		const a = await found('A');
		const mia = await newPerson('mia2');
		const { password } = mia;
		const inA = await enter(mia, a.orgId);
		await storeWrap(inA, a);
		const vaultId = await share(a, inA);

		await help(a, inA, await loseAll(mia, inA));
		await unlock(mia);
		await writeInto(mia, vaultId, await takeBack(mia, inA));

		// The private vault is there, and closed until the old password is back
		const { keys, vaults } = await syncOf(mia.who);
		const closed = vaults.find((v) => v.sealed)!;
		const sealed = keys!.sealed![0]!;
		const { accountId } = mia.who;
		await expect(
			openVault(closed.id, { ...closed, account: accountId }, mia.key)
		).rejects.toThrow();
		const old = await openAccount(
			accountId,
			sealed.record as unknown as AccountRecord,
			'password',
			password,
			sealed.keyId
		);
		await prove(mia.who.headers, old!, sealed.keyId);
		const { raw } = await openVaultKey(
			closed.id,
			{ from: old!.publicKey, key: closed.key, version: 1 },
			old!
		);
		const key = await wrapVaultKey(
			closed.id,
			1,
			raw,
			mia.key,
			mia.key.publicKey
		);
		const body = {
			keyId: sealed.keyId,
			vaults: [{ id: closed.id, key }],
			memberships: [],
		};
		expect(await restore(mia.who, body)).toBe(200);
		const [open] = (await syncOf(mia.who)).vaults.filter((v) => !v.shared);
		expect(
			await openVault(open!.id, { ...open!, account: accountId }, mia.key)
		).toMatchObject({ name: 'private mia2' });
	});

	it('gives back two organisations, one after the other', async () => {
		const a = await found('A');
		const b = await found('B');
		const mia = await newPerson('mia2');
		const inA = await enter(mia, a.orgId);
		const inB = await enter(mia, b.orgId);
		await storeWrap(inA, a);
		await storeWrap(inB, b);
		const vaultA = await share(a, inA);
		const vaultB = await share(b, inB);

		const publicKey = await loseAll(mia, inA, inB);
		await help(a, inA, publicKey);
		await unlock(mia);
		await writeInto(mia, vaultA, await takeBack(mia, inA));
		expect((await orgIn(inB.member)).key).toMatchObject({ userKeyId: 1 });
		await help(b, inB, publicKey);
		await writeInto(mia, vaultB, await takeBack(mia, inB));
	});

	it('leaves a former admin nothing after the renewals', async () => {
		const a = await found('A');
		const { member: owner } = a.owner;
		const mia = await newPerson('mia2');
		const inA = await enter(mia, a.orgId);
		await storeWrap(a.owner, a);
		await storeWrap(inA, a);
		const ada = await newPerson('ada');
		const asAdmin = await enter(ada, a.orgId, 'admin');
		const [forAda] = (
			await call('GET', `orgs/${a.orgId}/key-requests`, owner.headers)
		).json<{ id: string }[]>();
		const given = {
			keyId: 1,
			from: owner.key,
			wrap: await wrapOrgKey(
				a.orgId,
				1,
				asAdmin.member.id,
				a.orgKey,
				a.owner.key,
				asAdmin.key.publicKey
			),
		};
		const fulfill = `key-requests/${forAda!.id}/fulfill`;
		expect(await result(call('POST', fulfill, owner.headers, given))).toBe(
			204
		);
		// What she keeps: the org key, and so every membership key
		const kept = await openOrgKey(
			a.orgId,
			1,
			asAdmin.member.id,
			given.wrap,
			asAdmin.key,
			owner.key,
			a.orgKey.publicKey
		);
		expect(await removeMember(owner, asAdmin.member)).toBe(204);

		/// A new membership key, made from what the server asks for.
		const renewMember = async (person: Real, joined: Joined) => {
			const { member, key: old } = joined;
			const path = `orgs/${a.orgId}/membership-key/renew`;
			for (const found of (
				await call('GET', `orgs/${a.orgId}/vouches`, member.headers)
			).json<{ id: string }[]>())
				await call(
					'DELETE',
					`orgs/${a.orgId}/vouches/${found.id}`,
					member.headers
				);
			const set = (await call('GET', path, member.headers)).json<{
				keyId: number;
				org: { keyId: number } | null;
				vouches: {
					memberId: string;
					keyId: number;
					publicKey: string;
				}[];
			}>();
			const { record, key } = await createMembershipKey(
				member.userId,
				a.orgId,
				person.key,
				set.keyId
			);
			const from = key.publicKey;
			const body = {
				...record,
				pinsRevision: 0,
				pins: wrap(),
				...(set.org && {
					org: {
						keyId: set.org.keyId,
						from,
						wrap: await wrapOrgKey(
							a.orgId,
							set.org.keyId,
							member.id,
							a.orgKey,
							key,
							from
						),
					},
				}),
				teams: [],
				vaults: [],
				vouches: await Promise.all(
					set.vouches.map(async ({ memberId, keyId, publicKey }) => ({
						memberId,
						keyId,
						wrap: await vouch(
							a.orgId,
							member.id,
							set.keyId,
							from,
							old,
							{ memberId, publicKey }
						),
					}))
				),
			};
			expect(await result(call('POST', path, member.headers, body))).toBe(
				204
			);
			Object.assign(joined, { key });
			member.key = from;
		};
		expect((await orgIn(owner)).key).toMatchObject({ stale: true });
		expect((await orgIn(inA.member)).key).toMatchObject({ stale: true });
		await renewMember(a.person, a.owner);

		// Mia is offline: her wrap of the old key goes on, for the new org key
		const next = await createOrgKey();
		const path = `orgs/${a.orgId}/keys/renew`;
		const set = (await call('GET', path, owner.headers)).json<{
			keyId: number;
			recoveries: {
				memberId: string;
				keyId: number;
				publicKey: string;
				wrap: string;
			}[];
		}>();
		const sealed = await wrapOrgKey(
			a.orgId,
			2,
			owner.id,
			next,
			a.owner.key,
			owner.key
		);
		const body = {
			keyId: 2,
			publicKey: next.publicKey,
			grants: [
				{ memberId: owner.id, keyId: 2, from: owner.key, wrap: sealed },
			],
			teams: [],
			vaults: [],
			vouches: [{ memberId: inA.member.id, keyId: 1, wrap: wrap(48) }],
			recoveries: await Promise.all(
				set.recoveries.map(async (one) => {
					const { memberId, keyId, publicKey } = one;
					const opened = await openRecovery(
						a.orgId,
						1,
						memberId,
						keyId,
						one.wrap,
						a.orgKey,
						publicKey
					);
					const again = await wrapRecovery(
						a.orgId,
						2,
						memberId,
						keyId,
						opened,
						next.publicKey
					);
					return { memberId, keyId, wrap: again };
				})
			),
		};
		expect(body.recoveries).toMatchObject([{ memberId: inA.member.id }]);
		expect(await result(call('POST', path, owner.headers, body))).toBe(204);
		const carried = await membershipKeyOf(inA.member);
		const open = (wrapped: string, orgKeyId: number, by: KeyPair) =>
			openRecovery(
				a.orgId,
				orgKeyId,
				inA.member.id,
				carried.keyId,
				wrapped,
				by,
				carried.publicKey
			);
		await open(carried.recoveryWrap!, 2, next);
		await expect(open(carried.recoveryWrap!, 2, kept)).rejects.toThrow();

		// And then her own: the old one, which Ada could open, is worth nothing
		await renewMember(mia, inA);
		const fresh = await wrapRecovery(
			a.orgId,
			2,
			inA.member.id,
			2,
			inA.key,
			next.publicKey
		);
		expect(await putWrap(inA.member, { wrap: fresh })).toBe(204);
		const stored = await membershipKeyOf(inA.member);
		for (const orgKeyId of [1, 2])
			await expect(
				openRecovery(
					a.orgId,
					orgKeyId,
					inA.member.id,
					2,
					stored.recoveryWrap!,
					kept,
					stored.publicKey
				)
			).rejects.toThrow();
		expect((await orgIn(inA.member)).key).toMatchObject({ stale: false });
	});
});

it('needs a session everywhere', async () => {
	const some = randomId();
	for (const [method, path] of [
		['PUT', 'keys/me/next'],
		['DELETE', 'keys/me/next'],
		['POST', 'keys/me/restore'],
		['PUT', `orgs/${org}/membership-key/recovery`],
		['PUT', `orgs/${org}/membership-key/mine`],
		['DELETE', `orgs/${org}/membership-key`],
		['POST', `orgs/${org}/recovery-requests`],
		['GET', `orgs/${org}/recovery-requests`],
		['POST', `recovery-requests/${some}/approve`],
		['DELETE', `recovery-requests/${some}`],
	] as const)
		expect([path, await result(call(method, path))]).toEqual([
			path,
			'401 A-UA',
		]);
	expect(await dropRequest(olga, some)).toBe('404 NF');
});
