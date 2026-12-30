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
	OTHER,
	PASSWORD,
	bookmark,
	closePages,
	folder,
	onOtherDevice,
	openConflicts,
	openPage,
	openVault,
	vaultData,
	type NewItem,
	type Page,
} from '../test/pages';
import { LOGIN, ORIGIN, TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';
import type { SavingMethod } from '../types/items';
import { plan } from './movePlan';
import { loginItem } from './server';
import { createReplicaStore, readPending } from './serverArea';
import { moveItem, ownerName, type MoveProgress } from './serverMove';
import { runSync, startSyncing, statusItem } from './syncRunner';
import { purgeExpired } from './trash';

const DAY = 86_400_000;

let server: TestServer;
let set: ReturnType<typeof keepNull>['set'];
beforeEach(async () => {
	fakeBrowser.reset();
	({ set } = keepNull());
	server = new TestServer();
});
afterEach(() => {
	closePages();
	vi.useRealTimers();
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
	await page.add({ ...folder(parent), name: 'Folder' } as NewItem);
	await page.add({ ...named('Inside'), parentId: parent });
	await page.add(named('One'));
	await page.add(named('Gone', trashed));
	await page.store.moveToTrash(trashed);
	const { id } = await page.store.createVault('Work');
	await page.store.save({ ...named('Two'), vaultId: id });
	await signIn(server);
	return page;
}

const isCheck = ({ path, body }: { path: string; body: unknown }) =>
	path.endsWith('/sync') &&
	Object.keys((body as { vaults: object }).vaults).length === 0 &&
	live().length > 0;
// While the last look at the server is under way, once
const whileChecking = (task: () => unknown) => {
	let isFirst = true;
	server.after = (call) => {
		if (!isFirst || !isCheck(call)) return;
		isFirst = false;
		return task();
	};
};
const find = async (page: Page, title: string) => {
	const item = (await page.list()).find(
		(i) => 'title' in i && i.title === title
	)!;
	const record = Object.entries({
		...(await vaultData('local')),
		...(await vaultData('sync')),
	}).find(([key]) => key.endsWith(item.id))![1] as { v: string };
	return { ...item, vaultId: record.v } as never as {
		id: string;
		vaultId: string;
	};
};
const edit = async (page: Page, title: string, to: object) =>
	page.store.save({ ...(await find(page, title)), ...to } as never);
const erase = async (page: Page, title: string) => {
	const { id } = await find(page, title);
	await page.store.moveToTrash(id);
	await page.store.emptyTrash([id]);
};
// Everything has arrived, and then it was stopped
async function interrupted(from: 'local' | 'browsercloud' = 'local') {
	const page = await filled(from);
	await interrupt(page);
	expect(live().length).toBeGreaterThan(0);
	return page;
}
async function interrupt(page: Page) {
	const stop = new AbortController();
	server.after = ({ path }) => {
		if (path.endsWith('/changes')) stop.abort();
	};
	await expect(go(page, stop.signal)).rejects.toMatchObject({
		name: 'AbortError',
	});
	server.after = () => {};
}
// The other device shares the browser cloud, and moves to the same account
const moveOnOther = () =>
	onOtherDevice(async () => {
		await browser.storage.local.set({ savingMethod: 'browsercloud' });
		const other = await openPage();
		await other.auth.unlock(PASSWORD);
		await signIn(server);
		await go(other);
		expect(await place()).toBe('server');
	});
// Of a removal in the browser cloud only a part has arrived here
const withoutEntries = (data: Record<string, unknown>) =>
	Object.fromEntries(
		Object.entries(data).filter(([key]) => !key.startsWith('wl1:item:'))
	);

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
		...{ orgs: [], kept: new Map(), sealed: [], unmoved: [] },
	});
	// Taken before in this version
	const after = (record: object) =>
		plan(copyOf(null), new Map([[X, record]]), new Map(), true).taken;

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
			before ? after(before) : new Map<string, never>(),
			true
		);
		expect(patch.records!.get(X)).toEqual(record);
		expect(patch.marks!.get(X)).toEqual(mark);
		expect(isDone).toBe(!patch.records!.has(X));
	});

	it('takes back what was never sent', () => {
		const { patch, isDone } = plan(
			copyOf(A, { revision: 0, base: null }),
			new Map(),
			after(A),
			false
		);
		expect([...patch.records!]).toEqual([[X, undefined]]);
		expect([...patch.marks!]).toEqual([[X, undefined]]);
		expect(isDone).toBe(false);
	});

	it('waits for a merge which is not sent yet', () => {
		const { patch, isDone } = plan(
			copyOf(C, { revision: 7, base: B }),
			new Map([[X, B]]),
			after(A),
			true
		);
		expect(patch.records!.size).toBe(0);
		expect(isDone).toBe(false);
	});

	it.each([
		['not sent', { revision: 7, base: A }, A, undefined],
		['sent', { revision: 7, base: A, sent: null }, A, undefined],
		[
			'of what may not have arrived',
			{ revision: 0, base: null, sent: B },
			B,
			{ revision: 0, base: null, sent: B },
		],
	])(
		'takes back a removal (%s) once another device is there',
		(_, mark, record, left) => {
			const { patch, isDone } = plan(
				{
					...copyOf(null, mark),
					records: new Map([[X, null]]),
				},
				new Map(),
				after(A),
				false
			);
			expect(patch.records!.get(X)).toEqual(record);
			expect(patch.marks!.get(X)).toEqual(left);
			expect(isDone).toBe(false);
		}
	);

	it('removes nothing while another device may be there', () => {
		const { patch, isDone } = plan(copyOf(A), new Map(), after(A), false);
		expect([patch.records!.size, isDone]).toEqual([0, true]);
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
		await loginItem.setValue({
			...(await loginItem.getValue())!,
			token: null,
		});
		// Nobody is signed in with an address
		await expect(page.move.vaultElsewhere()).resolves.toEqual({
			method: 'server',
			copy: false,
			signedOut: true,
		});
		await signIn(server);
		// The login which is left can be removed
		await expect(page.move.vaultElsewhere()).resolves.toEqual({
			method: 'server',
			copy: false,
		});
	});

	it('refuses the same account with another key', async () => {
		const page = await interrupted();
		await page.move.leaveThere();
		await signIn(server);
		const { keys } = server.data.data;
		const publicKey = `CQ${'A'.repeat(41)}`;
		keys!.record = { ...keys!.record, publicKey };
		const before = server.data.snapshot();
		await expect(go(page)).rejects.toMatchObject({ code: 'otherVault' });
		expect(server.data.data).toEqual(before);
		expect(await place()).toBe('local');
		expect(await copy()).toEqual([]);
		expect(await moveItem.getValue()).toBeNull();
	});

	it('does not begin over a copy which belongs to no move', async () => {
		const page = await interrupted();
		await moveItem.removeValue();
		const before = await copy();
		await expect(go(page)).rejects.toMatchObject({ code: 'leftover' });
		expect(await copy()).toEqual(before);
	});

	it('does not begin before the last one is cancelled', async () => {
		const page = await interrupted();
		server.isDown = true;
		await expect(page.move.cancel()).rejects.toThrow('unreachable');
		server.isDown = false;
		await expect(go(page)).rejects.toMatchObject({ code: 'running' });
		expect(await moveItem.getValue()).toMatchObject({ step: 'undo' });
		await expect(page.move.cancel()).resolves.toBe('removed');
		expect(live()).toEqual([]);
	});

	it('sends nothing with another login', async () => {
		const page = await filled();
		let count = 0;
		server.after = async ({ path }) => {
			if (!path.endsWith('/changes')) return;
			const login = (await loginItem.getValue())!;
			await loginItem.setValue({ ...login, email: 'b@example.com' });
			count = server.calls.length;
		};
		await expect(go(page)).rejects.toMatchObject({ code: 'otherLogin' });
		expect(server.calls).toHaveLength(count);
		expect(await place()).toBe('local');
	});

	it.each([
		['goes on for the same person with a new address', {}, 'c@example.com'],
		['stops for another one with the address', { id: 'person-2' }, null],
	])('through WireCloud %s', async (_, other, email) => {
		const page = await filled();
		const first = (await loginItem.getValue())!;
		await loginItem.setValue({ ...first, id: 'person-1', cloud: true });
		server.after = async ({ path }) => {
			if (!path.endsWith('/changes')) return;
			const login = (await loginItem.getValue())!;
			const changed = { ...login, ...other };
			await loginItem.setValue(email ? { ...changed, email } : changed);
		};
		if (email) {
			await go(page);
			expect(await place()).toBe('server');
			return;
		}
		await expect(go(page)).rejects.toMatchObject({ code: 'otherLogin' });
		expect(await place()).toBe('local');
		// Neither can that person cancel it, and it is shown with the address
		const move = (await moveItem.getValue())!;
		expect(move.owner).toBe(`person-1 ${ORIGIN}`);
		expect(ownerName(move)).toBe(`${first.email} ${ORIGIN}`);
		server.after = () => {};
		await expect(page.move.cancel()).rejects.toMatchObject({
			code: 'otherLogin',
		});
		await loginItem.setValue({
			...first,
			id: 'person-1',
			email: 'c@example.com',
			cloud: true,
		});
		await expect(page.move.cancel()).resolves.toBe('removed');
	});

	describe('with a recovery key there which nobody has written down', () => {
		// As another device leaves it
		const renewKey = () => {
			const { data } = server.data;
			const pending = vaults()[0].key!;
			data.keys = {
				...data.keys!,
				record: { ...data.keys!.record, pending },
				revision: data.keys!.revision + 1,
			};
			return pending;
		};
		const written = () =>
			server.calls.filter(
				({ method, path }) =>
					method !== 'GET' && !path.endsWith('/sync')
			);

		it('sends nothing until it is confirmed', async () => {
			const page = await interrupted();
			await page.add(named('Later'));
			const pending = renewKey();
			server.calls.length = 0;
			const refused = { code: 'unconfirmed' };
			await expect(go(page)).rejects.toMatchObject(refused);
			// Also with nothing left to send
			await erase(page, 'Later');
			await expect(go(page)).rejects.toMatchObject(refused);
			expect(written()).toEqual([]);
			const { keys } = server.data.data;
			expect(keys!.record.pending).toBe(pending);
			expect(await place()).toBe('local');
			delete keys!.record.pending;
			keys!.revision++;
			await go(page);
			expect(await place()).toBe('server');
		});

		it('looks again right before the place changes', async () => {
			const page = await interrupted();
			// After the claim, while everything is read once more
			let isFirst = true;
			server.intercept = (call) => {
				if (!isFirst || !isCheck(call)) return;
				isFirst = false;
				renewKey();
			};
			await expect(go(page)).rejects.toMatchObject({
				code: 'unconfirmed',
			});
			expect(await place()).toBe('local');
		});

		it('lets no device delete what another has brought', async () => {
			const page = await interrupted('browsercloud');
			renewKey();
			const old = await vaultData('sync');
			await onOtherDevice(async () => {
				await browser.storage.local.set({
					savingMethod: 'browsercloud',
				});
				const other = await openPage();
				await other.auth.unlock(PASSWORD);
				await signIn(server);
				await expect(go(other)).rejects.toMatchObject({
					code: 'unconfirmed',
				});
				expect(await place()).toBe('browsercloud');
				expect(await vaultData('sync')).toEqual(old);
			});
			await expect(page.move.cancel()).resolves.toBe('kept');
		});
	});

	it('keeps a vault deleted here in which another device writes', async () => {
		const page = await interrupted();
		const { id, vaultId } = await find(page, 'Two');
		await page.store.deleteVault(vaultId);
		const { epoch } = server.data.data.vaults.get(vaultId)!;
		const { k, d } = items().get(id)!;
		const added = randomId();
		server.data.handle('changes', {
			epochs: { [vaultId]: epoch },
			changes: [
				{
					kind: 'item',
					id: added,
					revision: 0,
					v: vaultId,
					k,
					d,
					t: null,
				},
			],
		});
		await go(page);
		expect(await place()).toBe('server');
		expect(vaults()).toHaveLength(2);
		expect(items().get(added)!.k).toBe(k);
	});

	describe('goes on after an old backup of the server', () => {
		// Its keys are older than those known here
		const restore = (data: ReturnType<typeof server.data.snapshot>) => {
			server.data.restore(data);
			server.data.data.keys!.revision -= 10;
		};
		beforeEach(() => {
			server.data.seconds = 100;
		});

		it('with everything', async () => {
			const page = await interrupted();
			const before = await titles(page);
			restore(server.data.snapshot());
			await go(page);
			expect(await titles(page)).toEqual(before);
			expect(live()).toHaveLength(5);
		});

		it('and does not take its older versions silently', async () => {
			const page = await interrupted();
			const old = server.data.snapshot();
			await edit(page, 'One', { title: 'Edited' });
			await interrupt(page);
			restore(old);
			await go(page);
			expect(await titles(page)).toContain('Edited');
			expect(await titles(page)).not.toContain('One');
		});

		it('and does not say that nothing is left', async () => {
			const page = await interrupted();
			restore(server.data.snapshot());
			await interruptAtCheck(page);
			await expect(page.move.cancel()).resolves.toBe('kept');
			expect(live()).toHaveLength(5);
		});
		it('nor right after it has dropped its copy', async () => {
			const page = await interrupted();
			// The account was there before
			const { created, alone, ...move } = (await moveItem.getValue()) as {
				created?: true;
				alone?: true;
			};
			expect([created, alone]).toEqual([true, true]);
			await moveItem.setValue(move as never);
			restore(server.data.snapshot());
			server.intercept = ({ method, path }) => {
				if (method === 'GET' && path.endsWith('/keys/me'))
					throw new TypeError('lost');
			};
			await expect(go(page)).rejects.toThrow('unreachable');
			server.intercept = () => {};
			await expect(page.move.cancel()).resolves.toBe('kept');
		});
		const interruptAtCheck = async (page: Page) => {
			const stop = new AbortController();
			whileChecking(() => stop.abort());
			await expect(go(page, stop.signal)).rejects.toMatchObject({
				name: 'AbortError',
			});
			server.after = () => {};
		};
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
				const view = await openConflicts();
				const [merge] = view.merges.value!;
				expect(merge).toMatchObject({
					mine: { content: { title: 'Here' } },
					theirs: { content: { title: 'There' } },
				});
				await view.settle(merge, { title: 'theirs' });
				await go(page);
				expect(await titles(page)).toEqual(
					expect.arrayContaining(['There', 'Only here', 'Only there'])
				);
				expect(await titles(page)).not.toContain('Here');
				expect(await vaultData('sync')).toEqual({});
			});
		});

		it('keeps what was not in conflict, whatever is chosen', async () => {
			const { one, old } = await twoDevices();
			const first = await reopen();
			await first.store.load();
			const vaultId = first.store.vaults.value.find(
				({ name }) => name === 'Private'
			)!.id;
			const tag = (name: string) => [{ name, color: 'red' as never }];
			await first.store.save(
				{ ...one, title: 'There', vaultId } as never,
				tag('there')
			);
			await runSync();
			await browser.storage.sync.set(old);
			await onOtherDevice(async () => {
				await browser.storage.local.set({
					savingMethod: 'browsercloud',
				});
				const page = await openPage();
				await page.auth.unlock(PASSWORD);
				await page.store.load();
				await page.store.save(
					{ ...one, title: 'Here', vaultId } as never,
					tag('here')
				);
				await signIn(server);
				await expect(go(page)).rejects.toMatchObject({
					code: 'conflicts',
				});
				const view = await openConflicts();
				await view.settle(view.merges.value![0], { title: 'theirs' });
				await go(page);
				await page.store.load();
				const names = new Map(
					page.store.tags.value.map(({ id, name }) => [id, name])
				);
				const after = page.store.items.value.find(
					({ id }) => id === one.id
				) as { title: string; tags: string[] };
				expect(after.title).toBe('There');
				expect(after.tags.map((id) => names.get(id)).sort()).toEqual([
					'here',
					'there',
				]);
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
		expect(await titles(page)).toEqual(['Folder', 'Inside', 'One']);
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

// Several devices with one browser cloud
describe('a removal at the source', () => {
	it('is not passed on if another device has moved everything', async () => {
		const page = await interrupted('browsercloud');
		const before = await titles(page);
		const old = await vaultData('sync');
		await moveOnOther();
		expect(live()).toHaveLength(5);
		await browser.storage.sync.set(withoutEntries(old));
		await go(page);
		expect(live()).toHaveLength(5);
		expect(vaults()).toHaveLength(2);
		expect(await place()).toBe('server');
		expect(await titles(page)).toEqual(before);
	});

	it('nor if that one was there first', async () => {
		const page = await filled('browsercloud');
		const old = await vaultData('sync');
		await moveOnOther();
		await browser.storage.sync.set(old);
		server.after = ({ path }) => {
			if (path.endsWith('/pending')) throw new TypeError('lost');
		};
		await expect(go(page)).rejects.toThrow('unreachable');
		server.after = () => {};
		// The answer had arrived in another run
		await moveItem.setValue({
			...(await moveItem.getValue()),
			revision: server.data.data.keys!.revision,
		} as never);
		await browser.storage.sync.clear();
		await browser.storage.sync.set(withoutEntries(old));
		await go(page);
		expect(live()).toHaveLength(5);
	});

	it('nor if that one comes between the plan and the request', async () => {
		const page = await interrupted();
		await erase(page, 'One');
		let asked = 0;
		server.intercept = ({ path, body }) => {
			const { changes } = (body ?? {}) as {
				changes?: { kind: string }[];
			};
			if (!path.endsWith('/changes')) return;
			if (!changes!.some(({ kind }) => kind === 'deleteItem')) return;
			if (++asked === 1) server.data.data.keys!.revision++;
		};
		await go(page);
		expect(asked).toBeGreaterThan(0);
		// Rather back than gone
		expect(live()).toHaveLength(5);
		expect(await titles(page)).toContain('One');
	});

	it('is passed on as long as nobody else is there', async () => {
		const page = await interrupted('browsercloud');
		await erase(page, 'One');
		await go(page);
		expect(live()).toHaveLength(4);
		expect(await titles(page)).not.toContain('One');
	});

	it('takes the account first, so that no part looks complete', async () => {
		const page = await filled('browsercloud');
		const remove = vi.spyOn(browser.storage.sync, 'remove');
		await go(page);
		const [[first], [rest]] = remove.mock.calls as unknown as string[][][];
		expect([first].flat()).toEqual([
			expect.stringMatching(/^wl1:account:/),
		]);
		expect(rest).toHaveLength(7);
	});

	it('shows what stays behind if it ends after the account', async () => {
		const page = await filled('browsercloud');
		const before = await titles(page);
		const { sync } = browser.storage;
		const real = sync.remove.bind(sync) as never;
		const remove = vi.spyOn(sync, 'remove');
		remove
			.mockImplementationOnce(real)
			.mockRejectedValueOnce(new Error('the browser has ended'));
		await go(page);
		expect(await titles(page)).toEqual(before);
		expect(Object.keys(await vaultData('sync'))).toHaveLength(7);
		await expect(page.move.vaultElsewhere()).resolves.toEqual({
			method: 'browsercloud',
			copy: true,
		});
	});

	it('leaves what another device has changed since', async () => {
		const page = await filled('browsercloud');
		const [key, record] = Object.entries(await vaultData('sync')).find(
			([key]) => key.startsWith('wl1:item:')
		)!;
		const real = set.getMockImplementation()!;
		set.mockImplementation(async (values) => {
			if ('savingMethod' in values)
				await browser.storage.sync.set({
					[key]: { ...(record as object), d: 'newer' },
				});
			return real(values);
		});
		await go(page);
		expect(Object.keys(await vaultData('sync'))).toEqual([key]);
	});

	it('leaves everything if the account has changed since', async () => {
		const page = await filled('browsercloud');
		const [key, record] = Object.entries(await vaultData('sync')).find(
			([key]) => key.startsWith('wl1:account:')
		)!;
		const real = set.getMockImplementation()!;
		set.mockImplementation(async (values) => {
			if ('savingMethod' in values)
				await browser.storage.sync.set({
					[key]: { ...(record as object), pending: 'newer' },
				});
			return real(values);
		});
		await go(page);
		expect(Object.keys(await vaultData('sync'))).toHaveLength(8);
	});
});

describe('entries without a readable vault', () => {
	const stray = { 'wl1:item:stray': { v: 'missing', k: 'k', d: 'd' } };
	const refused = { code: 'strays', keys: ['wl1:item:stray'] };

	it('are found before anything is sent', async () => {
		const page = await filled('browsercloud');
		await browser.storage.sync.set(stray);
		await expect(go(page)).rejects.toMatchObject(refused);
		expect(server.calls).toEqual([]);
		expect(await place()).toBe('browsercloud');
		expect(await moveItem.getValue()).toBeNull();
		await page.store.remove('stray');
		await go(page);
		expect(live()).toHaveLength(5);
	});

	it('and again before the place changes', async () => {
		const page = await filled('browsercloud');
		whileChecking(() => browser.storage.sync.set(stray));
		await expect(go(page)).rejects.toMatchObject(refused);
		expect(await place()).toBe('browsercloud');
		expect(await vaultData('sync')).toMatchObject(stray);
		// Its vault has arrived
		await browser.storage.sync.remove('wl1:item:stray');
		await go(page);
		expect(await place()).toBe('server');
	});

	it.each([
		['is damaged', { account: 5 }],
		['has lost its key', { key: 'k' }],
	])('also those whose vault %s', async (_, damage) => {
		const page = await interrupted();
		const { id, vaultId } = await find(page, 'Two');
		const key = `wl1:vault:${vaultId}`;
		const { [key]: record } = await vaultData('local');
		await browser.storage.local.set({
			[key]: { ...(record as object), ...damage },
		});
		await expect(go(page)).rejects.toMatchObject({
			code: 'strays',
			keys: [`wl1:item:${id}`],
		});
		// Neither is it taken for a removal
		expect(vaults()).toHaveLength(2);
		expect(live()).toHaveLength(5);
		await browser.storage.local.set({ [key]: record });
		await go(page);
		expect(live()).toHaveLength(5);
	});

	it('but not those of another account', async () => {
		const page = await filled();
		await browser.storage.local.set({
			'wl1:vault:other': { account: 'other', key: 'k', name: 'n' },
			'wl1:item:other': { v: 'other', k: 'k', d: 'd' },
		});
		await go(page);
		expect(Object.keys(await vaultData('local'))).toHaveLength(2);
	});
});

describe('the last look', () => {
	it('takes an edit made during it', async () => {
		const page = await filled();
		const other = await openPage();
		whileChecking(() => edit(other, 'One', { title: 'Edited' }));
		await go(page);
		expect(await titles(page)).toContain('Edited');
		expect(await titles(page)).not.toContain('One');
	});

	it('needs the copy to have what the server has', async () => {
		const page = await filled();
		const id = randomId();
		let isFirst = true;
		server.intercept = (call) => {
			if (!isFirst || !isCheck(call)) return;
			isFirst = false;
			const [{ v, k, d }] = live();
			const { epoch } = server.data.data.vaults.get(v)!;
			const change = { kind: 'item', id, revision: 0, v, k, d, t: null };
			server.data.handle('changes', {
				epochs: { [v]: epoch },
				changes: [change],
			});
		};
		await go(page);
		expect(isFirst).toBe(false);
		expect((await copy()).map(([key]) => key)).toContain(
			`srv:wl1:item:${id}`
		);
	});

	it('does not end with something in the queue', async () => {
		const page = await filled();
		whileChecking(async () => {
			const [key, record] = (await copy()).find(([key]) =>
				key.startsWith('srv:wl1:item:')
			)!;
			await browser.storage.local.set({
				[key.replace('srv:', 'srv:mark:')]: {
					revision: 0,
					base: null,
					sent: record,
				},
				'srv:stamp': 'other',
			});
		});
		await go(page);
		expect(await readPending()).toEqual({});
	});

	it('stops right before the change of the place', async () => {
		const page = await filled();
		const stop = new AbortController();
		let isChecked = false;
		whileChecking(() => void (isChecked = true));
		const { local } = browser.storage;
		const get = (local.get as unknown as Mock).getMockImplementation()!;
		vi.spyOn(local, 'get').mockImplementation((async (keys: string) => {
			// What it has taken is read under the locks only
			if (isChecked && keys === 'srv:moved') stop.abort();
			return get(keys) as unknown;
		}) as never);
		await expect(go(page, stop.signal)).rejects.toMatchObject({
			name: 'AbortError',
		});
		expect(await place()).toBe('local');
		await expect(page.move.cancel()).resolves.toBe('removed');
		expect(live()).toEqual([]);
		expect(await page.list()).toHaveLength(4);
	});

	it('says so if it was too late to cancel', async () => {
		const page = await filled();
		const stop = new AbortController();
		const real = set.getMockImplementation()!;
		let cancelled: Promise<string> | undefined;
		set.mockImplementation(async (values) => {
			if ('savingMethod' in values) {
				stop.abort();
				cancelled = page.move.cancel();
			}
			return real(values);
		});
		await go(page, stop.signal);
		await expect(cancelled).resolves.toBe('done');
		expect(await place()).toBe('server');
		expect(await loginItem.getValue()).not.toBeNull();
		expect(live()).toHaveLength(5);
	});
});

describe('cancelled', () => {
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

	it('nor after the answer to its own account was lost', async () => {
		const page = await filled('browsercloud');
		const old = await vaultData('sync');
		server.after = ({ method, path }) => {
			if (method === 'POST' && path.endsWith('/keys/me'))
				throw new TypeError('lost');
		};
		await expect(go(page)).rejects.toThrow('unreachable');
		server.after = () => {};
		await moveOnOther();
		await browser.storage.sync.set(old);
		server.intercept = ({ path }) => {
			if (path.endsWith('/pending')) throw new TypeError('lost');
		};
		await expect(go(page)).rejects.toThrow('unreachable');
		server.intercept = () => {};
		await expect(page.move.cancel()).resolves.toBe('kept');
		expect(live()).toHaveLength(5);
	});

	it('nor what one relies on from the middle of it on', async () => {
		const page = await interrupted();
		// Not everything is its own, so it goes entry by entry
		const [{ v, k, d }] = live();
		const { epoch } = server.data.data.vaults.get(v)!;
		const id = randomId();
		server.data.handle('changes', {
			epochs: { [v]: epoch },
			changes: [{ kind: 'item', id, revision: 0, v, k, d, t: null }],
		});
		server.intercept = ({ path }) => {
			// Claimed between the look and the request
			if (path.endsWith('/changes')) server.data.data.keys!.revision++;
		};
		await expect(page.move.cancel()).resolves.toBe('kept');
		expect(live()).toHaveLength(6);
	});

	it('removes nothing if the vaults are gone here', async () => {
		const page = await interrupted('browsercloud');
		await browser.storage.sync.clear();
		await expect(page.move.cancel()).resolves.toBe('kept');
		expect(live()).toHaveLength(5);
	});

	it('removes nothing with another login', async () => {
		const page = await interrupted();
		const login = (await loginItem.getValue())!;
		await loginItem.setValue({ ...login, email: 'b@example.com' });
		server.calls.length = 0;
		await expect(page.move.cancel()).rejects.toMatchObject({
			code: 'otherLogin',
		});
		expect(server.calls).toEqual([]);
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
				: vi.spyOn(area as { set(v: unknown): unknown }, name as 'set');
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

// The browser ends, or the connection, at every single point
describe('interrupted anywhere', () => {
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

// Another device has deleted the account, and this one was offline since
function emptied() {
	const { data } = server.data;
	data.resets.add(data.keys!.accountId);
	data.keys = null;
	data.vaults.clear();
	data.items.clear();
}

describe('what was never sent when the server was emptied', () => {
	async function stopped() {
		const page = await filled();
		await go(page);
		await page.add(named('Unsent'));
		emptied();
		await runSync();
		return page;
	}

	const rename = async (page: Page, title: string, to: string) => {
		await page.store.load();
		const item = page.store.items.value.find(
			(i) => i.type === 'bookmark' && i.title === title
		)!;
		await page.store.save({ ...item, title: to } as never);
	};

	it('stays with all the rest in this browser, without the server', async () => {
		const page = await stopped();
		const before = await titles(page);
		expect(before).toContain('Unsent');
		await expect(page.move.fromServer('local')).rejects.toMatchObject({
			code: 'stopped',
		});
		server.calls.length = 0;
		await page.move.keepHere();
		expect(await place()).toBe('local');
		expect(page.app.state.value).toBe('open');
		expect(await titles(page)).toEqual(before);
		expect(await copy()).toEqual([]);
		expect(await loginItem.getValue()).toBeNull();
		expect(await statusItem.getValue()).toEqual({});
		expect(server.calls.map(({ path }) => path)).toEqual([
			'/api/auth/sign-out',
		]);
		const next = await reopen();
		expect(await titles(next)).toEqual(before);

		// The user can move there again, and the next reset asks again
		await signIn(server);
		await go(next);
		expect(live().length).toBeGreaterThan(before.length);
		await next.add(named('Unsent again'));
		emptied();
		await runSync();
		await next.move.keepHere();
		expect(await titles(next)).toEqual([...before, 'Unsent again'].sort());
	});

	it('stays if the browser ends at any point of it', async () => {
		for (let n = 1; ; n++) {
			closePages();
			vi.restoreAllMocks();
			fakeBrowser.reset();
			({ set } = keepNull());
			server = new TestServer();
			const page = await stopped();
			const before = await titles(page);
			const isBroken = await breakAt('write', n, () =>
				page.move.keepHere()
			);
			const next = await reopen();
			expect(await titles(next)).toEqual(before);
			if ((await place()) === 'server') await next.move.keepHere();
			expect(await place()).toBe('local');
			expect(await titles(next)).toEqual(before);
			// What is left of the copy is known, holds nothing more, and is
			// never sent
			if ((await copy()).length > 0) {
				const { knownLosses } =
					await import('../composables/useServer');
				expect([...(await knownLosses())]).toEqual([]);
				await next.move.forgetServer();
			}
			expect(await copy()).toEqual([]);
			expect(live()).toEqual([]);
			if (!isBroken) {
				expect(n).toBeGreaterThan(3);
				break;
			}
		}
	}, 120_000);

	it('leaves other vaults in this browser alone', async () => {
		const page = await stopped();
		const before = await titles(page);
		await browser.storage.local.set(OTHER);
		await page.move.keepHere();
		expect(await titles(page)).toEqual(before);
		expect(await vaultData('local')).toMatchObject(OTHER);
	});

	it('lets the user choose where this browser has another version', async () => {
		const page = await filled();
		const old = await vaultData('local');
		await go(page);
		await rename(page, 'One', 'Unsent');
		emptied();
		await runSync();
		await browser.storage.local.set(old);
		await expect(page.move.keepHere()).rejects.toMatchObject({
			code: 'conflicts',
		});
		expect(await place()).toBe('server');
		const { useConflicts } = await import('../composables/useConflicts');
		const source = page.move.copyConflicts('local');
		const view = useConflicts(source);
		await view.refresh();
		await view.settle(view.merges.value![0], { title: 'mine' });
		await page.move.keepHere(source);
		expect(await titles(page)).toContain('Unsent');
		expect(await titles(page)).not.toContain('One');
	});

	it('waits until the user has chosen between two versions', async () => {
		const id = randomId();
		const page = await filled();
		await page.add(named('Both', id));
		await go(page);
		await onOtherDevice(async () => {
			const other = await unlockOnOther();
			await rename(other, 'Both', 'Theirs');
			await runSync();
		});
		const next = await reopen();
		await rename(next, 'Both', 'Mine');
		await runSync();
		const view = await openConflicts();
		await vi.waitFor(() => expect(view.merges.value).toHaveLength(1));
		emptied();
		await runSync();

		const { LossError } = await import('../composables/useServer');
		const refused = await next.move
			.keepHere()
			.catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(LossError);
		expect(await place()).toBe('server');
		await view.refresh();
		await view.keepBoth(view.merges.value![0]);
		await next.move.keepHere();
		expect(await titles(next)).toEqual(
			expect.arrayContaining(['Mine', 'Theirs'])
		);
	});

	// Changed on both devices, and the vaults deleted on the server then.
	// `between`: before that, on this one.
	async function withConflict(between: (page: Page, id: string) => unknown) {
		const id = randomId();
		const page = await filled();
		await page.add(named('Both', id));
		await go(page);
		await onOtherDevice(async () => {
			const other = await unlockOnOther();
			await rename(other, 'Both', 'Theirs');
			await runSync();
		});
		const next = await reopen();
		await rename(next, 'Both', 'Mine');
		await runSync();
		const { useSync } = await import('../composables/useSync');
		const { conflicts } = useSync();
		await vi.waitFor(() => expect(conflicts.value).toHaveLength(1));
		await between(next, id);
		emptied();
		await runSync();
		return next;
	}

	it('comes back if it was deleted here and changed elsewhere', async () => {
		const page = await withConflict((next, id) => next.store.remove(id));
		expect(await titles(page)).not.toContain('Theirs');
		await page.move.keepHere();
		expect(await titles(page)).toContain('Theirs');
	});

	it('stays without the version of another device which does not open here', async () => {
		const page = await withConflict(() => {});
		const { useSyncNotice } = await import('../composables/useSyncNotice');
		const { conflicts, notKept } = useSyncNotice();
		expect(notKept.value).toBe(false);
		// The vault of another entry, whose key is a new one there
		const store = createReplicaStore();
		const { records, vaults } = await store.read();
		const id = [...vaults.keys()].find(
			(vault) => vault !== page.store.vaults.value[0].id
		)!;
		const record = records.get(`wl1:vault:${id}`)!;
		await browser.storage.local.set({
			[`srv:mark:wl1:vault:${id}`]: {
				revision: 1,
				base: record,
				theirs: { record: { ...record, key: 'other' }, revision: 2 },
			},
			[`srv:conflict:${id}`]: { key: `wl1:vault:${id}`, at: 1 },
			'srv:stamp': randomId(),
		});
		// First the one which the user can decide
		await vi.waitFor(() => expect(notKept.value).toBe(true));
		expect([...conflicts.value]).toHaveLength(1);
		await expect(page.move.keepHere()).rejects.toThrow();
		const view = await openConflicts();
		await view.keepBoth(view.merges.value![0]);
		await vi.waitFor(() => expect(conflicts.value.size).toBe(0));
		expect(notKept.value).toBe(true);
		const before = await titles(page);
		await page.move.keepHere();
		expect(await place()).toBe('local');
		expect(await titles(page)).toEqual(before);
	});

	it('is kept only if the server was emptied, with the keys of now', async () => {
		const page = await filled();
		await go(page);
		await expect(page.move.keepHere()).rejects.toMatchObject({
			code: 'changed',
		});
		expect(await place()).toBe('server');
		await page.add(named('Unsent'));
		emptied();
		await runSync();
		const id = page.auth.accountId.value!;
		const key = `srv:before:${id}`;
		await browser.storage.local.set({ [key]: { account: id } });
		await expect(page.move.keepHere()).rejects.toMatchObject({
			code: 'notOpened',
		});
		expect(await place()).toBe('server');
		await browser.storage.local.remove(key);
		await page.move.keepHere();
		expect(await place()).toBe('local');
	});

	it('is kept from a move which another device has cancelled', async () => {
		const swap = async (data: object) => {
			closePages();
			const own = await all();
			await browser.storage.session.clear();
			await browser.storage.local.clear();
			await browser.storage.local.set(data);
			return own;
		};
		await interrupted();
		const first = await swap({});
		const second = await unlockOnOther();
		const before = await titles(second);
		await second.add(named('Unsent'));
		const own = await swap(first);
		await expect((await reopen()).move.cancel()).resolves.toBe('removed');
		await swap(own);

		const page = await reopen();
		await expect(runSync()).resolves.toMatchObject({ reset: true });
		await page.move.keepHere();
		expect(await titles(page)).toEqual([...before, 'Unsent'].sort());
		expect(live()).toEqual([]);
	});

	it('is nothing: then the copy goes as before', async () => {
		const page = await filled();
		await go(page);
		await runSync();
		emptied();
		await runSync();
		expect(await copy()).toEqual([]);
		await vi.waitFor(() => expect(page.app.state.value).toBe('setup'));
	});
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

	it('counts the days of the trash here from then on', async () => {
		const page = await onServer();
		const trashed = async () => {
			await page.store.load();
			return page.store.trash.value.length;
		};
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * DAY });
		await page.app.lock();
		await page.auth.unlock(PASSWORD);
		await purgeExpired();
		expect(await trashed()).toBe(1);

		await expect(page.move.fromServer('local')).resolves.toBe('done');
		await purgeExpired();
		expect(await trashed()).toBe(0);
		expect(await titles(page)).toContain('One');
	});

	it('deletes it there also right after a change', async () => {
		const page = await onServer();
		await page.add(named('Just now'));
		await expect(page.move.fromServer('local')).resolves.toBe('done');
		expect(await titles(page)).toContain('Just now');
		expect(server.data.data.keys).toBeNull();
		expect(await moveItem.getValue()).toBeNull();
	});

	it('lets the user choose where the new place has another version', async () => {
		const page = await filled('local');
		const old = await vaultData('local');
		await edit(page, 'One', { title: 'Newer' });
		await go(page);
		await browser.storage.local.set(old);
		await expect(page.move.fromServer('local')).rejects.toMatchObject({
			code: 'conflicts',
		});
		expect(await place()).toBe('server');
		expect(server.data.data.keys).not.toBeNull();

		const { useConflicts } = await import('../composables/useConflicts');
		const source = page.move.copyConflicts('local');
		const view = useConflicts(source);
		await view.refresh();
		expect(view.merges.value).toHaveLength(1);
		await view.settle(view.merges.value![0], { title: 'mine' });
		await expect(page.move.fromServer('local', source)).resolves.toBe(
			'done'
		);
		expect(await titles(page)).toContain('Newer');
		expect(await titles(page)).not.toContain('One');
	});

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
					persistAcrossSessions: true,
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

	it('deletes nothing with another login, and forgets nothing', async () => {
		const page = await onServer();
		server.intercept = ({ method }) => {
			if (method === 'DELETE') throw new TypeError('lost');
		};
		await expect(page.move.fromServer('local')).resolves.toBe('kept');
		server.intercept = () => {};
		const login = (await loginItem.getValue())!;
		await loginItem.setValue({ ...login, email: 'b@example.com' });
		server.calls.length = 0;
		const other = { code: 'otherLogin' };
		await expect(page.move.erase()).rejects.toMatchObject(other);
		// Nor does a move to another account take its place
		await expect(go(page)).rejects.toMatchObject({ code: 'notErased' });
		expect(server.calls).toEqual([]);
		expect(await moveItem.getValue()).toMatchObject({ step: 'erase' });
	});

	describe('and back again, cancelled, with the old data still there', () => {
		async function backAgain() {
			const page = await onServer();
			server.intercept = ({ method }) => {
				if (method === 'DELETE') throw new TypeError('lost');
			};
			await expect(page.move.fromServer('local')).resolves.toBe('kept');
			server.intercept = () => {};
			return page;
		}

		it.each([
			['before anything was asked', /keys\/me$/],
			['after the first look', /pending$/],
		])('still knows of it (%s)', async (_, path) => {
			const page = await backAgain();
			const note = await moveItem.getValue();
			server.intercept = (call) => {
				if (path.test(call.path)) throw new TypeError('lost');
			};
			await expect(go(page)).rejects.toThrow('unreachable');
			server.intercept = () => {};
			await expect(page.move.cancel()).resolves.toBe('kept');
			expect(live()).toHaveLength(5);
			expect(await moveItem.getValue()).toEqual(note);
			await page.move.erase();
			expect(server.data.data.keys).toBeNull();
			expect(await moveItem.getValue()).toBeNull();
			expect(await loginItem.getValue()).toBeNull();
		});

		it('says nothing of what is gone there', async () => {
			const page = await backAgain();
			server.intercept = ({ path }) => {
				if (path.endsWith('/pending')) throw new TypeError('lost');
			};
			await expect(go(page)).rejects.toThrow('unreachable');
			server.data.data.keys = null;
			await expect(page.move.cancel()).resolves.toBe('removed');
			expect(await moveItem.getValue()).toBeNull();
		});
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
