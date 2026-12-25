import { describe, expect, it, vi } from 'vitest';
import {
	ApiError,
	createApi,
	Unreachable,
	type Change,
	type SyncRequest,
} from '../src/index.ts';
import type { Fetch } from '../src/http.ts';
import { ACCOUNT_ID, accountRecord, id } from './device.ts';

const VAULT = id('vault');
const EPOCH = id('epoch');
const known: SyncRequest = {
	keys: 0,
	vaults: { [VAULT]: { seq: 0, epoch: EPOCH } },
};
const item = {
	...{ id: id('item'), v: VAULT, k: 'k', d: 'd', t: null, revision: 1 },
};
const vault = {
	...{ id: VAULT, key: 'key', name: 'name', revision: 1, seq: 2 },
	...{ epoch: EPOCH, items: [item], full: true },
};
const keys = { accountId: ACCOUNT_ID, record: accountRecord, revision: 1 };
const answer = {
	...{ keys, vaults: [vault], deletedVaults: [], unknownVaults: [] },
	more: false,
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
				keys: { ...keys, record: { ...accountRecord, keyId: 2 } },
			},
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
			{ ...item, v: id('another') },
		].map((wrong, i): [string, unknown] => [
			`entry ${i}`,
			{ ...answer, vaults: [{ ...vault, items: [wrong] }] },
		]),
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

	it('may have more than this version knows', async () => {
		const more = { ...answer, later: 1 };
		expect(await answering(more).sync(known)).toEqual(more);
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
		const parts = { revision: 0, key: 'key', name: 'name' };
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
