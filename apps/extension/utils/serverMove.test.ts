import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
	type Mock,
} from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { randomId } from '@wirelock/core';
import {
	NEW_PASSWORD,
	PASSWORD,
	bookmark,
	closePages,
	folder,
	onOtherDevice,
	openPage,
	openVault,
	vaultData,
	type NewItem,
	type Page,
} from '../test/pages';
import { LOGIN, TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';
import type { SavingMethod } from '../types/items';
import { plan } from './movePlan';
import { loginItem } from './server';
import { createReplicaStore, readPending } from './serverArea';
import { moveItem, type MoveProgress } from './serverMove';
import { runSync, startSyncing } from './syncRunner';

let server: TestServer;
let set: ReturnType<typeof keepNull>['set'];
beforeEach(async () => {
	fakeBrowser.reset();
	({ set } = keepNull());
	server = new TestServer();
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const all = () => browser.storage.local.get<Record<string, unknown>>(null);
const place = async () => (await all()).savingMethod as SavingMethod;
const copy = async () =>
	Object.entries(await all()).filter(
		([key, value]) => key.startsWith('srv:wl1:') && value !== null
	);
const go = (
	page: Page,
	signal = new AbortController().signal,
	onProgress?: (progress: MoveProgress) => void
) => page.move.toServer(signal, onProgress);
const items = () => server.data.data.items;
const live = () => [...items().values()].filter(({ k }) => k !== null);
const vaults = () =>
	[...server.data.data.vaults.values()].filter(({ key }) => key !== null);
const titles = async (page: Page) =>
	(await page.list())
		.map((item) =>
			'name' in item ? item.name : (item as { title: string }).title
		)
		.sort();
const named = (title: string, id = randomId()) =>
	({ ...bookmark(id), title }) as NewItem;
// A new page of the same device, unlocked
const reopen = async () => {
	closePages();
	const page = await openPage();
	if (page.app.state.value !== 'open') await page.auth.unlock(PASSWORD);
	return page;
};
const unlockOnOther = async () => {
	await signIn(server);
	const page = await openPage();
	await page.app.openServer();
	await page.auth.unlock(PASSWORD);
	return page;
};

// Local, with a folder, entries, one in the trash and a second vault
async function filled(method: 'local' | 'browsercloud' = 'local') {
	const page = await openVault(method);
	const [parent, trashed] = [randomId(), randomId()];
	await page.add(folder(parent));
	await page.add({ ...named('Inside'), parentId: parent });
	await page.add(named('One'));
	await page.add(named('Gone', trashed));
	await page.store.moveToTrash(trashed);
	const { id } = await page.store.createVault('Work');
	await page.store.save({ ...named('Two'), vaultId: id });
	await signIn(server);
	return page;
}

describe('the plan', () => {
	const A = { v: 'v', k: 'k', d: 'a' };
	const B = { v: 'v', k: 'k', d: 'b' };
	const C = { v: 'v', k: 'k', d: 'c' };
	const X = 'wl1:item:x';
	const copyOf = (record: object | null, mark?: object) => ({
		records: new Map(record ? [[X, record]] : []),
		revisions: new Map([[X, 7]]),
		marks: new Map(mark ? [[X, mark as never]] : []),
		vaults: new Map(),
	});
	// Taken before in this version
	const after = (record: object) =>
		plan(copyOf(null), new Map([[X, record]]), new Map()).taken;

	it.each([
		['new', null, A, undefined, A, { revision: 0, base: null }],
		['there already', A, A, undefined, undefined, undefined],
		['changed here', A, B, A, B, { revision: 7, base: A }],
		['changed there', B, A, A, undefined, undefined],
		[
			'changed on both sides',
			C,
			B,
			A,
			B,
			{ revision: 7, base: null, theirs: { record: C, revision: 7 } },
		],
		[
			'another one there before',
			B,
			A,
			undefined,
			A,
			{ revision: 7, base: null, theirs: { record: B, revision: 7 } },
		],
		['deleted there', null, A, A, A, { revision: 0, base: null }],
		['deleted here', A, null, A, null, { revision: 7, base: A }],
		['deleted here, changed there', B, null, A, undefined, undefined],
		['only there', B, null, undefined, undefined, undefined],
	])('of an entry which is %s', (_, there, here, before, record, mark) => {
		const { patch, isDone } = plan(
			copyOf(there),
			new Map(here ? [[X, here]] : []),
			before ? after(before) : new Map<string, never>()
		);
		expect(patch.records!.get(X)).toEqual(record);
		expect(patch.marks!.get(X)).toEqual(mark);
		expect(isDone).toBe(!patch.records!.has(X));
	});

	it('takes back what was never sent', () => {
		const { patch, isDone } = plan(
			copyOf(A, { revision: 0, base: null }),
			new Map(),
			after(A)
		);
		expect([...patch.records!]).toEqual([[X, undefined]]);
		expect([...patch.marks!]).toEqual([[X, undefined]]);
		expect(isDone).toBe(false);
	});

	it('waits for a merge which is not sent yet', () => {
		const { patch, isDone } = plan(
			copyOf(C, { revision: 7, base: B }),
			new Map([[X, B]]),
			after(A)
		);
		expect(patch.records!.size).toBe(0);
		expect(isDone).toBe(false);
	});
});

describe('to the server', () => {
	it.each(['local', 'browsercloud'] as const)(
		'takes everything from %s, then removes it there',
		async (from) => {
			const page = await filled(from);
			const before = await titles(page);
			const steps: MoveProgress[] = [];
			await expect(
				go(page, undefined, (now) => steps.push({ ...now }))
			).resolves.toEqual({ otherSecret: false });
			expect(await place()).toBe('server');
			expect(page.app.state.value).toBe('open');
			expect(await titles(page)).toEqual(before);
			expect(
				await vaultData(from === 'local' ? 'local' : 'sync')
			).toEqual({});
			expect(live()).toHaveLength(5);
			expect(vaults()).toHaveLength(2);
			expect(await readPending()).toEqual({});
			expect(await moveItem.getValue()).toBeNull();
			expect(await all()).not.toHaveProperty('srv:moved');
			expect([...new Set(steps.map(({ step }) => step))]).toEqual([
				'connect',
				'send',
				'check',
				'finish',
			]);
			expect(steps.at(-1)).toEqual({
				step: 'finish',
				done: 5,
				total: 5,
			});
			// And from there on it is a normal copy of the server
			await expect(runSync()).resolves.toMatchObject({ pushed: 0 });
			await expect((await reopen()).auth.unlock(PASSWORD)).resolves.toBe(
				true
			);
		}
	);

	it('stores no secret and nothing readable about itself', async () => {
		const page = await filled();
		server.intercept = ({ path }) => {
			if (path.endsWith('/changes')) throw new TypeError('lost');
		};
		await expect(go(page)).rejects.toThrow('unreachable');
		const { 'srv:move': move, 'srv:moved': taken } = await all();
		const text = JSON.stringify([move, taken]);
		for (const word of [PASSWORD, LOGIN.password, 'Inside', 'Work'])
			expect(text).not.toContain(word);
		expect(move).toMatchObject({ step: 'send', from: 'local' });
	});

	it('sends only what is missing or has changed when it goes on', async () => {
		const page = await openVault('local');
		const ids = Array.from({ length: 450 }, () => randomId());
		await page.store.load();
		const vaultId = page.store.vaults.value[0].id;
		await page.store.addAll(
			ids.map((id) => ({ ...named(id, id), vaultId }) as never),
			[]
		);
		await signIn(server);
		let count = 0;
		server.intercept = ({ path }) => {
			if (path.endsWith('/changes') && ++count > 1)
				throw new TypeError('lost');
		};
		await expect(go(page)).rejects.toThrow('unreachable');
		expect(live()).toHaveLength(200);
		expect(await place()).toBe('local');
		expect(await page.list()).toHaveLength(450);

		// Work goes on meanwhile
		const [sent] = live();
		const old = sent.revision;
		await page.store.save({ ...named('Edited', sent.id), vaultId });
		await page.add(named('Added'));
		server.intercept = () => {};
		server.calls.length = 0;
		const again = await reopen();
		await go(again);
		const requests = server.calls
			.filter(({ path }) => path.endsWith('/changes'))
			.flatMap(({ body }) => (body as { changes: unknown[] }).changes);
		// 250 missing ones, the edited and the new one
		expect(requests).toHaveLength(252);
		expect(items().get(sent.id)!.revision).not.toBe(old);
		expect(live()).toHaveLength(451);
		expect(await titles(again)).toContain('Edited');
	});

	it('takes what is changed at the source until the very end', async () => {
		const page = await filled();
		const removed = named('Removed later');
		await page.add(removed);
		const other = await openPage();
		let isFirst = true;
		let late: Promise<unknown> | undefined;
		// While the last look at the server is under way
		server.after = ({ path, body }) => {
			const isCheck =
				path.endsWith('/sync') &&
				Object.keys((body as { vaults: object }).vaults).length === 0;
			if (!isCheck || !isFirst || live().length < 6) return;
			isFirst = false;
			return (late = Promise.all([
				other.add(named('Late')),
				other.store
					.moveToTrash(removed.id)
					.then(() => other.store.emptyTrash([removed.id])),
			]));
		};
		await go(page);
		expect(late).toBeDefined();
		expect(await titles(page)).toContain('Late');
		expect(await titles(page)).not.toContain('Removed later');
		expect(live()).toHaveLength(6);
		expect(await vaultData('local')).toEqual({});
	});

	it('sends a password which is changed meanwhile', async () => {
		const page = await filled();
		server.intercept = ({ path }) => {
			if (path.endsWith('/changes')) throw new TypeError('lost');
		};
		await expect(go(page)).rejects.toThrow('unreachable');
		await page.auth.changePassword(PASSWORD, NEW_PASSWORD);
		server.intercept = () => {};
		server.age();
		// Wants the login password first
		await expect(go(page)).rejects.toMatchObject({ code: 'A-RA' });
		expect(await place()).toBe('local');
		await signIn(server);
		await expect(go(page)).resolves.toEqual({ otherSecret: false });
		await page.auth.lock();
		await expect(page.auth.unlock(PASSWORD)).resolves.toBe(false);
		await expect(page.auth.unlock(NEW_PASSWORD)).resolves.toBe(true);
	});

	it('refuses too much before anything is sent', async () => {
		const page = await filled();
		const { id } = page.store.vaults.value[0];
		const record = { v: id, k: 'k', d: 'd' };
		const many = Array.from({ length: 50_001 }, (_, i) => [
			`wl1:item:${i}`,
			record,
		]);
		for (const [data, code] of [
			[Object.fromEntries(many) as object, 'tooManyEntries'],
			[
				{ 'wl1:item:big': { ...record, d: 'd'.repeat(2 ** 20 + 1) } },
				'tooLarge',
			],
		] as const) {
			await browser.storage.local.set(data);
			await expect(go(page)).rejects.toMatchObject({ code });
			await browser.storage.local.remove(Object.keys(data));
		}
		expect(server.calls).toEqual([]);
		expect(await moveItem.getValue()).toBeNull();
	});

	it('refuses the login of another vault, and changes nothing', async () => {
		await onOtherDevice(async () => {
			await signIn(server);
			await openVault('server');
		});
		const before = server.data.snapshot();
		const page = await filled();
		await expect(go(page)).rejects.toMatchObject({ code: 'otherVault' });
		expect(server.data.data).toEqual(before);
		expect(await place()).toBe('local');
		expect(await copy()).toEqual([]);
		expect(await moveItem.getValue()).toBeNull();
		// The login which is left can be removed
		await expect(page.move.vaultElsewhere()).resolves.toEqual({
			method: 'server',
			copy: false,
		});
	});

	it('brings back an account which was deleted on the server', async () => {
		const page = await filled();
		await go(page);
		await expect(page.move.fromServer('local')).resolves.toBe('done');
		expect(server.data.data.resets.size).toBe(1);
		await signIn(server);
		await go(page);
		expect(server.data.data.resets.size).toBe(0);
		expect(live()).toHaveLength(5);
	});

	describe('with the same vault there already', () => {
		// Moves from the browser cloud; the other device had it only here before
		async function twoDevices() {
			const page = await filled('browsercloud');
			const [one] = (await page.list()).filter(
				(item) => 'title' in item && item.title === 'One'
			);
			const old = await vaultData('sync');
			await go(page);
			// As that device still has it
			await browser.storage.sync.set(old);
			return { one, old };
		}

		it('merges, and asks about what differs', async () => {
			const { one } = await twoDevices();
			// The server has a newer one, and one more
			const first = await reopen();
			await first.store.load();
			const vaultId = first.store.vaults.value.find(
				({ name }) => name === 'Private'
			)!.id;
			await first.store.save({
				...one,
				title: 'There',
				vaultId,
			} as never);
			await first.add(named('Only there'));
			await runSync();
			await onOtherDevice(async () => {
				await browser.storage.local.set({
					savingMethod: 'browsercloud',
				});
				const page = await openPage();
				await page.auth.unlock(PASSWORD);
				await page.add(named('Only here'));
				await page.store.save({
					...one,
					title: 'Here',
					vaultId,
				} as never);
				await signIn(server);
				await expect(go(page)).rejects.toMatchObject({
					code: 'conflicts',
					keys: [`wl1:item:${one.id}`],
				});
				expect(await place()).toBe('browsercloud');
				expect(await titles(page)).toContain('Here');
				const [merge] = await page.move.conflicts();
				expect(merge).toMatchObject({
					mine: { content: { title: 'Here' } },
					theirs: { content: { title: 'There' } },
				});
				await page.move.settle(merge, 'theirs');
				await go(page);
				expect(await titles(page)).toEqual(
					expect.arrayContaining(['There', 'Only here', 'Only there'])
				);
				expect(await titles(page)).not.toContain('Here');
				expect(await vaultData('sync')).toEqual({});
			});
		});

		it('takes back only its own when it is cancelled', async () => {
			await twoDevices();
			const before = live()
				.map(({ id }) => id)
				.sort();
			await onOtherDevice(async () => {
				await browser.storage.local.set({
					savingMethod: 'browsercloud',
				});
				const page = await openPage();
				await page.auth.unlock(PASSWORD);
				await page.add(named('Only here'));
				const { id } = await page.store.createVault('New');
				await page.store.save({ ...named('In new'), vaultId: id });
				await signIn(server);
				server.after = ({ path }) => {
					if (path.endsWith('/pending')) throw new TypeError('lost');
				};
				await expect(go(page)).rejects.toThrow('unreachable');
				server.after = () => {};
				expect(live()).toHaveLength(before.length + 2);
				// The lost answer has raised the revision, as another device would
				const { keys } = server.data.data;
				const move = await moveItem.getValue();
				await moveItem.setValue({
					...move!,
					revision: keys!.revision,
				});
				await expect(page.move.cancel()).resolves.toBe('removed');
				expect(
					live()
						.map(({ id }) => id)
						.sort()
				).toEqual(before);
				expect(vaults()).toHaveLength(2);
				expect(await place()).toBe('browsercloud');
				expect(await titles(page)).toContain('In new');
				expect(await copy()).toEqual([]);
			});
		});

		it('leaves the password on the server, and a way in here', async () => {
			const { old } = await twoDevices();
			const first = await reopen();
			await first.auth.changePassword(PASSWORD, NEW_PASSWORD);
			await browser.storage.sync.set(old);
			await onOtherDevice(async () => {
				await browser.storage.local.set({
					savingMethod: 'browsercloud',
				});
				const page = await openPage();
				await page.auth.unlock(PASSWORD);
				await signIn(server);
				await expect(go(page)).resolves.toEqual({ otherSecret: true });
				await page.auth.lock();
				await expect(page.auth.unlock(PASSWORD)).resolves.toBe(true);
				await page.auth.lock();
				await expect(page.auth.unlock(NEW_PASSWORD)).resolves.toBe(
					true
				);
				await page.auth.lock();
				await expect(page.auth.unlock(PASSWORD)).resolves.toBe(false);
			});
		});
	});

	describe('ends in a clear state', () => {
		const stop = async (page: Page, code: string) => {
			await expect(go(page)).rejects.toMatchObject({ code });
			expect(await place()).toBe('local');
			expect(await page.list()).toHaveLength(4);
		};
		const refuse = (code: string) => {
			server.intercept = ({ path, body }) => {
				if (!path.endsWith('/changes')) return;
				const { changes } = body as { changes: { id: string }[] };
				return Response.json({
					results: changes.map(({ id }) => ({ id, ok: false, code })),
				});
			};
		};

		it.each([
			['S-FL', 'accountFull'],
			['EX', 'taken'],
			['V-IP', 'refused'],
		])('if the server refuses with %s', async (code, expected) => {
			const page = await filled();
			refuse(code);
			await stop(page, expected);
			server.intercept = () => {};
			await go(page);
			expect(live()).toHaveLength(5);
		});

		it('if the account is deleted there meanwhile', async () => {
			const page = await filled();
			let isGone = false;
			server.intercept = ({ path }) => {
				if (!path.endsWith('/changes') || isGone) return;
				isGone = true;
				const { data } = server.data;
				data.resets.add(data.keys!.accountId);
				data.keys = null;
				data.vaults.clear();
			};
			await expect(go(page)).rejects.toBeDefined();
			await stop(page, 'reset');
			expect(await copy()).toEqual([]);
			await go(page);
			expect(live()).toHaveLength(5);
		});

		it('if another login comes', async () => {
			const page = await filled();
			refuse('S-FL');
			await stop(page, 'accountFull');
			server.intercept = () => {};
			const login = (await loginItem.getValue())!;
			await loginItem.setValue({ ...login, email: 'b@example.com' });
			await stop(page, 'otherLogin');
			await loginItem.setValue(login);
			await go(page);
		});

		it('if the session is over, or the device full', async () => {
			const page = await filled();
			server.expire();
			await stop(page, 'A-UA');
			await signIn(server);
			set.mockImplementationOnce(async () => {
				throw new Error('Resource::kQuotaBytes quota exceeded');
			});
			await expect(go(page)).rejects.toThrow('quota');
			await go(page);
			expect(live()).toHaveLength(5);
		});

		it('if the vaults leave the source', async () => {
			const page = await filled();
			refuse('S-FL');
			await stop(page, 'accountFull');
			server.intercept = () => {};
			await expect(
				page.move.changeMethod('browsercloud')
			).rejects.toMatchObject({ code: 'moving' });
			await page.auth.resetVault();
			expect(await moveItem.getValue()).toBeNull();
			expect(await copy()).toEqual([]);
			expect(await vaultData('local')).toEqual({});
		});

		it('if another vault was deleted on the server', async () => {
			const page = await filled();
			refuse('S-FL');
			await stop(page, 'accountFull');
			server.intercept = () => {};
			const work = page.store.vaults.value.find(
				({ name }) => name === 'Work'
			)!.id;
			const vault = server.data.data.vaults.get(work)!;
			server.data.data.vaults.set(work, {
				...vault,
				key: null,
				name: null,
				seq: vault.seq + 1,
			});
			await expect(go(page)).rejects.toMatchObject({
				code: 'deletedVaults',
				keys: [`wl1:vault:${work}`],
			});
			// The way on
			await page.store.deleteVault(work);
			await go(page);
			expect(live()).toHaveLength(4);
			expect(vaults()).toHaveLength(1);
		});

		it('if the server sends back something damaged', async () => {
			const page = await filled();
			let count = 0;
			server.after = ({ path }) => {
				if (!path.endsWith('/changes') || ++count > 1) return;
				const [item] = live();
				Object.assign(item, {
					d: item.d!.slice(0, -4) + 'AAAA',
					revision: item.revision + 1,
				});
				const vault = server.data.data.vaults.get(item.v)!;
				item.seq = ++vault.seq;
			};
			await stop(page, 'differs');
		});
	});

	it('waits if the server asks for a pause', async () => {
		const page = await filled();
		let count = 0;
		server.intercept = ({ path }) =>
			path.endsWith('/changes') && ++count === 1
				? Response.json(
						{ code: 'RL' },
						{ status: 429, headers: { 'retry-after': '1' } }
					)
				: undefined;
		await go(page);
		expect(count).toBeGreaterThan(1);
		expect(live()).toHaveLength(5);
	});

	// While the first batch is under way
	const meanwhile = (task: () => Promise<unknown>) => {
		let isFirst = true;
		server.after = ({ path }) => {
			if (!path.endsWith('/changes') || !isFirst) return;
			isFirst = false;
			return task();
		};
	};

	it('follows a vault which another window deletes', async () => {
		const page = await filled();
		const other = await openPage();
		await other.store.load();
		const { id } = other.store.vaults.value.find(
			({ name }) => name === 'Work'
		)!;
		meanwhile(() => other.store.deleteVault(id));
		await go(page);
		expect(vaults()).toHaveLength(1);
		expect(live()).toHaveLength(4);
		expect(await titles(page)).toEqual([
			'Inside',
			'One',
			expect.any(String),
		]);
	});

	it('ends if another window resets the vaults', async () => {
		const page = await filled();
		const other = await openPage();
		meanwhile(() => other.auth.resetVault());
		await expect(go(page)).rejects.toThrow();
		expect(await place()).toBe('local');
		expect(await vaultData('local')).toEqual({});
		// Whatever is still noted can be dropped, and the server is not touched
		const count = live().length;
		await expect(other.move.cancel()).resolves.toBeDefined();
		expect(await moveItem.getValue()).toBeNull();
		expect(await copy()).toEqual([]);
		expect(live()).toHaveLength(count);
	});

	it('runs in one window only', async () => {
		const page = await filled();
		const other = await openPage();
		const [one, two] = await Promise.allSettled([go(page), go(other)]);
		expect(one.status).toBe('fulfilled');
		expect(two).toMatchObject({ reason: { code: 'running' } });
		expect(live()).toHaveLength(5);
	});
});

describe('cancelled', () => {
	const interrupted = async (from: 'local' | 'browsercloud' = 'local') => {
		const page = await filled(from);
		const stop = new AbortController();
		server.after = ({ path }) => {
			if (path.endsWith('/changes')) stop.abort();
		};
		await expect(go(page, stop.signal)).rejects.toMatchObject({
			name: 'AbortError',
		});
		server.after = () => {};
		expect(live().length).toBeGreaterThan(0);
		return page;
	};

	it('removes everything it has brought, and the login', async () => {
		const page = await interrupted();
		await expect(page.move.cancel()).resolves.toBe('removed');
		expect(server.data.data.keys).toBeNull();
		expect(live()).toEqual([]);
		expect(await place()).toBe('local');
		expect(await page.list()).toHaveLength(4);
		expect(await copy()).toEqual([]);
		expect(await loginItem.getValue()).toBeNull();
		expect(await moveItem.getValue()).toBeNull();
		await expect(page.move.vaultElsewhere()).resolves.toBeNull();
	});

	it('also what was changed at the source since', async () => {
		const page = await interrupted();
		const [one] = (await page.list()).filter(
			(item) => 'title' in item && item.title === 'One'
		);
		const vaultId = page.store.vaults.value.find(
			({ name }) => name === 'Private'
		)!.id;
		await page.store.save({ ...one, title: 'Edited', vaultId } as never);
		await page.move.cancel();
		expect(live()).toEqual([]);
		expect(await titles(page)).toContain('Edited');
	});

	it('keeps what another device has written there', async () => {
		const page = await interrupted();
		await onOtherDevice(async () => {
			const other = await unlockOnOther();
			await other.add(named('Theirs'));
			await runSync();
		});
		await expect(page.move.cancel()).resolves.toBe('kept');
		expect(live()).toHaveLength(1);
		expect(server.data.data.keys).not.toBeNull();
		await onOtherDevice(async () => {
			const other = await unlockOnOther();
			expect(await titles(other)).toEqual(['Theirs']);
		});
	});

	it('removes nothing which another device relies on by now', async () => {
		const page = await interrupted('browsercloud');
		const old = await vaultData('sync');
		await onOtherDevice(async () => {
			await browser.storage.local.set({ savingMethod: 'browsercloud' });
			const other = await openPage();
			await other.auth.unlock(PASSWORD);
			await signIn(server);
			await go(other);
			expect(await place()).toBe('server');
		});
		// The browser cloud is late: nothing is missing here yet
		await browser.storage.sync.set(old);
		await expect(page.move.cancel()).resolves.toBe('kept');
		expect(live()).toHaveLength(5);
	});

	it('is finished later if the server is away', async () => {
		const page = await interrupted();
		server.isDown = true;
		await expect(page.move.cancel()).rejects.toThrow('unreachable');
		expect(await moveItem.getValue()).toMatchObject({ step: 'undo' });
		expect(await place()).toBe('local');
		server.isDown = false;
		const again = await reopen();
		await expect(again.move.cancel()).resolves.toBe('removed');
		expect(live()).toEqual([]);
	});

	it('or not at all, if the user does not want to wait', async () => {
		const page = await interrupted();
		const count = live().length;
		server.isDown = true;
		await expect(page.move.cancel()).rejects.toThrow('unreachable');
		await page.move.leaveThere();
		expect(await moveItem.getValue()).toBeNull();
		expect(await copy()).toEqual([]);
		expect(await loginItem.getValue()).toBeNull();
		expect(live()).toHaveLength(count);
		expect(await page.list()).toHaveLength(4);
	});
});

// The browser ends, or the connection, at every single point
describe('interrupted anywhere', () => {
	type Way = 'write' | 'lost request' | 'lost answer';

	// From the event number `n` on nothing works any more. False: it was over
	// before.
	async function breakAt(way: Way, n: number, task: () => Promise<unknown>) {
		let count = 0;
		let isBroken = false;
		const hit = () => {
			count++;
			if (count >= n) isBroken = true;
			return count > n;
		};
		const areas = [browser.storage.local, browser.storage.sync];
		const spies = areas.flatMap((area) =>
			(['set', 'remove'] as const).map((name) => {
				// Bound: of the cloud it is the real one
				const now = (area as never)[name] as Mock;
				const real = now.bind(area) as (value: unknown) => unknown;
				const before = vi.isMockFunction(now)
					? now.getMockImplementation()!
					: real;
				const spy = vi.isMockFunction(now)
					? now
					: vi.spyOn(
							area as { set(v: unknown): unknown },
							name as 'set'
						);
				if (way === 'write')
					spy.mockImplementation(async (value: unknown) => {
						// This one still arrives, the next one does not
						if (hit()) throw new Error('the browser has ended');
						return before(value) as Promise<void>;
					});
				return () => void spy.mockImplementation(before as never);
			})
		);
		if (way === 'lost request')
			server.intercept = () => {
				hit();
				if (isBroken) throw new TypeError('lost');
			};
		if (way === 'lost answer')
			server.after = () => {
				hit();
				if (isBroken) throw new TypeError('lost');
			};
		await task().catch(() => {});
		// Nothing of that window does anything any more
		closePages();
		spies.forEach((restore) => restore());
		server.intercept = server.after = () => {};
		return isBroken;
	}

	// The place in use has everything, whatever has happened
	async function complete(page: Page, before: string[]) {
		expect(page.app.state.value).toBe('open');
		expect(await titles(page)).toEqual(before);
		if ((await place()) !== 'server') return;
		expect(await moveItem.getValue()).toBeNull();
		const { records, marks } = await createReplicaStore().read();
		expect(marks.size).toBe(0);
		// Also the one in the trash
		expect(records.size).toBe(1 + 2 + before.length + 1);
		expect(live()).toHaveLength(before.length + 1);
	}

	async function start(from: 'local' | 'browsercloud') {
		closePages();
		vi.restoreAllMocks();
		fakeBrowser.reset();
		({ set } = keepNull());
		server = new TestServer();
		const page = await filled(from);
		return { page, before: await titles(page) };
	}

	const WAYS = [
		['write', 'local'],
		['write', 'browsercloud'],
		['lost request', 'local'],
		['lost answer', 'local'],
		['lost answer', 'browsercloud'],
	] as const;

	it.each(WAYS)(
		'by a %s, then changed and continued, from %s',
		async (way, from) => {
			let n = 1;
			for (; ; n++) {
				const { page, before } = await start(from);
				if (!(await breakAt(way, n, () => go(page)))) break;
				const next = await reopen();
				await complete(next, before);
				await next.add(named('Later'));
				if ((await place()) === from) {
					await signIn(server);
					await go(next);
				} else await runSync();
				await complete(next, [...before, 'Later'].sort());
				expect(await place()).toBe('server');
			}
			expect(n).toBeGreaterThan(5);
		},
		120_000
	);

	it.each(WAYS)(
		'by a %s, then cancelled, from %s',
		async (way, from) => {
			for (let n = 1; ; n++) {
				const { page, before } = await start(from);
				if (!(await breakAt(way, n, () => go(page)))) break;
				const next = await reopen();
				await complete(next, before);
				if ((await place()) === 'server') continue;
				await signIn(server);
				const result = await next.move.cancel();
				await complete(next, before);
				expect(await copy()).toEqual([]);
				expect(await moveItem.getValue()).toBeNull();
				// `kept` only if the answer to the claim was lost: the keys then
				// look as if another device used them
				if (result === 'removed') expect(live()).toEqual([]);
				else expect(way).not.toBe('lost request');
			}
		},
		120_000
	);

	it.each(['write', 'lost request', 'lost answer'] as const)(
		'by a %s while it is cancelled',
		async (way) => {
			for (let n = 1; ; n++) {
				const { page, before } = await start('local');
				await page.add(named('One more'));
				const stop = new AbortController();
				server.after = ({ path }) => {
					if (path.endsWith('/changes')) stop.abort();
				};
				await go(page, stop.signal).catch(() => {});
				server.after = () => {};
				const isBroken = await breakAt(way, n, () =>
					page.move.cancel()
				);
				const next = await reopen();
				await complete(next, [...before, 'One more'].sort());
				expect(await place()).toBe('local');
				if (!isBroken) break;
				await signIn(server);
				await next.move.cancel();
				expect(live()).toEqual([]);
				expect(await copy()).toEqual([]);
			}
		},
		120_000
	);

	it.each(['write', 'lost request', 'lost answer'] as const)(
		'by a %s on the way back from the server',
		async (way) => {
			for (let n = 1; ; n++) {
				const { page, before } = await start('local');
				await go(page);
				const isBroken = await breakAt(way, n, () =>
					page.move.fromServer('browsercloud')
				);
				const next = await reopen();
				expect(await titles(next)).toEqual(before);
				if (!isBroken) {
					expect(server.data.data.keys).toBeNull();
					break;
				}
				await signIn(server);
				if ((await place()) === 'server') {
					await expect(
						next.move.fromServer('browsercloud')
					).resolves.toBe('done');
				} else if (await moveItem.getValue()) {
					await next.move.erase();
				}
				expect(await titles(next)).toEqual(before);
				expect(await place()).toBe('browsercloud');
				expect(server.data.data.keys).toBeNull();
				expect(await copy()).toEqual([]);
				expect(await moveItem.getValue()).toBeNull();
			}
		},
		120_000
	);
});

describe('away from the server', () => {
	async function onServer() {
		const page = await filled();
		await go(page);
		return page;
	}

	it.each(['local', 'browsercloud'] as const)(
		'takes everything to %s, then deletes it on the server',
		async (to) => {
			const page = await onServer();
			const before = await titles(page);
			await expect(page.move.fromServer(to)).resolves.toBe('done');
			expect(await place()).toBe(to);
			expect(page.app.state.value).toBe('open');
			expect(await titles(page)).toEqual(before);
			expect(server.data.data.keys).toBeNull();
			expect(server.data.data.resets.size).toBe(1);
			expect(await copy()).toEqual([]);
			expect(await loginItem.getValue()).toBeNull();
			expect(await moveItem.getValue()).toBeNull();
			await expect((await reopen()).auth.unlock(PASSWORD)).resolves.toBe(
				true
			);
		}
	);

	it('changes nothing if it does not fit into the browser cloud', async () => {
		const page = await onServer();
		await page.store.save({
			id: randomId(),
			type: 'note',
			title: 'Long',
			content: 'x'.repeat(9_000),
			parentId: null,
			createdAt: 1,
			vaultId: page.store.vaults.value[0].id,
		} as never);
		const before = await titles(page);
		await expect(
			page.move.fromServer('browsercloud')
		).rejects.toMatchObject({ code: 'itemTooLarge' });
		expect(await place()).toBe('server');
		expect(await titles(page)).toEqual(before);
		expect(server.data.data.keys).not.toBeNull();
		expect(await vaultData('sync')).toEqual({});
		expect(await moveItem.getValue()).toBeNull();
	});

	it('changes nothing with something unsent, or without a connection', async () => {
		const page = await onServer();
		const id = randomId();
		await page.add(named('Unsent', id));
		server.intercept = ({ path }) =>
			path.endsWith('/changes')
				? Response.json({ results: [{ id, ok: false, code: 'S-FL' }] })
				: undefined;
		const { LossError } = await import('../composables/useServer');
		const refused = await page.move
			.fromServer('local')
			.catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(LossError);
		server.isDown = true;
		await expect(page.move.fromServer('local')).rejects.toThrow(
			'unreachable'
		);
		expect(await place()).toBe('server');
		expect(await vaultData('local')).toEqual({});
		expect(server.data.data.keys).not.toBeNull();
	});

	it('does not lose what another device writes just before the deletion', async () => {
		const page = await onServer();
		const [item] = live();
		server.intercept = ({ method, path }) => {
			if (method !== 'DELETE' || !path.endsWith('/keys/me')) return;
			const vault = server.data.data.vaults.get(item.v)!;
			item.seq = ++vault.seq;
		};
		await expect(page.move.fromServer('local')).resolves.toBe('kept');
		expect(await place()).toBe('local');
		expect(live()).toHaveLength(5);
		expect(await moveItem.getValue()).toMatchObject({ step: 'erase' });
		await expect(page.move.erase()).rejects.toMatchObject({
			code: 'changed',
		});
		// Back there, and away again: nothing is asked, nothing lost
		server.intercept = () => {};
		await go(page);
		expect(await place()).toBe('server');
		await expect(page.move.fromServer('local')).resolves.toBe('done');
		expect(await page.list()).toHaveLength(4);
	});

	it('fetches no copy again with a sync which has waited for it', async () => {
		const page = await onServer();
		startSyncing();
		server.after = ({ path }) => {
			if (path.endsWith('/sync'))
				void fakeBrowser.alarms.onAlarm.trigger({
					name: 'sync',
					scheduledTime: 0,
				});
		};
		server.intercept = ({ method }) => {
			if (method === 'DELETE') throw new TypeError('lost');
		};
		await expect(page.move.fromServer('local')).resolves.toBe('kept');
		// The one which waits comes next
		await new Promise((done) => setTimeout(done, 50));
		await navigator.locks.request('wirelock-sync', () => {});
		expect(await copy()).toEqual([]);
	});

	it('deletes nothing of an account which came after it', async () => {
		const page = await onServer();
		server.intercept = ({ method }) => {
			if (method === 'DELETE') throw new TypeError('lost');
		};
		await expect(page.move.fromServer('local')).resolves.toBe('kept');
		server.intercept = () => {};
		const other = { ...server.data.data.keys!, accountId: randomId() };
		server.data.data.keys = other;
		await page.move.erase();
		expect(server.data.data.keys).toEqual(other);
		expect(await moveItem.getValue()).toBeNull();
	});

	it('waits until a new password has opened here once', async () => {
		const page = await onServer();
		await onOtherDevice(async () => {
			const other = await unlockOnOther();
			await other.auth.changePassword(PASSWORD, NEW_PASSWORD);
		});
		const again = await reopen();
		await expect(again.move.fromServer('local')).rejects.toMatchObject({
			code: 'notOpened',
		});
		expect(await place()).toBe('server');
		await again.auth.lock();
		await again.auth.unlock(NEW_PASSWORD);
		await expect(again.move.fromServer('local')).resolves.toBe('done');
		expect(page).toBeDefined();
	});
});
