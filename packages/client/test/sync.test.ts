import type { BookmarkContent } from '@wirelock/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT, ITEM, VAULT } from '../src/draft.ts';
import { same } from '../src/settle.ts';
import {
	createApi,
	Unreachable,
	syncOnce,
	writeMerge,
	type Change,
	type ChangesRequest,
	type SyncRequest,
	type SyncResult,
} from '../src/index.ts';
import {
	ACCOUNT_ID,
	accountRecord,
	contentOf,
	Device,
	id,
	nameOf,
	seal,
	vaultKey,
	vaultRecord,
} from './device.ts';
import type { StoredRecord } from '../src/types.ts';
import { FakeServer, newEpoch } from './fakeServer.ts';

const A = id('vault-a');
const B = id('vault-b');
const ACCOUNT_KEY = ACCOUNT + ACCOUNT_ID;

let server: FakeServer;

interface Request {
	path: string;
	body: unknown;
	// What the server says to it
	send: () => Response | Promise<Response>;
}

class Phone extends Device {
	requests: Omit<Request, 'send'>[] = [];
	// Stands between the device and the server
	network: (request: Request) => Response | Promise<Response> = (request) =>
		request.send();

	api = createApi(
		'https://sync.example.com',
		async () => 'token',
		async (url, init) => {
			const path = url.split('/api/v1/')[1]!;
			const body = JSON.parse(init.body as string) as unknown;
			this.requests.push({ path, body });
			return this.network({
				path,
				body,
				send: () => server.fetch(url, init),
			});
		}
	);

	constructor() {
		super();
		this.records.set(ACCOUNT_KEY, accountRecord as object);
	}

	sync = (): Promise<SyncResult> => syncOnce(this.api, this);

	// The changes of each request
	get sent(): Change[][] {
		return this.requests
			.filter(({ path }) => path === 'changes')
			.map(({ body }) => (body as ChangesRequest).changes);
	}

	create(name: string, by: Partial<BookmarkContent> = {}, v = A): void {
		const content = {
			type: 'bookmark',
			title: name,
			url: 'https://example.com',
			parentId: null,
			createdAt: 1,
			...by,
		} as BookmarkContent;
		this.put(name, content, v);
	}

	put(name: string, content: BookmarkContent, v: string, t?: number): void {
		const vault = this.vault(v)!;
		this.save(ITEM + id(name), seal(id(name), v, vault, content, t));
	}

	edit(name: string, title: string): void {
		const { v, t, content } = this.open(id(name))!;
		this.put(name, { ...(content as BookmarkContent), title }, v, t!);
	}

	move(name: string, v: string): void {
		const { content } = this.open(id(name))!;
		this.put(name, content as BookmarkContent, v);
	}

	trash(name: string, t = 5): void {
		this.save(ITEM + id(name), { ...this.item(name), t });
	}

	restore(name: string): void {
		const record = { ...this.item(name) };
		delete record.t;
		this.save(ITEM + id(name), record);
	}

	remove = (name: string) => this.save(ITEM + id(name), null);

	removeVault(v: string): void {
		for (const item of this.list(ITEM))
			if (this.records.get(ITEM + item)!.v === v)
				this.save(ITEM + item, null);
		this.save(VAULT + v, null);
	}

	title = (name: string): string | undefined =>
		(this.open(id(name))?.content as BookmarkContent | undefined)?.title;
}

const note = (title: string) => ({ title }) as BookmarkContent;

const titleOnServer = (name: string): string | undefined => {
	const item = server.data.items.get(id(name));
	return item?.d
		? (contentOf(item.d) as BookmarkContent).title
		: item && 'tombstone';
};
const revisionOf = (name: string) => server.data.items.get(id(name))!.revision;

// For the next request with changes: nobody hears of it, or of its answer
function lose(phone: Phone, what: 'request' | 'answer') {
	let request: Request | undefined;
	phone.network = async (next) => {
		if (next.path === 'sync' || request) return next.send();
		request = next;
		if (what === 'answer') await next.send();
		throw new TypeError('offline');
	};
	return { arrive: () => request!.send() };
}

const refuse = (phone: Phone, status: number, code: string) => {
	phone.network = ({ path, send }) =>
		path === 'changes' ? Response.json({ code }, { status }) : send();
};

const online = (phone: Phone) => {
	phone.network = ({ send }) => send();
};

beforeEach(() => {
	server = new FakeServer();
	server.data.keys = {
		accountId: ACCOUNT_ID,
		record: accountRecord,
		revision: 1,
	};
	for (const vault of [A, B]) {
		const { key, name } = vaultRecord(vault);
		const state = { revision: 1, seq: 1, epoch: newEpoch() };
		server.data.vaults.set(vault, { id: vault, key, name, ...state });
	}
});

async function phones<N extends number>(count: N, ...names: string[]) {
	const all = Array.from({ length: count }, () => new Phone());
	await all[0]!.sync();
	for (const name of names) all[0]!.create(name);
	for (const phone of all) await phone.sync();
	for (const phone of all) phone.requests = [];
	return all as [Phone, Phone, Phone];
}

describe('the order of requests', () => {
	it('fetches first, then sends vaults before entries, 200 at a time', async () => {
		const [phone] = await phones(1);
		const vault = id('new');
		phone.save(VAULT + vault, vaultRecord('new'));
		for (let i = 0; i < 401; i++) phone.create(`item${i}`, {}, vault);

		const result = await phone.sync();

		expect(phone.requests[0]!.path).toBe('sync');
		expect(
			phone.sent.map((changes) => [changes[0]!.kind, changes.length])
		).toEqual([
			['vault', 1],
			['item', 200],
			['item', 200],
			['item', 1],
		]);
		expect(result).toMatchObject({ pushed: 402, toMerge: [] });
		expect(phone.marks.size).toBe(0);
		expect(server.data.items.size).toBe(401);
	});

	it('keeps a request below the limit of the server', async () => {
		const [phone] = await phones(1);
		const note = 'x'.repeat(700_000);
		for (let i = 0; i < 5; i++) phone.create(`item${i}`, { note });
		await phone.sync();
		expect(phone.sent.map((changes) => changes.length)).toEqual([3, 2]);
	});

	// Rule 12
	it('does not send an entry the server would refuse the request for', async () => {
		const [phone] = await phones(1);
		phone.create('large', { note: 'x'.repeat(1_000_000) });
		phone.create('small');
		const { refused, pushed } = await phone.sync();
		expect([...refused]).toEqual([[ITEM + id('large'), 'V-IP']]);
		expect(pushed).toBe(1);
		expect(phone.mark('large')).toMatchObject({ base: null });
	});

	// Rule 8
	it('knows the epoch of a vault it has created, and fetches it from 0', async () => {
		const [phone] = await phones(1);
		const vault = id('new');
		phone.save(VAULT + vault, vaultRecord('new'));
		await phone.sync();
		const { epoch } = server.data.vaults.get(vault)!;
		expect(phone.vaults.get(vault)).toEqual({ seq: 0, epoch });
		phone.requests = [];
		await phone.sync();
		const { vaults } = phone.requests[0]!.body as SyncRequest;
		expect(vaults[vault]).toEqual({ seq: 0, epoch });
	});

	it('names each record at most once per request', async () => {
		const [phone] = await phones(1, 'x', 'y');
		phone.edit('x', 'one');
		phone.edit('x', 'two');
		phone.trash('y');
		phone.remove('y');
		await phone.sync();
		const ids = phone.sent[0]!.map((change) => change.id);
		expect(ids.sort()).toEqual([id('x'), id('y')]);
	});
});

