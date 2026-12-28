import { describe, expect, it, vi } from 'vitest';
import {
	ApiError,
	createApi,
	Unreachable,
	isKeyRequests,
	isKnownRequest,
	isMembers,
	isVouches,
	type Change,
	type SyncRequest,
} from '../src/index.ts';
import type { BookmarkContent } from '@wirelock/core';
import type { Fetch } from '../src/http.ts';
import { ACCOUNT_ID, accountRecord, id, seal, vaultRecord } from './device.ts';

const VAULT = id('vault');
const EPOCH = id('epoch');
const known: SyncRequest = {
	accountId: ACCOUNT_ID,
	keys: 0,
	vaults: { [VAULT]: { seq: 0, epoch: EPOCH } },
};
const { key, name } = vaultRecord('vault');
const content = { title: 'x' } as BookmarkContent;
const { k, d } = seal(id('item'), VAULT, { key, name }, content);
const item = { id: id('item'), v: VAULT, k, d, t: null, revision: 1 };
const vault = {
	...{ id: VAULT, key, name, revision: 1, seq: 2 },
	...{ epoch: EPOCH, items: [item], full: true },
};
const keys = { accountId: ACCOUNT_ID, record: accountRecord, revision: 1 };
const answer = {
	...{ keys, vaults: [vault], deletedVaults: [], unknownVaults: [] },
	more: false,
};
const from = accountRecord.publicKey;
const shared = {
	...{ org: 'o', right: 'write', via: 'member', from, version: 1 },
	stale: false,
};
const inOrg = { ...item, kv: 1, editedAt: 5 };
const orgVault = { ...vault, items: [inOrg], shared };
const wrap = `wl1.x25519a-hkdf-a256gcm.${'A'.repeat(43)}.${'0'.repeat(16)}.${'A'.repeat(86)}`;
const memberKey = { keyId: 1, publicKey: from, wrap, stale: false };
const team = {
	...{ id: id('team'), name: 'T', members: [id('member')] },
	...{ key: null, own: null, org: null },
};
const org = {
	...{ id: 'o', name: 'O', role: 'owner', memberId: id('member') },
	...{ resting: false, key: memberKey, pinsRevision: 0 },
};

const apiWith = (fetch: Fetch, token: string | null = 'secret') =>
	createApi('https://sync.example.com', async () => token, fetch);
const answering = (body: unknown, init?: ResponseInit) =>
	apiWith(async () => Response.json(body, init));

describe('a request', () => {
	it('goes to the given server only, without cookies or redirects', async () => {
		const fetch = vi.fn<Fetch>(async () => Response.json(answer));
		expect(await apiWith(fetch).sync(known)).toEqual(answer);
		const [url, init] = fetch.mock.calls[0]!;
		expect(url).toBe('https://sync.example.com/api/v1/sync');
		expect(init).toMatchObject({
			method: 'POST',
			credentials: 'omit',
			redirect: 'error',
			headers: {
				authorization: 'Bearer secret',
				'content-type': 'application/json',
			},
		});
		expect(JSON.parse(init.body as string)).toEqual(known);
	});

	it('has no header without a token', async () => {
		const fetch = vi.fn<Fetch>(async () => Response.json(answer));
		await apiWith(fetch, null).sync(known);
		expect(fetch.mock.calls[0]![1].headers).not.toHaveProperty(
			'authorization'
		);
	});
});