describe('keys and account', () => {
	// Rule 1
	it('does nothing after the account was deleted on purpose', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'mine');
		server.data.keys = null;
		server.data.vaults.clear();
		server.data.items.clear();
		server.data.resets.add(ACCOUNT_ID);
		const before = await phone.read();
		const result = await phone.sync();
		expect(result).toMatchObject({ reset: true, pulled: 0, pushed: 0 });
		expect(result.keys).toBeUndefined();
		expect(await phone.read()).toEqual(before);
		expect(phone.requests).toHaveLength(1);
	});

	it.each([
		['missing', null],
		[
			'other',
			{ accountId: id('else'), record: accountRecord, revision: 9 },
		],
		[
			'other',
			{
				accountId: ACCOUNT_ID,
				record: { ...accountRecord, publicKey: 'A'.repeat(43) },
				revision: 9,
			},
		],
	] as const)('changes nothing if the keys are %s', async (keys, data) => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'mine');
		server.data.keys = data;
		const before = await phone.read();
		expect((await phone.sync()).keys).toBe(keys);
		expect(await phone.read()).toEqual(before);
		expect(phone.sent).toEqual([]);
	});

	// Rule 14
	it('keeps its own keys if those of the server are older, and says so', async () => {
		const [phone] = await phones(1);
		const mine = { ...accountRecord, pending: 'mine' };
		phone.records.set(ACCOUNT_KEY, mine as object);
		phone.revisions.set(ACCOUNT_KEY, 7);
		phone.create('x');
		expect(await phone.sync()).toMatchObject({ keys: 'older', pushed: 1 });
		expect(phone.records.get(ACCOUNT_KEY)).toEqual(mine);
		expect(phone.revisions.get(ACCOUNT_KEY)).toBe(7);
	});

	it('takes newer keys, but not over unsent ones', async () => {
		const [phone, other] = await phones(2);
		const record = { ...accountRecord, pending: vaultKey('new') };
		server.data.keys = { accountId: ACCOUNT_ID, record, revision: 5 };
		expect((await phone.sync()).keys).toBeUndefined();
		expect(phone.records.get(ACCOUNT_KEY)).toEqual(record);
		expect(phone.revisions.get(ACCOUNT_KEY)).toBe(5);

		other.save(ACCOUNT_KEY, { ...accountRecord, pending: 'x' } as object);
		const before = other.records.get(ACCOUNT_KEY);
		expect((await other.sync()).keys).toBe('waiting');
		expect(other.records.get(ACCOUNT_KEY)).toEqual(before);
		expect(other.sent).toEqual([]);
	});

	it('writes nothing for an account which was signed out meanwhile', async () => {
		const [phone, other] = await phones(2, 'x');
		other.edit('x', 'theirs');
		await other.sync();
		phone.network = ({ send }) => {
			phone.records.clear();
			return send();
		};
		await expect(phone.sync()).rejects.toThrow('another account');
		expect(phone.records.size).toBe(0);
	});
});

describe('errors', () => {
	it('stops at 401 and changes nothing', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'mine');
		const before = await phone.read();
		phone.network = () => Response.json({ code: 'A-UA' }, { status: 401 });
		const error = { name: 'ApiError', code: 'A-UA', status: 401 };
		await expect(phone.sync()).rejects.toMatchObject(error);
		expect(await phone.read()).toEqual(before);
		// Only when sending
		refuse(phone, 401, 'A-UA');
		await expect(phone.sync()).rejects.toMatchObject(error);
		expect((await phone.read()).marks).toEqual(before.marks);
	});

	// Rule 13
	it('keeps the queue at 429 and says how long to wait', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'mine');
		phone.network = ({ path, send }) =>
			path === 'sync'
				? send()
				: Response.json(
						{ code: 'RL' },
						{ status: 429, headers: { 'retry-after': '30' } }
					);
		await expect(phone.sync()).rejects.toMatchObject({ retryAfter: 30 });
		expect(phone.mark('x')).not.toHaveProperty('sent');
		online(phone);
		expect((await phone.sync()).pushed).toBe(1);
	});

	it('takes back what the server has refused as a whole', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'mine');
		refuse(phone, 409, 'S-CF');
		await expect(phone.sync()).rejects.toMatchObject({ code: 'S-CF' });
		expect(phone.mark('x')).not.toHaveProperty('sent');
	});

	it('does not know after 500 whether something was written', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'mine');
		refuse(phone, 500, 'IE');
		await expect(phone.sync()).rejects.toMatchObject({ status: 500 });
		expect(phone.mark('x')!.sent).toEqual(phone.item('x'));
	});

	it('changes nothing after an answer in the wrong form', async () => {
		const [phone, other] = await phones(2, 'x');
		other.edit('x', 'theirs');
		await other.sync();
		const before = await phone.read();
		phone.network = async ({ send }) => {
			const answer = (await (await send()).json()) as {
				vaults: { items: { d: unknown }[] }[];
			};
			answer.vaults[0]!.items[0]!.d = 5;
			return Response.json(answer);
		};
		await expect(phone.sync()).rejects.toMatchObject({ code: 'invalid' });
		expect(await phone.read()).toEqual(before);
	});
});

describe('fetching', () => {
	// Rule 2
	it('writes nothing of a pass which was interrupted', async () => {
		const [phone, other] = await phones(2);
		for (let i = 0; i < 5; i++) other.create(`item${i}`);
		await other.sync();
		server.pageSize = 2;
		const before = await phone.read();
		let calls = 0;
		phone.network = ({ send }) => {
			if (++calls === 2) throw new TypeError('offline');
			return send();
		};
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		expect(await phone.read()).toEqual(before);
		online(phone);
		expect((await phone.sync()).pulled).toBe(5);
	});

	it('forgets entries of a vault which is deleted between two pages', async () => {
		const [phone, other] = await phones(2);
		for (let i = 0; i < 3; i++) other.create(`item${i}`);
		await other.sync();
		server.pageSize = 2;
		let calls = 0;
		phone.network = async ({ send }) => {
			if (++calls === 2) {
				other.removeVault(A);
				server.pageSize = 100;
				await other.sync();
				server.pageSize = 2;
			}
			return send();
		};
		const { lostVaults } = await phone.sync();
		expect(lostVaults).toEqual([]);
		expect(phone.list(ITEM)).toEqual([]);
		expect(phone.vault(A)).toBeUndefined();
	});

	it('knows of a restore also from a vault deleted between two pages', async () => {
		const [phone, other] = await phones(2, 'x', 'y', 'z');
		other.removeVault(B);
		await other.sync();
		await phone.sync();
		server.restore(server.snapshot());
		await other.sync();
		server.pageSize = 2;
		let calls = 0;
		phone.network = async ({ send }) => {
			if (++calls === 2) {
				server.pageSize = 100;
				other.removeVault(A);
				await other.sync();
			}
			return send();
		};
		// Whoever deleted it may never have seen what is in it here
		expect((await phone.sync()).lostVaults).toEqual([A]);
		expect(phone.list(ITEM)).toHaveLength(3);
	});

	// Rule 24
	it('ends if the server never does', async () => {
		const [phone] = await phones(1, 'x');
		const before = await phone.read();
		let seq = 1_000;
		const endless =
			(items: object[]) =>
			async ({ send }: Request) => {
				const answer = (await (await send()).json()) as object;
				const { key, name } = phone.vault(A)!;
				const { epoch } = phone.vaults.get(A)!;
				const vault = { id: A, key, name, revision: 1, epoch };
				return Response.json({
					...answer,
					vaults: [{ ...vault, seq: seq++, items, full: false }],
					more: true,
				});
			};
		phone.network = endless([]);
		await expect(phone.sync()).rejects.toMatchObject({ code: 'invalid' });
		expect(phone.requests).toHaveLength(1);
		const { k, d } = phone.item('x')!;
		const item = { id: id('x'), v: A, k, d, t: null, revision: 1 };
		phone.network = endless([item]);
		await expect(phone.sync()).rejects.toMatchObject({ code: 'invalid' });
		expect(await phone.read()).toEqual(before);
	});

	it('goes on if the server is restored twice meanwhile', async () => {
		const [phone, other] = await phones(2);
		for (let i = 0; i < 5; i++) other.create(`item${i}`);
		await other.sync();
		server.pageSize = 2;
		let calls = 0;
		phone.network = ({ send }) => {
			if (++calls === 2 || calls === 4) server.restore(server.snapshot());
			return send();
		};
		await phone.sync();
		expect(phone.list(ITEM)).toHaveLength(5);
	});

	it('counts only what looks different now', async () => {
		const [phone, other] = await phones(2, 'x', 'y');
		// The same on both devices
		phone.trash('x');
		other.trash('x');
		other.edit('y', 'theirs');
		await other.sync();
		expect((await phone.sync()).pulled).toBe(1);
		expect(phone.marks.size).toBe(0);
	});

	// Rule 2: `full` only says so on the first page
	it('decides what the server lacks after the last page', async () => {
		const names = ['one', 'two', 'three', 'four', 'five'];
		const [phone] = await phones(1, ...names);
		phone.move('five', B);
		await phone.sync();
		server.restore(server.snapshot());
		server.pageSize = 1;
		phone.requests = [];
		expect(await phone.sync()).toMatchObject({ pushed: 0, toMerge: [] });
		expect(phone.sent).toEqual([]);
		expect(phone.list(ITEM)).toHaveLength(5);
	});

	it('sends what is missing even after many pages', async () => {
		const [phone] = await phones(1, 'one', 'two', 'three');
		const old = server.snapshot();
		phone.create('new');
		await phone.sync();
		server.restore(old);
		server.pageSize = 1;
		await phone.sync();
		expect(titleOnServer('new')).toBe('new');
	});

	// Rule 2: an entry can be in another vault there
	it('finds an entry of a restored server in another vault', async () => {
		server.seconds = 10;
		const [phone] = await phones(1, 'x');
		const old = server.snapshot();
		phone.move('x', B);
		await phone.sync();
		server.restore(old);
		const { toMerge } = await phone.sync();
		expect(toMerge).toEqual([]);
		// Not as a new one
		expect(phone.sent.at(-1)).toMatchObject([{ revision: 10, v: B }]);
		expect(phone.marks.size).toBe(0);
	});

	it('starts again if the server is restored between two pages', async () => {
		const [phone, other] = await phones(2);
		for (let i = 0; i < 5; i++) other.create(`item${i}`);
		await other.sync();
		const old = server.snapshot();
		server.pageSize = 2;
		let calls = 0;
		phone.network = ({ send }) => {
			if (++calls === 2) server.restore(old);
			return send();
		};
		await phone.sync();
		expect(phone.list(ITEM)).toHaveLength(5);
		expect(phone.vaults.get(A)!.epoch).toBe(
			server.data.vaults.get(A)!.epoch
		);
	});

	// Rule 5
	it('takes the state of the server even with a lower revision', async () => {
		const [phone, other] = await phones(2, 'x');
		other.edit('x', 'two');
		await other.sync();
		await phone.sync();
		// Purged after a long time, tombstone included, and sent again
		server.data.items.delete(id('x'));
		const vault = server.data.vaults.get(A)!;
		const content = { title: 'again' } as BookmarkContent;
		const { k, d } = seal(id('x'), A, phone.vault(A)!, content);
		server.data.items.set(id('x'), {
			...{ id: id('x'), v: A, k: k!, d: d!, t: null },
			...{ revision: 1, seq: ++vault.seq, moved: false },
		});
		await phone.sync();
		expect(phone.title('x')).toBe('again');
		expect(phone.revisions.get(ITEM + id('x'))).toBe(1);
	});

	// Rule 5
	it('applies a tombstone by id, whatever vault the entry is in', async () => {
		const [phone, other] = await phones(2, 'x');
		other.move('x', B);
		await other.sync();
		other.remove('x');
		await other.sync();
		await phone.sync();
		expect(phone.records.has(ITEM + id('x'))).toBe(false);
		expect(phone.revisions.has(ITEM + id('x'))).toBe(false);
	});

	// Rule 9
	it('sends everything again for a vault the server does not know', async () => {
		const [phone] = await phones(1, 'x');
		server.data.vaults.delete(A);
		server.data.items.clear();
		await phone.sync();
		expect(phone.sent.map(([change]) => change)).toMatchObject([
			{ kind: 'vault', id: A, revision: 0 },
			{ kind: 'item', id: id('x'), revision: 0 },
		]);
		expect(titleOnServer('x')).toBe('x');
	});
});

describe('changes on two devices', () => {
	// Never overwritten, and the server's state is not delivered twice
	it('keeps both states of an entry for the merge', async () => {
		const [phone, other] = await phones(2, 'x');
		other.edit('x', 'theirs');
		await other.sync();
		phone.edit('x', 'mine');
		const { toMerge, pushed } = await phone.sync();
		expect(toMerge).toEqual([ITEM + id('x')]);
		expect(pushed).toBe(0);
		expect(phone.title('x')).toBe('mine');
		const mark = phone.mark('x')!;
		expect(mark.theirs).toEqual({ record: other.item('x'), revision: 2 });
		// Nothing of it is sent before it is merged, and it is reported again
		phone.edit('x', 'mine too');
		phone.requests = [];
		expect((await phone.sync()).toMerge).toEqual([ITEM + id('x')]);
		expect(phone.sent).toEqual([]);
		expect(phone.mark('x')).toEqual(mark);
	});

	it('holds the latest state if the other one writes on', async () => {
		const [phone, other] = await phones(2, 'x');
		phone.edit('x', 'mine');
		for (const title of ['two', 'three']) {
			other.edit('x', title);
			await other.sync();
			await phone.sync();
			expect(phone.mark('x')!.theirs!.record).toEqual(other.item('x'));
		}
	});

	// Rule 15 b
	it.each([true, false])(
		'merges after S-CF, with `current`: %s',
		async (withCurrent) => {
			const [phone, other] = await phones(2, 'w', 'x');
			phone.edit('w', 'mine');
			phone.edit('x', 'mine');
			server.withCurrent = withCurrent;
			let done = false;
			phone.network = async ({ path, send }) => {
				if (path === 'changes' && !done) {
					done = true;
					other.edit('w', 'theirs');
					other.edit('x', 'theirs');
					await other.sync();
				}
				return send();
			};
			const { toMerge } = await phone.sync();
			expect(toMerge.sort()).toEqual([ITEM + id('w'), ITEM + id('x')]);
			expect(phone.mark('x')).not.toHaveProperty('sent');
			expect(titleOnServer('x')).toBe('theirs');
		}
	);

	it('stores nothing from S-CF into a vault it has just removed', async () => {
		const [phone, other] = await phones(2, 'x');
		phone.edit('x', 'mine');
		let calls = 0;
		phone.network = async ({ path, send }) => {
			if (path === 'sync' && calls++) throw new TypeError('offline');
			if (path === 'changes') {
				other.edit('x', 'theirs');
				await other.sync();
				phone.removeVault(A);
			}
			return send();
		};
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		expect(phone.list(ITEM)).toEqual([]);
		phone.network = ({ send }) => send();
		expect((await phone.sync()).toConfirm).toEqual([A]);
		expect(phone.title('x')).toBe('theirs');
	});

	it('has the state from S-CF stored before the next pull', async () => {
		const [phone, other] = await phones(2, 'x');
		phone.edit('x', 'mine');
		let calls = 0;
		phone.network = async ({ path, send }) => {
			if (path === 'sync' && calls++) throw new TypeError('offline');
			if (path === 'changes') {
				other.edit('x', 'theirs');
				await other.sync();
			}
			return send();
		};
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		expect(phone.mark('x')!.theirs!.record).toEqual(other.item('x'));
	});

	it('merges vault names, and keeps the vault usable meanwhile', async () => {
		const [phone, other] = await phones(2);
		const { key } = phone.vault(A)!;
		phone.save(VAULT + A, vaultRecord('mine', key));
		other.save(VAULT + A, vaultRecord('theirs', key));
		await other.sync();
		phone.create('x');
		expect(await phone.sync()).toMatchObject({
			toMerge: [VAULT + A],
			pushed: 1,
		});
		expect(nameOf(phone.vault(A)!)).toBe('mine');
	});

	it('does not mark what is again as the server has it', async () => {
		const [phone] = await phones(1, 'x');
		phone.trash('x');
		phone.restore('x');
		expect(await phone.sync()).toMatchObject({ pushed: 0 });
		expect(phone.sent).toEqual([]);
		expect(phone.marks.size).toBe(0);
	});
});