describe('errors', () => {
	it('have the code and status of the server', async () => {
		const error: unknown = await answering(
			{ code: 'RL', message: 'x' },
			{ status: 429, headers: { 'retry-after': '12' } }
		)
			.sync(known)
			.catch((error: unknown) => error);
		expect(error).toBeInstanceOf(ApiError);
		expect(error).toMatchObject({
			code: 'RL',
			status: 429,
			retryAfter: 12,
		});
	});

	it('name the vaults or teams which they are about', async () => {
		const ids = async (answer: object) =>
			answering(answer, { status: 409 })
				.sync(known)
				.catch((error: ApiError) => error.ids);
		expect(await ids({ code: 'O-LM', vaultIds: ['a'] })).toEqual(['a']);
		expect(await ids({ code: 'T-LK', teamIds: ['b'] })).toEqual(['b']);
		expect(await ids({ code: 'O-LK' })).toEqual([]);
		expect(await ids({ code: 'O-LM', vaultIds: [1, 'a'] })).toEqual(['a']);
		expect(await ids({ code: 'O-LM', vaultIds: 'a' })).toEqual([]);
	});

	it.each([502, 503, 504])('%i is no answer of the server', async (status) =>
		expect(
			answering({ code: 'x' }, { status }).sync(known)
		).rejects.toThrow(Unreachable)
	);

	it('no answer, or half of one', async () => {
		const offline = apiWith(() => Promise.reject(new TypeError('offline')));
		await expect(offline.sync(known)).rejects.toThrow(Unreachable);
		const half = new ReadableStream({
			start: (stream) => {
				stream.enqueue(new TextEncoder().encode('{'));
				stream.error(new Error('reset'));
			},
		});
		const broken = apiWith(async () => new Response(half));
		await expect(broken.sync(known)).rejects.toThrow(Unreachable);
	});

	it('another page behind the address', async () => {
		const page = (status: number) =>
			apiWith(async () => new Response('<html>', { status })).sync(known);
		for (const status of [200, 404])
			await expect(page(status)).rejects.toMatchObject({
				code: 'invalid',
				status,
			});
	});
});