// E4: changing beats deleting
describe('deleting against changing', () => {
	it('brings a deleted entry back which another device has changed', async () => {
		const [phone, other] = await phones(2, 'x', 'y');
		phone.remove('x');
		phone.trash('y');
		other.edit('x', 'new');
		other.edit('y', 'new');
		await other.sync();
		expect((await phone.sync()).toMerge).toEqual([]);
		await other.sync();
		for (const device of [phone, other]) {
			expect(device.title('x')).toBe('new');
			expect(device.title('y')).toBe('new');
			expect(device.item('y')!.t ?? null).toBe(null);
		}
	});

	it('brings an entry back which another device has deleted', async () => {
		const [phone, other] = await phones(2, 'x', 'y');
		other.remove('x');
		other.trash('y');
		await other.sync();
		phone.edit('x', 'new');
		phone.edit('y', 'new');
		expect((await phone.sync()).toMerge).toEqual([]);
		await other.sync();
		for (const device of [phone, other]) {
			expect(device.title('x')).toBe('new');
			expect(device.title('y')).toBe('new');
			expect(device.item('y')!.t ?? null).toBe(null);
		}
	});

	it('does not remove for good what another device has restored', async () => {
		const [phone, other] = await phones(2, 'x');
		phone.trash('x');
		await phone.sync();
		await other.sync();
		other.restore('x');
		await other.sync();
		phone.remove('x');
		await phone.sync();
		expect(phone.title('x')).toBe('x');
		expect(phone.item('x')!.t ?? null).toBe(null);
	});

	// Rule 21
	it('accepts a tombstone for an entry it has only put into the trash', async () => {
		const [phone, other] = await phones(2, 'x');
		other.remove('x');
		await other.sync();
		phone.trash('x');
		expect(await phone.sync()).toMatchObject({ pushed: 0, toMerge: [] });
		expect(phone.records.has(ITEM + id('x'))).toBe(false);
		expect(phone.marks.size).toBe(0);
		expect(titleOnServer('x')).toBe('tombstone');
	});

	it('keeps an entry in the trash that was changed before', async () => {
		const [phone, other] = await phones(2, 'x');
		other.remove('x');
		await other.sync();
		phone.edit('x', 'new');
		phone.trash('x');
		await phone.sync();
		expect(phone.title('x')).toBe('new');
		expect(titleOnServer('x')).toBe('new');
	});

	it('is done if both have deleted it', async () => {
		const [phone, other] = await phones(2, 'x', 'y');
		for (const device of [phone, other]) {
			device.remove('x');
			device.trash('y', device === phone ? 5 : 7);
			await device.sync();
		}
		expect(other.records.has(ITEM + id('x'))).toBe(false);
		expect(other.item('y')!.t).toBe(5);
		expect(other.marks.size).toBe(0);
	});

	// Rule 9
	it('takes NF for a removal as done', async () => {
		const [phone] = await phones(1, 'x');
		phone.remove('x');
		phone.network = ({ path, send }) => {
			if (path === 'changes') server.data.items.delete(id('x'));
			return send();
		};
		expect((await phone.sync()).pushed).toBe(1);
		expect(phone.marks.size).toBe(0);
		expect(phone.records.has(ITEM + id('x'))).toBe(false);
	});

	// Rule 9
	it('sends an entry again as a new one after NF', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'new');
		let done = false;
		phone.network = ({ path, send }) => {
			if (path === 'changes' && !done) {
				done = true;
				server.data.items.delete(id('x'));
			}
			return send();
		};
		await phone.sync();
		expect(titleOnServer('x')).toBe('new');
		expect(phone.marks.size).toBe(0);
	});
});

// Rule 15
describe('the mark of a record', () => {
	it('has `sent` stored before the request leaves', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'one');
		phone.network = ({ path, send }) => {
			if (path === 'changes')
				expect(phone.mark('x')!.sent).toEqual(phone.item('x'));
			return send();
		};
		await phone.sync();
		expect.assertions(1);
	});

	it('is dropped with ok, and the revision kept (a)', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'one');
		await phone.sync();
		expect(phone.marks.size).toBe(0);
		expect(phone.revisions.get(ITEM + id('x'))).toBe(2);
	});

	// Review Focus 2
	it('keeps what was changed while it was sent (a)', async () => {
		const [phone, other] = await phones(2, 'x', 'y', 'z');
		phone.edit('x', 'one');
		phone.edit('y', 'one');
		phone.remove('z');
		let one: unknown;
		phone.network = ({ path, send }) => {
			if (path === 'changes' && !one) {
				one = phone.item('x');
				phone.edit('x', 'two');
				phone.remove('y');
				phone.create('z', { title: 'again' });
			} else if (path === 'changes')
				expect(phone.mark('x')).toMatchObject({
					revision: 2,
					base: one,
				});
			return send();
		};
		await phone.sync();
		expect(phone.sent).toHaveLength(2);
		expect(phone.marks.size).toBe(0);
		await other.sync();
		expect(other.title('x')).toBe('two');
		expect(other.item('y')).toBeUndefined();
		expect(other.title('z')).toBe('again');
	});

	it('stays after a refusal, without `sent` (b)', async () => {
		const [phone] = await phones(1, 'x');
		phone.create('new');
		server.maxItems = 1;
		const { refused, pushed } = await phone.sync();
		expect([...refused]).toEqual([[ITEM + id('new'), 'S-FL']]);
		expect(pushed).toBe(0);
		expect(phone.mark('new')).toEqual({ revision: 0, base: null });
		expect(phone.title('new')).toBe('new');
		server.maxItems = 2;
		expect((await phone.sync()).pushed).toBe(1);
	});

	it('keeps `sent` after a refusal if an earlier request may still arrive (b)', async () => {
		const [phone] = await phones(1, 'x');
		phone.create('new');
		const { arrive } = lose(phone, 'request');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		server.maxItems = 1;
		const { sent } = phone.mark('new')!;
		expect(sent).toBeTruthy();
		phone.edit('new', 'later');
		expect((await phone.sync()).refused.size).toBe(1);
		expect(phone.mark('new')!.sent).toEqual(sent);
		server.maxItems = 2;
		await arrive();
		await phone.sync();
		await phone.sync();
		expect(titleOnServer('new')).toBe('later');
		expect(phone.marks.size).toBe(0);
	});

	// Review Focus 1
	it('is confirmed by the next pull if only the answer was lost (c)', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'one');
		lose(phone, 'answer');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		const sent = phone.mark('x')!.sent!;
		phone.edit('x', 'two');
		phone.requests = [];
		expect((await phone.sync()).toMerge).toEqual([]);
		// Based on what arrived, not sent once more
		expect(sent).not.toEqual(phone.item('x'));
		expect(phone.sent.flat()).toMatchObject([{ revision: 2 }]);
		expect(titleOnServer('x')).toBe('two');
		expect(phone.marks.size).toBe(0);
	});

	// The next two look the same to the device, so the live state wins in both
	it('is not confirmed by the same content in the trash after a restore (c)', async () => {
		const [phone, other] = await phones(2, 'x');
		const backup = server.snapshot();
		phone.edit('x', 'newer');
		phone.trash('x');
		await phone.sync();
		await other.sync();
		server.restore(backup);
		phone.restore('x');
		lose(phone, 'request');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		// Still has it in the trash, and the server has only the older one
		await other.sync();
		expect(server.data.items.get(id('x'))).toMatchObject({
			d: phone.item('x')!.d,
			t: 5,
		});
		await phone.sync();
		await other.sync();
		for (const device of [phone, other]) {
			expect(device.title('x')).toBe('newer');
			expect(device.item('x')!.t ?? null).toBe(null);
			expect(device.marks.size).toBe(0);
		}
		expect(server.data.items.get(id('x'))!.t).toBe(null);
	});

	it('takes an entry out of the trash again after a lost answer (c)', async () => {
		const [phone, other] = await phones(2, 'x');
		phone.edit('x', 'one');
		lose(phone, 'answer');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		await other.sync();
		other.trash('x');
		await other.sync();
		expect(await phone.sync()).toMatchObject({ toMerge: [], pushed: 1 });
		expect(phone.item('x')!.t ?? null).toBe(null);
		expect(server.data.items.get(id('x'))!.t).toBe(null);
		expect(phone.marks.size).toBe(0);
	});

	it.each([
		['edited', (phone: Phone) => phone.edit('x', 'two'), 'two', 'two'],
		[
			'removed',
			(phone: Phone) => phone.remove('x'),
			undefined,
			'tombstone',
		],
	])(
		'needs no merge if it was %s after that (c)',
		async (_, act, title, there) => {
			const [phone, other] = await phones(2, 'x');
			phone.edit('x', 'one');
			lose(phone, 'answer');
			await expect(phone.sync()).rejects.toThrow(Unreachable);
			act(phone);
			await other.sync();
			other.trash('x');
			await other.sync();
			expect((await phone.sync()).toMerge).toEqual([]);
			expect(phone.title('x')).toBe(title);
			expect(titleOnServer('x')).toBe(there);
			expect(phone.item('x')?.t ?? null).toBe(null);
			expect(phone.marks.size).toBe(0);
		}
	);

	it('sends the same once more before anything newer (c)', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'one');
		phone.create('new');
		const { arrive } = lose(phone, 'request');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		const [first] = phone.sent;
		phone.edit('x', 'two');
		phone.edit('new', 'two');
		phone.requests = [];
		await phone.sync();
		expect(phone.sent[0]).toEqual(first);
		await phone.sync();
		// The first one comes at last
		await arrive();
		expect(titleOnServer('x')).toBe('two');
		expect(titleOnServer('new')).toBe('two');
		expect(phone.marks.size).toBe(0);
	});

	it('does so even if the pull brings the state before it (c)', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'one');
		phone.network = (next) => {
			if (next.path === 'sync') return next.send();
			phone.edit('x', 'two');
			lose(phone, 'request');
			return next.send();
		};
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		const lost = phone.sent.at(-1);
		phone.edit('x', 'three');
		phone.requests = [];
		await phone.sync();
		expect(phone.sent[0]).toEqual(lost);
		await phone.sync();
		expect(titleOnServer('x')).toBe('three');
	});

	it('keeps the mark of a change that was undone since (c)', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'one');
		const one = phone.item('x')!;
		let late: ReturnType<typeof lose> | undefined;
		phone.network = (next) => {
			if (next.path === 'sync') return next.send();
			phone.edit('x', 'two');
			late = lose(phone, 'request');
			return next.send();
		};
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		phone.save(ITEM + id('x'), one);
		await phone.sync();
		await late!.arrive();
		await phone.sync();
		expect(titleOnServer('x')).toBe('one');
		expect(phone.marks.size).toBe(0);
	});

	it('sends a new vault the same way again (c)', async () => {
		const [phone] = await phones(1);
		const vault = id('new');
		const { key, ...record } = vaultRecord('one');
		phone.save(VAULT + vault, { key, ...record });
		const { arrive } = lose(phone, 'request');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		const [first] = phone.sent;
		phone.save(VAULT + vault, vaultRecord('two', key));
		phone.requests = [];
		await phone.sync();
		expect(phone.sent[0]).toEqual(first);
		await arrive();
		const { name } = server.data.vaults.get(vault)!;
		expect(nameOf({ name: name! })).toBe('two');
		expect(phone.marks.size).toBe(0);
	});

	it('does not lose a newer change to a late request (c)', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'one');
		const { arrive } = lose(phone, 'request');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		phone.edit('x', 'two');
		// Between the pull and the repetition
		let done = false;
		phone.network = async ({ path, send }) => {
			if (path === 'changes' && !done) {
				done = true;
				await arrive();
			}
			return send();
		};
		await phone.sync();
		await phone.sync();
		expect(revisionOf('x')).toBe(3);
		expect(titleOnServer('x')).toBe('two');
	});

	it('is merged with `sent` if another device wrote (c)', async () => {
		const [phone, other] = await phones(2, 'x');
		phone.edit('x', 'one');
		lose(phone, 'answer');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		const { sent } = phone.mark('x')!;
		await other.sync();
		other.edit('x', 'theirs');
		await other.sync();
		expect((await phone.sync()).toMerge).toEqual([ITEM + id('x')]);
		expect(phone.mark('x')).toMatchObject({
			sent,
			theirs: { record: other.item('x'), revision: 3 },
		});
	});

	// Rule 15 c and d: another device undid it
	it('does not take the content of `base` at a higher revision for `base` (d)', async () => {
		const [phone, other] = await phones(2, 'x');
		phone.trash('x');
		lose(phone, 'answer');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		await other.sync();
		other.restore('x');
		await other.sync();
		phone.requests = [];
		await phone.sync();
		expect(phone.sent).toEqual([]);
		expect(phone.item('x')!.t ?? null).toBe(null);
		expect(phone.marks.size).toBe(0);
	});

	it('compares regardless of the order of fields, `t` null as absent (e)', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'one');
		lose(phone, 'answer');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		const mark = phone.mark('x')!;
		const { v, k, d } = mark.sent!;
		phone.marks.set(ITEM + id('x'), {
			...mark,
			sent: { d, t: null, k, v },
		});
		phone.requests = [];
		expect(await phone.sync()).toMatchObject({ toMerge: [], pushed: 0 });
		expect(phone.sent).toEqual([]);
		expect(phone.marks.size).toBe(0);
	});

	it('leaves no revision behind after a removal (e)', async () => {
		const [phone] = await phones(1, 'x');
		phone.remove('x');
		await phone.sync();
		expect(phone.marks.size).toBe(0);
		expect(phone.records.has(ITEM + id('x'))).toBe(false);
		expect(phone.revisions.has(ITEM + id('x'))).toBe(false);
	});
});