// The server is not trusted
describe('the form of an answer', () => {
	it('may leave out the key of a shared vault, which is closed', async () => {
		const closed = { ...answer, vaults: [{ ...orgVault, key: '' }] };
		expect(await answering(closed).sync(known)).toEqual(closed);
	});

	it.each<[string, unknown]>([
		['nothing', null],
		['no vaults', { ...answer, vaults: undefined }],
		['more is missing', { ...answer, more: undefined }],
		['reset is not true', { ...answer, reset: 'no' }],
		['keys without a record', { ...answer, keys: { ...keys, record: {} } }],
		[
			'another kind of key',
			{
				...answer,
				keys: { ...keys, record: { ...accountRecord, keyId: 0 } },
			},
		],
		...Object.entries({
			'an empty salt': { salt: '' },
			'no data': { data: '' },
			'another length of the key': { data: d },
			'too little memory': { kdf: { m: 1024, t: 3, p: 1 } },
			'too much memory': { kdf: { m: 2 ** 30, t: 3, p: 1 } },
			'no rounds': { kdf: { m: 65536, t: 0, p: 1 } },
		}).flatMap(([what, wrong]) =>
			(['password', 'recovery'] as const).map(
				(kind): [string, unknown] => {
					const wrap = { ...accountRecord[kind], ...wrong };
					const record = { ...accountRecord, [kind]: wrap };
					return [
						`${what}, ${kind}`,
						{ ...answer, keys: { ...keys, record } },
					];
				}
			)
		),
		...Object.entries({ publicKey: 'x', pending: d }).map(
			([part, wrong]): [string, unknown] => [
				part,
				{
					...answer,
					keys: {
						...keys,
						record: { ...accountRecord, [part]: wrong },
					},
				},
			]
		),
		['a vault key', { ...answer, vaults: [{ ...vault, key: name }] }],
		[
			'a private vault without its key',
			{ ...answer, vaults: [{ ...vault, key: '' }] },
		],
		['a vault name', { ...answer, vaults: [{ ...vault, name: '' }] }],
		[
			'a vault nobody asked for is not full',
			{
				...answer,
				vaults: [{ ...vault, id: id('b'), items: [], full: false }],
			},
		],
		[
			'another epoch, but not full',
			{
				...answer,
				vaults: [{ ...vault, epoch: id('other'), full: false }],
			},
		],
		[
			'more without entries',
			{ ...answer, vaults: [{ ...vault, items: [] }], more: true },
		],
		['an id', { ...answer, vaults: [{ ...vault, id: '__proto__' }] }],
		['a revision', { ...answer, vaults: [{ ...vault, revision: -1 }] }],
		['seq', { ...answer, vaults: [{ ...vault, seq: 1.5 }] }],
		['epoch', { ...answer, vaults: [{ ...vault, epoch: '' }] }],
		...[
			{ ...item, k: null },
			{ ...item, d: 1 },
			{ ...item, t: 'now' },
			{ ...item, id: 'x' },
			{ ...item, k: '', d: '' },
			{ ...item, k: `${k}=` },
			{ ...item, d: key },
			{ ...item, k: `${k!.slice(0, -20)}${'A'.repeat(4096)}` },
			{ ...item, d: d!.replace('wl1', 'wl2') },
			{ ...item, d: `wl1.a256gcm.${'0'.repeat(16)}.AAAA` },
			{ ...item, d: `${d!.slice(0, -20)}${'A'.repeat(1024 * 1024)}` },
			{ ...item, v: id('another') },
		].map((wrong, i): [string, unknown] => [
			`entry ${i}`,
			{ ...answer, vaults: [{ ...vault, items: [wrong] }] },
		]),
		...Object.entries({
			'an org vault without `shared`': { shared: undefined },
			'an unknown right': { shared: { ...shared, right: 'own' } },
			'no version': { shared: { ...shared, version: 0 } },
			'a team without its id': { shared: { ...shared, via: 'team' } },
			'a sender that is no key': { shared: { ...shared, from: 'x' } },
			'an entry without `kv`': { items: [item] },
			'an entry with `kv` 0': { items: [{ ...inOrg, kv: 0 }] },
		}).map(([what, wrong]): [string, unknown] => [
			what,
			{ ...answer, vaults: [{ ...orgVault, ...wrong }] },
		]),
		...Object.entries({
			'an unknown role': { role: 'guest' },
			// Reserved for the key of the organisation
			'`org` as a member': { memberId: 'org' },
			'a member of a team': {
				teamsRevision: 'x',
				teams: [{ ...team, members: ['org'] }],
			},
			'a membership key': { key: { ...memberKey, publicKey: '' } },
			'pins of a revision that was not named': { pinsRevision: 7 },
			'teams that were not named': { teamsRevision: 'x' },
		}).map(([what, wrong]): [string, unknown] => [
			`organisation: ${what}`,
			{ ...answer, orgs: [{ ...org, ...wrong }] },
		]),
		['lostVaults is no list', { ...answer, lostVaults: null }],
		['orgs is no list', { ...answer, orgs: {} }],
		['recovery', { ...answer, recovery: { next: 1, requests: [] } }],
		[
			'a vault nobody asked for is lost',
			{ ...answer, vaults: [], lostVaults: [id('another')] },
		],
		[
			'a vault nobody asked for is deleted',
			{ ...answer, vaults: [], deletedVaults: [id('another')] },
		],
		[
			'a vault nobody asked for is unknown',
			{ ...answer, vaults: [], unknownVaults: [id('another')] },
		],
	])('is refused: %s', (_, body) =>
		expect(answering(body).sync(known)).rejects.toMatchObject({
			code: 'invalid',
		})
	);

	it('is refused: reset without an account', () =>
		expect(
			answering({ ...answer, reset: true }).sync({ keys: 0, vaults: {} })
		).rejects.toMatchObject({ code: 'invalid' }));

	it('may have more than this version knows', async () => {
		const more = { ...answer, later: 1 };
		expect(await answering(more).sync(known)).toEqual(more);
	});

	it('may have vaults of organisations and an account after a recovery', async () => {
		const record = { ...accountRecord, keyId: 2 };
		const sealed = [{ keyId: 1, record: accountRecord }];
		const full = {
			...answer,
			keys: { ...keys, record, sealed },
			vaults: [orgVault],
			orgs: [{ ...org, teamsRevision: 'x', teams: [team] }],
			lostVaults: [],
			recovery: { next: null, requests: [] },
		};
		expect(await answering(full).sync(known)).toEqual(full);
		const named = { ...known, pins: { o: 7 }, teams: { o: 'x' } };
		const same = { ...org, pinsRevision: 7, teamsRevision: 'x' };
		const without = { ...answer, orgs: [same] };
		expect(await answering(without).sync(named)).toEqual(without);
	});

	const change: Change = { kind: 'deleteItem', id: item.id, revision: 1 };
	const ok = { id: item.id, ok: true, revision: 2 };
	const refused = { id: item.id, ok: false, code: 'S-CF' };

	it.each<[string, unknown[]]>([
		['too few', []],
		['too many', [ok, ok]],
		['for another change', [{ ...ok, id: id('another') }]],
		['an unknown code', [{ ...refused, code: 'X' }]],
		['no revision', [{ ...ok, revision: undefined }]],
		[
			'another entry as the current one',
			[{ ...refused, current: { ...item, id: id('another') } }],
		],
	])('of changes is refused: %s', (_, results) =>
		expect(
			answering({ results }).changes({ epochs: {}, changes: [change] })
		).rejects.toMatchObject({ code: 'invalid' })
	);

	it('of a new vault needs its epoch', async () => {
		const parts = { revision: 0, key: key, name: name };
		const changes: Change[] = [{ kind: 'vault', id: item.id, ...parts }];
		const request = { epochs: {}, changes };
		await expect(
			answering({ results: [ok] }).changes(request)
		).rejects.toMatchObject({ code: 'invalid' });
		const results = [{ ...ok, epoch: EPOCH }];
		expect(await answering({ results }).changes(request)).toEqual(results);
	});

	it('of changes is taken with the current entry', async () => {
		const results = [{ ...refused, current: item }];
		const request = { epochs: {}, changes: [change] };
		expect(await answering({ results }).changes(request)).toEqual(results);
	});
});