// Review Focus 3, E13
describe('after the server was restored from a backup', () => {
	it('sends what the backup does not have, before anything else', async () => {
		const [phone, other] = await phones(2);
		const old = server.snapshot();
		other.create('x');
		await other.sync();
		await phone.sync();
		server.restore(old);
		await phone.sync();
		expect(titleOnServer('x')).toBe('x');
		await other.sync();
		expect(other.title('x')).toBe('x');
		expect(other.marks.size).toBe(0);
	});

	it('notices it even if nobody renewed the epoch', async () => {
		const [phone] = await phones(1);
		const old = server.snapshot();
		phone.create('x');
		await phone.sync();
		// `seq` is only known from a pull
		await phone.sync();
		server.restore(old, false);
		await phone.sync();
		expect(titleOnServer('x')).toBe('x');
	});

	// Rule 5: the backup has less than the device, and nobody has written since
	it.each([
		['edited', (phone: Phone) => phone.edit('x', 'mine')],
		[
			'edited and in the trash',
			(phone: Phone) => {
				phone.edit('x', 'mine');
				phone.trash('x');
			},
		],
		['moved', (phone: Phone) => phone.move('x', B)],
	])('sends its state without a question (lower), %s', async (_, change) => {
		const [phone, other] = await phones(2, 'x');
		const old = server.snapshot();
		change(phone);
		await phone.sync();
		const mine = phone.item('x');
		server.restore(old);
		await other.sync();
		for (const device of [phone, other]) {
			const { toMerge, toConfirm } = await device.sync();
			expect([toMerge, toConfirm]).toEqual([[], []]);
		}
		expect(same(phone.item('x') ?? null, mine ?? null)).toBe(true);
		expect(same(other.item('x') ?? null, mine ?? null)).toBe(true);
		expect(phone.marks.size + other.marks.size).toBe(0);
	});

	// Found by the random test: the state after a restoration is that of the
	// backup, so nobody tells the others about it
	it('leaves what was only removed as the backup has it (lower)', async () => {
		const [phone, other] = await phones(2, 'x', 'y');
		const old = server.snapshot();
		phone.trash('x');
		phone.trash('y');
		await phone.sync();
		await other.sync();
		other.restore('x');
		other.restore('y');
		await other.sync();
		phone.remove('y');
		server.restore(old);
		await other.sync();
		expect((await phone.sync()).toMerge).toEqual([]);
		await other.sync();
		for (const name of ['x', 'y']) {
			expect(titleOnServer(name)).toBe(name);
			expect(server.data.items.get(id(name))!.t).toBe(null);
			expect(other.title(name)).toBe(name);
		}
	});

	it('does so too if it is not known whether that arrived (equal)', async () => {
		const [phone, other] = await phones(2, 'x', 'y');
		const old = server.snapshot();
		phone.trash('x');
		phone.edit('y', 'mine');
		lose(phone, 'answer');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		await other.sync();
		other.restore('x');
		await other.sync();
		server.restore(old);
		await other.sync();
		expect((await phone.sync()).toMerge).toEqual([]);
		expect(server.data.items.get(id('x'))!.t).toBe(null);
		expect(titleOnServer('y')).toBe('mine');
	});

	it('sends a name of a vault without a question, too (lower)', async () => {
		const [phone, other] = await phones(2);
		const old = server.snapshot();
		phone.save(VAULT + A, vaultRecord('mine', phone.vault(A)!.key));
		await phone.sync();
		server.restore(old);
		await other.sync();
		expect((await phone.sync()).toMerge).toEqual([]);
		await other.sync();
		expect(nameOf(other.vault(A)!)).toBe('mine');
	});

	it('sends what was not confirmed yet without a question (lower)', async () => {
		const [phone] = await phones(1, 'x');
		const old = server.snapshot();
		phone.edit('x', 'one');
		await phone.sync();
		phone.edit('x', 'two');
		server.restore(old);
		expect((await phone.sync()).toMerge).toEqual([]);
		expect(titleOnServer('x')).toBe('two');
	});

	it('sends a waiting change of what is there as before (equal)', async () => {
		const [phone] = await phones(1, 'x', 'y', 'z');
		phone.edit('x', 'mine');
		phone.trash('y');
		phone.save(ITEM + id('z'), null);
		server.restore(server.snapshot());
		expect((await phone.sync()).toMerge).toEqual([]);
		expect(titleOnServer('x')).toBe('mine');
		expect(server.data.items.get(id('y'))!.t).toBe(5);
		expect(titleOnServer('z')).toBe('tombstone');
	});

	it('keeps both if another device wrote since (higher)', async () => {
		const [phone, other] = await phones(2, 'x');
		const old = server.snapshot();
		phone.edit('x', 'mine');
		await phone.sync();
		server.restore(old);
		await other.sync();
		server.seconds = 100;
		other.edit('x', 'theirs');
		await other.sync();
		expect((await phone.sync()).toMerge).toEqual([ITEM + id('x')]);
		expect(phone.title('x')).toBe('mine');
		expect(phone.mark('x')).toMatchObject({
			base: null,
			theirs: { record: other.item('x'), revision: 100 },
		});
	});

	// Only within one second, or with a clock that was set back
	it('compares the content at the same revision (equal)', async () => {
		const [phone, other] = await phones(2, 'x');
		const old = server.snapshot();
		phone.edit('x', 'mine');
		await phone.sync();
		server.restore(old);
		await other.sync();
		other.edit('x', 'theirs');
		await other.sync();
		expect(revisionOf('x')).toBe(phone.revisions.get(ITEM + id('x')));
		expect((await phone.sync()).toMerge).toEqual([ITEM + id('x')]);
		expect(phone.title('x')).toBe('mine');
	});

	// One noticed it first, one has written on, one comes last
	it('loses nothing of three devices', async () => {
		const [one, two, three] = await phones(3, 'x', 'y');
		const old = server.snapshot();
		one.edit('x', 'newer');
		one.create('new');
		await one.sync();
		await three.sync();
		server.restore(old);
		server.seconds = 100;
		await two.sync();
		two.edit('x', 'written on');
		two.edit('y', 'two');
		await two.sync();
		// Whoever wrote "two" may not have known "y"
		const both = [ITEM + id('x'), ITEM + id('y')];
		expect((await three.sync()).toMerge.sort()).toEqual(both);
		expect((await one.sync()).toMerge.sort()).toEqual(both);
		expect(titleOnServer('x')).toBe('written on');
		expect(titleOnServer('new')).toBe('new');
		for (const phone of [one, three]) {
			expect(phone.title('x')).toBe('newer');
			expect(phone.mark('x')!.theirs!.record).toEqual(two.item('x'));
			expect(phone.title('y')).toBe('y');
			expect(phone.mark('y')!.theirs!.record).toEqual(two.item('y'));
		}
	});

	// Rule 4
	it('does not drop a live entry because of a tombstone', async () => {
		const [phone, other] = await phones(2, 'x', 'y');
		phone.trash('x');
		phone.trash('y');
		await phone.sync();
		await other.sync();
		const old = server.snapshot();
		other.restore('x');
		await other.sync();
		server.restore(old);
		// The daily job after the backup
		server.purge(id('x'));
		server.purge(id('y'));
		await other.sync();
		expect(titleOnServer('x')).toBe('x');
		expect(other.title('x')).toBe('x');
		// This one was in the trash here, too
		expect(other.item('y')).toBeUndefined();
	});

	// Rules 2, 10
	it('does not send entries of a vault which is deleted there', async () => {
		const [phone, other] = await phones(2, 'x');
		other.removeVault(A);
		await other.sync();
		await other.sync();
		server.restore(server.snapshot());
		// Who deleted it may not have seen what came after the backup
		expect((await phone.sync()).lostVaults).toEqual([A]);
		expect(phone.sent).toEqual([]);
		expect(phone.title('x')).toBe('x');
	});

	// Rule 15 d
	it('does not send an unresolved request again', async () => {
		const [phone, other] = await phones(2, 'x');
		const old = server.snapshot();
		phone.edit('x', 'mine');
		lose(phone, 'answer');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		server.restore(old);
		server.seconds = 100;
		await other.sync();
		other.edit('x', 'theirs');
		await other.sync();
		phone.requests = [];
		expect((await phone.sync()).toMerge).toEqual([ITEM + id('x')]);
		expect(phone.sent).toEqual([]);
		expect(phone.mark('x')).not.toHaveProperty('sent');
		expect(phone.mark('x')!.base).toBe(null);
	});

	// Its old vault is gone and the new one nobody knew: neither is renewed
	it('does not take an entry for newer because it was moved since', async () => {
		const [phone, other] = await phones(2, 'x');
		const old = server.snapshot();
		phone.edit('x', 'mine');
		await phone.sync();
		server.restore(old);
		server.seconds = 100;
		await other.sync();
		const vault = id('new');
		other.save(VAULT + vault, vaultRecord('new'));
		other.move('x', vault);
		await other.sync();
		other.removeVault(A);
		await other.sync();
		expect((await phone.sync()).toMerge).toEqual([ITEM + id('x')]);
		expect(phone.title('x')).toBe('mine');
	});

	it('refuses to write in the epoch before (S-EP)', async () => {
		const [phone] = await phones(1, 'x');
		phone.edit('x', 'mine');
		let done = false;
		phone.network = ({ path, send }) => {
			if (path === 'changes' && !done) {
				done = true;
				server.restore(server.snapshot());
			}
			return send();
		};
		expect((await phone.sync()).toMerge).toEqual([]);
		expect(titleOnServer('x')).toBe('mine');
		expect(phone.marks.size).toBe(0);
	});
});