describe('the lists of an organisation', () => {
	const member = {
		...{ id: id('member'), userId: 'u', name: '', email: 'a@example.com' },
		...{ role: 'member', resting: false, ending: false },
		key: { keyId: 1, publicKey: from },
	};

	it('have members with an id which is no reserved word', () => {
		expect(isMembers([member, { ...member, key: null }])).toBe(true);
		for (const wrong of [
			{ id: 'org' },
			{ role: 'boss' },
			{ key: { keyId: 0, publicKey: from } },
			{ key: { keyId: 1, publicKey: 'short' } },
		])
			expect(isMembers([{ ...member, ...wrong }])).toBe(false);
	});

	it('have vouches for members and the organisation', () => {
		const vouch = { id: 'v', subject: 'org', keyId: 2, from, wrap };
		expect(isVouches([vouch, { ...vouch, subject: member.id }])).toBe(true);
		expect(isVouches([{ ...vouch, subject: 'team' }])).toBe(false);
		expect(isVouches([{ ...vouch, wrap: name }])).toBe(false);
	});

	it('have requests, also of a kind which is not known yet', () => {
		const to = { id: 'r', keyId: 1, publicKey: from };
		const known = {
			...to,
			kind: 'vault_org',
			vaultId: VAULT,
			keyVersion: 1,
		};
		const later = { id: 's', kind: 'later' };
		expect(isKeyRequests([known, later])).toBe(true);
		expect([known, later].map(isKnownRequest)).toEqual([true, false]);
		expect(isKeyRequests([{ ...known, keyVersion: 0 }])).toBe(false);
		expect(isKeyRequests([{ ...to, kind: 'team_key' }])).toBe(false);
	});
});