describe('vaults', () => {
	const deletions = (phone: Phone) =>
		phone.sent.flat().filter(({ kind }) => kind === 'deleteVault');

	// Rule 7
	it('are deleted by themselves, after all moves out of them', async () => {
		const [phone, other] = await phones(2, 'x', 'y');
		phone.move('x', B);
		phone.removeVault(A);
		await phone.sync();
		const batches = phone.sent.map((all) => all.map(({ kind }) => kind));
		expect(batches).toEqual([['item'], ['deleteVault']]);
		// The last one before it was a pull
		expect(phone.requests.map(({ path }) => path).slice(0, 4)).toEqual([
			'sync',
			'changes',
			'sync',
			'changes',
		]);
		expect(phone.records.has(VAULT + A)).toBe(false);
		await other.sync();
		expect(other.vault(A)).toBeUndefined();
		expect(other.list(ITEM)).toEqual([id('x')]);
	});

	it('stay as long as a move out of them is not confirmed', async () => {
		const [phone] = await phones(1, 'x');
		phone.move('x', B);
		phone.removeVault(A);
		refuse(phone, 500, 'IE');
		await expect(phone.sync()).rejects.toMatchObject({ status: 500 });
		expect(deletions(phone)).toEqual([]);
		online(phone);
		await phone.sync();
		expect(titleOnServer('x')).toBe('x');
		expect(server.data.vaults.get(A)!.key).toBe(null);
	});

	// Rule 7
	it('are not deleted with something of another device in them', async () => {
		const [phone, other] = await phones(2, 'x', 'y');
		phone.removeVault(A);
		other.create('foreign');
		await other.sync();
		expect((await phone.sync()).toConfirm).toEqual([A]);
		expect(deletions(phone)).toEqual([]);
		expect(phone.vault(A)).toBeTruthy();
		expect(phone.list(ITEM)).toHaveLength(3);
		await phone.sync();
		expect(server.data.vaults.get(A)!.key).not.toBe(null);
		expect(phone.marks.size).toBe(0);
	});

	it('are not deleted if something arrives just before', async () => {
		const [phone, other] = await phones(2, 'x');
		phone.removeVault(A);
		phone.network = async ({ path, send }) => {
			if (path === 'changes' && !titleOnServer('foreign')) {
				other.create('foreign');
				await other.sync();
			}
			return send();
		};
		expect((await phone.sync()).toConfirm).toEqual([A]);
		expect(phone.title('foreign')).toBe('foreign');
		expect(titleOnServer('foreign')).toBe('foreign');
	});

	// The user has not seen that there is something to merge
	it('are not deleted with a change that waits for a merge', async () => {
		const [phone, other] = await phones(2, 'x');
		phone.edit('x', 'mine');
		other.edit('x', 'theirs');
		await other.sync();
		phone.beforeApply = () => {
			// Between the pull and what is sent then
			if (phone.mark('x')?.theirs && phone.vault(A)) phone.removeVault(A);
		};
		await phone.sync();
		expect(titleOnServer('x')).toBe('theirs');
		await phone.sync();
		expect(titleOnServer('x')).toBe('theirs');
		expect(phone.title('x')).toBe('theirs');
	});

	// Rule 7: only tombstones are no reason to ask
	it('are deleted if another device has only removed something', async () => {
		const [phone, other] = await phones(2, 'x', 'y');
		phone.removeVault(A);
		other.remove('y');
		await other.sync();
		expect((await phone.sync()).toConfirm).toEqual([]);
		expect(server.data.vaults.get(A)!.key).toBe(null);
	});

	it('are deleted although a request for them was without an answer', async () => {
		const [phone] = await phones(1);
		phone.create('new');
		const { arrive } = lose(phone, 'request');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		phone.removeVault(A);
		await phone.sync();
		await phone.sync();
		expect(server.data.vaults.get(A)!.key).toBe(null);
		expect(phone.marks.size).toBe(0);
		await arrive();
		expect(titleOnServer('new')).toBeUndefined();
	});

	it('are back if another device has renamed them', async () => {
		const [phone, other] = await phones(2);
		const { key } = phone.vault(A)!;
		phone.save(VAULT + A, vaultRecord('mine', key));
		other.save(VAULT + A, vaultRecord('theirs', key));
		await other.sync();
		await phone.sync();
		phone.removeVault(A);
		expect((await phone.sync()).toConfirm).toEqual([A]);
		expect(nameOf(phone.vault(A)!)).toBe('theirs');
	});

	// Rule 10
	it('go with their entries, but not with unsent ones', async () => {
		const [phone, other] = await phones(2, 'x', 'y');
		phone.edit('x', 'unsent');
		phone.create('new');
		other.removeVault(A);
		await other.sync();
		const { lostVaults } = await phone.sync();
		expect(lostVaults).toEqual([A]);
		expect(phone.title('x')).toBe('unsent');
		expect(phone.title('new')).toBe('new');
		expect(phone.item('y')).toBeUndefined();
		// Reported until the user has moved them
		expect((await phone.sync()).lostVaults).toEqual([A]);
		phone.move('x', B);
		phone.move('new', B);
		expect((await phone.sync()).lostVaults).toEqual([]);
		expect(phone.vault(A)).toBeUndefined();
		expect(titleOnServer('x')).toBe('unsent');
		expect(titleOnServer('new')).toBe('new');
	});

	// Rules 8, 10
	it('are not created again if another device has deleted them', async () => {
		const [phone, other] = await phones(2);
		const vault = id('new');
		phone.save(VAULT + vault, vaultRecord('new'));
		phone.create('x', {}, vault);
		lose(phone, 'answer');
		await expect(phone.sync()).rejects.toThrow(Unreachable);
		await other.sync();
		other.removeVault(vault);
		await other.sync();
		phone.requests = [];
		expect((await phone.sync()).lostVaults).toEqual([vault]);
		const { vaults } = phone.requests[0]!.body as SyncRequest;
		expect(vaults).toHaveProperty(vault);
		expect(phone.sent).toEqual([]);
		expect(phone.title('x')).toBe('x');
	});

	// Rule 16
	it('and entries whose id belongs to somebody else are reported', async () => {
		const [phone] = await phones(1);
		const vault = id('taken');
		server.foreign = new Set([vault, id('x')]);
		phone.save(VAULT + vault, vaultRecord('taken'));
		phone.create('x');
		phone.create('inside', {}, vault);
		const { refused } = await phone.sync();
		expect(Object.fromEntries(refused)).toEqual({
			[VAULT + vault]: 'EX',
			[ITEM + id('x')]: 'EX',
		});
		expect(phone.mark('x')).toEqual({ revision: 0, base: null });
		expect(phone.mark('inside')).toEqual({ revision: 0, base: null });
	});

	// Rule 18
	it('with another key are never overwritten', async () => {
		const [phone] = await phones(1);
		const other = new Phone();
		const mine = vaultRecord('mine');
		other.save(VAULT + A, mine);
		other.create('x');
		const { toReseal, toMerge } = await other.sync();
		expect(toReseal).toEqual([A]);
		expect(toMerge).toEqual([]);
		expect(other.vault(A)).toEqual(mine);
		expect(other.title('x')).toBe('x');
		expect(other.sent).toEqual([]);
		// Also over a record both sides know
		phone.save(VAULT + A, mine);
		expect((await phone.sync()).toReseal).toEqual([A]);
		expect(phone.sent).toEqual([]);
	});
});

// Rule 22
describe('writeMerge', () => {
	const key = ITEM + id('x');
	async function conflict() {
		const [phone, other] = await phones(2, 'x');
		other.edit('x', 'theirs');
		await other.sync();
		phone.edit('x', 'mine');
		await phone.sync();
		const seen = { record: phone.item('x')!, mark: phone.mark('x')! };
		return { phone, other, seen };
	}

	it('writes the result, and the next sync sends it', async () => {
		const { phone, other, seen } = await conflict();
		const content = { title: 'both' } as BookmarkContent;
		const merged = seal(id('x'), A, phone.vault(A)!, content);
		expect(
			await writeMerge(phone, key, seen, merged, phone.vault(A)!.key)
		).toBe(true);
		const { theirs } = seen.mark;
		expect(phone.mark('x')).toEqual({ revision: 2, base: theirs!.record });
		await phone.sync();
		expect(phone.marks.size).toBe(0);
		await other.sync();
		expect(other.title('x')).toBe('both');
	});

	it('leaves nothing to send if the result is on the server', async () => {
		const { phone, seen } = await conflict();
		const theirs = seen.mark.theirs!;
		await writeMerge(phone, key, seen, theirs.record!, phone.vault(A)!.key);
		expect(phone.marks.size).toBe(0);
		expect(phone.item('x')).toEqual(theirs.record);
		expect(phone.revisions.get(key)).toBe(theirs.revision);
	});

	// Rule 23. `older`: the state of the backup, before "theirs"
	describe('of a version a restored server does not have', () => {
		const merge = (phone: Phone, record: StoredRecord) =>
			writeMerge(
				phone,
				key,
				{ record: phone.item('x')!, mark: phone.mark('x')! },
				record,
				phone.vault(A)!.key
			);
		async function lost(older: string | null, syncs = true) {
			const [phone, other] = await phones(2);
			let old = server.snapshot();
			phone.create('x', { title: 'old' });
			await phone.sync();
			await other.sync();
			if (older !== null) old = server.snapshot();
			other.edit('x', 'theirs');
			await other.sync();
			const theirs = other.item('x')!;
			phone.edit('x', 'mine');
			await phone.sync();
			server.seconds = 100;
			server.restore(old);
			// The other device does not exist any more
			if (syncs) expect((await phone.sync()).toMerge).toEqual([key]);
			expect(phone.title('x')).toBe('mine');
			expect(phone.mark('x')!.theirs!.record).toEqual(theirs);
			return { phone, theirs };
		}

		it.each([
			['has an older state', 'old'],
			['lacks the entry', null],
		])('keeps it if the backup %s, and sends it', async (_, older) => {
			const { phone, theirs } = await lost(older);
			// Nor does another sync forget it
			expect((await phone.sync()).toMerge).toEqual([key]);
			expect(await merge(phone, theirs)).toBe(true);
			expect(phone.marks.size).toBe(1);
			await phone.sync();
			expect(titleOnServer('x')).toBe('theirs');
			expect(phone.marks.size).toBe(0);
		});

		it('sends another result over the older state', async () => {
			const { phone } = await lost('old');
			await merge(phone, seal(id('x'), A, phone.vault(A)!, note('both')));
			expect((await phone.sync()).toMerge).toEqual([]);
			expect(titleOnServer('x')).toBe('both');
		});

		it('takes it if the own version is removed meanwhile', async () => {
			const { phone } = await lost('old');
			phone.remove('x');
			await phone.sync();
			expect(titleOnServer('x')).toBe('theirs');
			expect(phone.title('x')).toBe('theirs');
		});

		it('merges with both if somebody has written since', async () => {
			const { phone, theirs } = await lost('old');
			const third = new Phone();
			await third.sync();
			third.edit('x', 'third');
			await third.sync();
			await phone.sync();
			expect(phone.mark('x')!.theirs!.record).toEqual(theirs);
			await merge(phone, seal(id('x'), A, phone.vault(A)!, note('both')));
			const { toMerge } = await phone.sync();
			expect(toMerge).toEqual([key]);
			expect(phone.title('x')).toBe('both');
			expect(phone.mark('x')!.theirs!.record).toEqual(third.item('x'));
			expect(titleOnServer('x')).toBe('third');
		});

		// Changes the entry and moves it into another vault
		async function moveByThird() {
			const third = new Phone();
			await third.sync();
			third.edit('x', 'third');
			third.move('x', B);
			await third.sync();
			return third;
		}

		// Rule 7
		it.each([
			['after a sync', true],
			['without a sync', false],
		])(
			'holds the vault back into which it was moved since, %s',
			async (_, syncs) => {
				const { phone, theirs } = await lost('old', syncs);
				const third = await moveByThird();
				phone.removeVault(B);
				expect((await phone.sync()).toConfirm).toEqual([B]);
				expect(phone.vault(B)).toBeTruthy();
				expect(phone.title('x')).toBe('mine');
				expect(phone.mark('x')!.theirs).toMatchObject({
					record: theirs,
					server: { record: third.item('x') },
				});
				expect(titleOnServer('x')).toBe('third');
				await third.sync();
				expect(third.title('x')).toBe('third');
			}
		);

		it('holds it back if it is deleted between pull and push', async () => {
			const { phone } = await lost('old');
			const third = await moveByThird();
			phone.beforeApply = () => {
				const v = phone.mark('x')?.theirs?.server?.record?.v;
				if (v === B && phone.vault(B)) phone.removeVault(B);
			};
			await phone.sync();
			expect(titleOnServer('x')).toBe('third');
			await third.sync();
			expect(third.title('x')).toBe('third');
		});

		it.each(['known', 'unknown'])(
			'stays if its vault is deleted as well, with the base %s',
			async (base) => {
				const { phone, theirs } = await lost('old');
				if (base === 'unknown') phone.mark('x')!.base = null;
				const third = new Phone();
				await third.sync();
				third.removeVault(A);
				await third.sync();
				const { toMerge, lostVaults } = await phone.sync();
				expect([toMerge, lostVaults]).toEqual([[key], [A]]);
				expect(phone.mark('x')!.theirs!.record).toEqual(theirs);
			}
		);

		it('stays if the restore and a deleted vault come together', async () => {
			const [phone, other] = await phones(2, 'x');
			const old = server.snapshot();
			phone.edit('x', 'mine');
			other.edit('x', 'theirs');
			await other.sync();
			await phone.sync();
			server.restore(old);
			const third = new Phone();
			await third.sync();
			third.removeVault(A);
			await third.sync();
			expect((await phone.sync()).lostVaults).toEqual([A]);
			expect(phone.mark('x')!.theirs!.record).toEqual(other.item('x'));
		});

		it('ends with the key of its vault, and goes on with the server', async () => {
			const { phone } = await lost('old');
			phone.move('x', B);
			const third = new Phone();
			await third.sync();
			third.edit('x', 'third');
			third.move('x', B);
			third.removeVault(A);
			await third.sync();
			// Nothing can open "theirs" any more
			phone.records.delete(VAULT + A);
			phone.requests = [];
			expect((await phone.sync()).toMerge).toEqual([key]);
			expect(phone.sent).toEqual([]);
			expect(phone.mark('x')!.theirs!.record).toEqual(third.item('x'));
		});

		it('is a usual conflict again once its device is back', async () => {
			const { phone, theirs } = await lost('old');
			const other = new Phone();
			await other.sync();
			other.save(key, theirs);
			await other.sync();
			await phone.sync();
			expect(phone.mark('x')!.theirs).toEqual({
				record: theirs,
				revision: 100,
			});
		});
	});

	it('writes nothing if the entry or its mark has changed since', async () => {
		const { phone, other, seen } = await conflict();
		const merged = seen.mark.theirs!.record!;
		phone.edit('x', 'newer');
		expect(
			await writeMerge(phone, key, seen, merged, phone.vault(A)!.key)
		).toBe(false);
		expect(phone.title('x')).toBe('newer');

		const next = { record: phone.item('x')!, mark: phone.mark('x')! };
		other.edit('x', 'theirs too');
		await other.sync();
		await phone.sync();
		expect(
			await writeMerge(phone, key, next, merged, phone.vault(A)!.key)
		).toBe(false);
		expect(phone.mark('x')!.theirs!.record).toEqual(other.item('x'));
	});

	it('adds a record in the same write, and none under an id which is taken', async () => {
		const { phone, other, seen } = await conflict();
		const theirs = seen.mark.theirs!;
		const copy = seal(id('y'), A, phone.vault(A)!, {
			title: 'mine',
		} as BookmarkContent);
		const added = new Map([[ITEM + id('y'), copy]]);
		expect(
			await writeMerge(
				phone,
				key,
				seen,
				theirs.record!,
				phone.vault(A)!.key,
				added
			)
		).toBe(true);
		expect(phone.mark('x')).toBeUndefined();
		expect(phone.mark('y')).toEqual({ revision: 0, base: null });
		await phone.sync();
		await other.sync();
		expect(other.title('x')).toBe('theirs');
		expect(other.title('y')).toBe('mine');

		other.edit('x', 'theirs too');
		await other.sync();
		phone.edit('x', 'mine too');
		await phone.sync();
		const next = { record: phone.item('x')!, mark: phone.mark('x')! };
		expect(
			await writeMerge(
				phone,
				key,
				next,
				next.record,
				phone.vault(A)!.key,
				added
			)
		).toBe(false);
		expect(phone.mark('x')).toEqual(next.mark);
	});
});
