// The key of a shared vault is one which this device has accepted, or its successor
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	createOrgKey,
	createSharedVault,
	hashVaultKey,
	openItem,
	openVaultName,
	randomId,
	sealItem,
	sealLineage,
	sealVaultName,
	wrapVaultKey,
	type Lineage,
} from '@wirelock/core';
import { closePages, settable } from '../test/pages';
import { OrgServer, Person, idOf } from '../test/orgServer';
import {
	confirm,
	keyOf,
	proofFor,
	report,
	share,
	shown,
	warnings,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';
import { nameAnchor } from './anchors';
import { openVaults } from './open';
import { acceptVaultKey, readKnown } from './orgKeys';
import { ITEM, VAULT, readRecords } from './records';
import { createReplicaStore, removeCopy, serverArea } from './serverArea';
import { saveAnchors, openKnown, readOrgs } from './sharedKeys';
import { runSync } from './syncRunner';

let org: OrgServer;
let ann: Person;
let id: string;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	org = new OrgServer();
	ann = await join('ann', 'owner');
	await work(ann);
	id = await share('Secret', ann, { 'member:ann': 'manage' });
	await work(ann);
	await confirm(ann);
	expect(vault().grants.has('org')).toBe(true);
	expect(await shown(ann)).toEqual([['Secret', 'In Secret']]);
	org.writes.length = 0;
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function join(name: string, role?: 'owner' | 'admin' | 'member') {
	const person = await Person.create(name, org);
	org.join(name, role);
	return person;
}
const vault = (which = id) => org.vaults.get(which)!;
const markStale = () =>
	Object.assign(vault(), {
		stale: true,
		revision: vault().revision + 1,
		seq: vault().seq + 1,
	});
const openedBy = (person: Person) =>
	person.on(async () =>
		(await openVaults(await readRecords(serverArea), person.opened)).get(id)
	);
const noteOf = (title: string) => ({
	...{ type: 'note' as const, title, content: 'secret' },
	...{ parentId: null, createdAt: 1 },
});

// Written on the device, and not sent yet
async function write(person: Person, title: string): Promise<string> {
	const { key, version = 1 } = (await openedBy(person))!;
	const item = randomId();
	const sealed = await sealItem(id, key, item, noteOf(title), version);
	await person.on(() =>
		createReplicaStore().apply(() => ({
			records: new Map([[ITEM + item, { ...sealed, kv: version }]]),
			marks: new Map([[ITEM + item, { revision: 0, base: null }]]),
		}))
	);
	return item;
}

async function rename(person: Person, title: string) {
	const { key, version = 1 } = (await openedBy(person))!;
	const name = await sealVaultName(id, version, key, title);
	await person.on(() =>
		createReplicaStore().apply(({ records }) => {
			const base = records.get(VAULT + id)!;
			return {
				records: new Map([[VAULT + id, { ...base, name }]]),
				marks: new Map([[VAULT + id, { revision: 1, base }]]),
			};
		})
	);
}

// Every name of the vault which a device has sent and which opens with that key
async function namesSent(person: Person, key: CryptoKey): Promise<string[]> {
	const sent = person.server.calls
		.filter(({ path }) => path === '/api/v1/changes')
		.flatMap(({ body }) => (body as { changes: Sent[] }).changes);
	const found = await Promise.all(
		sent.flatMap(({ name }) =>
			name
				? [1, 2, 3].map((version) =>
						openVaultName(id, version, key, name).catch(() => [])
					)
				: []
		)
	);
	return found.flat();
}
interface Sent {
	name?: string;
}

// The server gives Ann a key which it knows, from a member whom it has invented.
// `more`: what it says of the vault with it
async function plant(version: number, more: object = {}, who = 'eve') {
	const eve = await createOrgKey();
	org.join(who);
	const { publicKey } = eve;
	Object.assign(org.members.get(who)!, {
		...{ key: { keyId: 1, publicKey, wrap: 'x', stale: false } },
		lastKeyId: 1,
	});
	const planted = await createSharedVault('Secret', id);
	const { publicKey: to } = org.members.get('ann')!.key!;
	const wrap = await wrapVaultKey(id, version, planted.raw, eve, to);
	const grant = { right: 'manage' as const, from: eve.publicKey, wrap };
	vault().grants.clear();
	vault().grants.set('member:ann', {
		...grant,
		proof: await proofFor(org, 'member:ann', { ...planted, version }),
	});
	Object.assign(vault(), {
		...{ version, stale: false },
		name: await sealVaultName(id, version, planted.key, 'Secret'),
		...{ seq: vault().seq + 1, revision: vault().revision + 1 },
		...more,
	});
	return planted.key;
}

// Titles of what opens with a key which the server knows
async function readable(key: CryptoKey): Promise<string[]> {
	const found = await Promise.all(
		[...org.items.values()].map(({ id: item, v, k, d, kv }) =>
			openItem(item, { v, k: k!, d: d! }, key, kv).then(
				(content) => (content as { title: string }).title,
				() => []
			)
		)
	);
	return found.flat();
}

describe('a vault key which the server has planted', () => {
	it.each([
		['the same version', 1],
		['the next version', 2],
	])('gets nothing with another epoch: %s', async (_, version) => {
		const key = await plant(version, {
			...{ epoch: idOf('other'), seq: 1, revision: 1 },
		});
		org.items.clear();
		org.writes.length = 0;
		await work(ann);
		await work(ann);
		expect(await readable(key)).toEqual([]);
		expect(org.items.size).toBe(0);
		expect(await shown(ann)).toEqual([]);
		expect(await warnings(ann)).toEqual([
			expect.objectContaining({ reason: 'vaultKey' }),
		]);
		expect(org.writes.filter(({ path }) => path.includes(id))).toEqual([]);
	});

	it.each([
		['the same version', 1],
		['the next version', 2],
	])('gets no unsent change in one epoch: %s', async (_, version) => {
		const item = await write(ann, 'Unsent');
		await rename(ann, 'New name');
		const key = await plant(version);
		await work(ann);
		await work(ann);
		expect(await readable(key)).toEqual([]);
		expect(await namesSent(ann, key)).toEqual([]);
		expect(org.items.has(item)).toBe(version === 1);
		expect(await openedBy(ann)).toBeUndefined();
		expect((await warnings(ann)).map(({ reason }) => reason)).toEqual([
			'vaultKey',
		]);
	});

	it('gets no renewal', async () => {
		const key = await plant(2, { stale: true });
		await work(ann);
		await work(ann);
		expect(vault().version).toBe(2);
		expect((await report(ann))!.stale).toEqual([
			expect.objectContaining({ id, reason: 'closed' }),
		]);
		expect(await readable(key)).toEqual([]);
		expect(org.writes.filter(({ path }) => path.includes(id))).toEqual([]);
	});
});

// Ann, or whoever is given, renews the key so many times
async function renew(times: number, by = ann) {
	for (let n = 0; n < times; n++) {
		const { version } = vault();
		markStale();
		await work(by);
		expect(vault()).toMatchObject({ version: version + 1, stale: false });
	}
}
const reasons = async (person: Person) =>
	(await warnings(person)).map(({ reason }) => reason);
async function accept(person: Person) {
	const [{ vault: key }] = await warnings(person);
	await person.on(() => acceptVaultKey(person.opened, org.id, key!));
	await work(person);
}
const VAULT_KEYS = 'srv:vaultKeys';

describe('a successor is taken without a click', () => {
	async function withBob() {
		const bob = await join('bob');
		await work(bob);
		await work(ann);
		id = await share('Of both', ann, {
			'member:ann': 'manage',
			'member:bob': 'write',
		});
		await work(ann);
		await work(bob);
		expect((await shown(bob)).flat()).toContain('In Of both');
		return bob;
	}

	it('by a device which was offline for three', async () => {
		const bob = await withBob();
		const item = await write(bob, 'Unsent');
		await renew(3);
		await work(bob);
		expect(await warnings(bob)).toEqual([]);
		expect(org.items.get(item)?.kv).toBe(4);
		expect(await shown(bob)).toEqual([['Of both', 'In Of both', 'Unsent']]);
		await work(ann);
		expect(await warnings(ann)).toEqual([]);
	});

	it('after the access was gone for two', async () => {
		const bob = await withBob();
		vault().grants.delete('member:bob');
		await renew(1);
		await work(bob);
		expect(await shown(bob)).toEqual([]);
		await renew(1);
		// Shared again with the key of now
		const now = (await openedBy(ann))!;
		const { raw } = await rawOf(ann);
		const me = await keyOf(ann);
		const { publicKey: to } = org.members.get('bob')!.key!;
		vault().grants.set('member:bob', {
			...{ right: 'write', from: me.publicKey },
			wrap: await wrapVaultKey(id, 3, raw, me, to),
			proof: await proofFor(org, 'member:bob', { id, ...now }),
		});
		org.touch();
		await work(bob);
		expect(await warnings(bob)).toEqual([]);
		expect(await shown(bob)).toEqual([['Of both', 'In Of both']]);
	});

	it('by another device of the person, new or not', async () => {
		const before = ann.otherDevice();
		await work(before);
		await renew(2);
		const after = ann.otherDevice();
		for (const device of [before, after]) {
			await work(device);
			expect(await warnings(device)).toEqual([]);
			expect(await shown(device)).toEqual([['Secret', 'In Secret']]);
		}
		// It passes on the whole lineage
		await renew(1, after);
		await work(before);
		await work(ann);
		for (const device of [before, ann])
			expect(await warnings(device)).toEqual([]);
	});

	it('after the own membership key was renewed', async () => {
		const bob = await withBob();
		for (let n = 0; n < 2; n++) {
			org.members.get('bob')!.key!.stale = true;
			await work(bob);
			await work(ann);
			await renew(1);
			await work(bob);
			expect(await warnings(bob)).toEqual([]);
		}
		expect(org.members.get('bob')!.key!.keyId).toBe(3);
		expect(await shown(bob)).toEqual([['Of both', 'In Of both']]);
	});
});

// With the raw key, as the pass has it
async function rawOf(person: Person) {
	const { openKeys, openShared } = await import('./sharedKeys');
	return person.on(async () => {
		const { orgs, states } = await readOrgs();
		const { vaults } = await readRecords(serverArea);
		const known = await openKnown(
			...([orgs[0], states.get(org.id)!, person.opened, vaults] as const)
		);
		if (typeof known === 'string') throw new Error(known);
		const keys = await openKeys(orgs[0], known);
		return (await openShared(id, vaults.get(id)!, known, keys))!;
	});
}

describe('the server cannot make a device forget the key', () => {
	const isRefused = async (key: CryptoKey) => {
		await work(ann);
		await work(ann);
		expect(await reasons(ann)).toEqual(['vaultKey']);
		expect(await shown(ann)).toEqual([]);
		expect(await readable(key)).toEqual([]);
	};

	it('by a lost access', async () => {
		await write(ann, 'Unsent');
		const { grants } = vault();
		const all = new Map(grants);
		grants.clear();
		org.touch();
		await work(ann);
		expect(await shown(ann)).toEqual([]);
		all.forEach((grant, to) => grants.set(to, grant));
		await isRefused(await plant(2));
	});

	it('by an organisation which is missing', async () => {
		await write(ann, 'Unsent');
		const spy = vi.spyOn(org, 'orgFor').mockReturnValue(undefined);
		await ann.on(runSync);
		spy.mockRestore();
		await isRefused(await plant(1, { epoch: idOf('other'), seq: 1 }));
	});

	it('by a new own membership key', async () => {
		org.members.get('ann')!.key!.stale = true;
		const bob = await join('bob');
		await work(bob);
		await work(ann);
		expect(org.members.get('ann')!.key!.keyId).toBe(2);
		await write(ann, 'Unsent');
		await isRefused(await plant(2));
	});

	it('while the pass never ends', async () => {
		id = await share('Another', ann, { 'member:ann': 'manage' });
		const { intercept } = ann.server;
		ann.server.intercept = (call) =>
			call.path.includes('/orgs/')
				? new Response('', { status: 500 })
				: intercept(call);
		// Shown by a page, and then something is written into it
		await ann.on(runSync);
		await write(ann, 'Unsent');
		ann.server.intercept = intercept;
		const key = await plant(2);
		await work(ann);
		expect(await reasons(ann)).toEqual(['vaultKey']);
		expect(await readable(key)).toEqual([]);
	});

	it('by a store of them which does not open', async () => {
		const { [VAULT_KEYS]: store } = await ann.on(() =>
			browser.storage.local.get<Record<string, Record<string, object>>>(
				VAULT_KEYS
			)
		);
		await ann.on(() =>
			browser.storage.local.set({
				[VAULT_KEYS]: {
					[org.id]: { ...store[org.id], sealed: 'wl1.x' },
				},
			})
		);
		await write(ann, 'Unsent').catch(() => {});
		await work(ann);
		expect(await reasons(ann)).toEqual(['vaultKey']);
		expect(await shown(ann)).toEqual([]);
		// One which is new to the device is no question
		const other = await share('New', ann, { 'member:ann': 'manage' });
		await work(ann);
		expect(await shown(ann)).toEqual([['New', 'In New']]);
		expect(await reasons(ann)).toEqual(['vaultKey']);
		await accept(ann);
		expect(await warnings(ann)).toEqual([]);
		expect((await shown(ann)).length).toBe(2);
		expect(other).not.toBe(id);
	});

	it.each(['none', 'of another key', 'without the known one'])(
		'with a lineage: %s',
		async (which) => {
			await write(ann, 'Unsent');
			const hash = await hashVaultKey(id, 1, new Uint8Array(32));
			const { key } = await createSharedVault('x');
			const planted = await plant(3);
			const list: Lineage = which === 'of another key' ? {} : { 1: hash };
			if (which !== 'none')
				vault().lineage = await sealLineage(
					...([id, 3] as const),
					...([
						which === 'of another key' ? key : planted,
						list,
					] as const)
				);
			await isRefused(planted);
		}
	);

	it('but it goes with the copy', async () => {
		await ann.on(async () => {
			await removeCopy();
			expect(await browser.storage.local.get(VAULT_KEYS)).toEqual({});
			// A page which was still opening something
			const { orgs, states } = await readOrgs();
			expect([orgs, states.size]).toEqual([[], 0]);
		});
	});
});

describe('a click', () => {
	it('accepts the key which was shown, and no other', async () => {
		const item = await write(ann, 'Unsent');
		await rename(ann, 'New name');
		await plant(2);
		await work(ann);
		const [{ vault: first }] = await warnings(ann);
		const second = await plant(2, {}, 'eva');
		await work(ann);
		await expect(
			ann.on(() => acceptVaultKey(ann.opened, org.id, first!))
		).rejects.toMatchObject({ code: 'changed' });
		expect(await reasons(ann)).toEqual(['vaultKey']);
		expect(org.items.get(item)).toBeUndefined();
		await accept(ann);
		expect(await warnings(ann)).toEqual([]);
		// Now it is sealed to that one, the name as well
		expect(await readable(second)).toEqual(['Unsent']);
		expect(await namesSent(ann, second)).toEqual(['New name']);
	});

	it('that comes late lets nothing else in', async () => {
		await plant(2);
		await work(ann);
		const [{ vault: first }] = await warnings(ann);
		await plant(2, {}, 'eva');
		await ann.on(runSync);
		await ann.on(() => acceptVaultKey(ann.opened, org.id, first!));
		await work(ann);
		expect(await reasons(ann)).toEqual(['vaultKey']);
		expect(await shown(ann)).toEqual([]);
	});

	it('is needed once after a restored backup', async () => {
		const other = ann.otherDevice();
		await work(other);
		const backup = {
			...{ ...vault(), grants: new Map(vault().grants) },
			items: structuredClone([...org.items]),
		};
		await renew(2);
		await write(ann, 'Unsent');
		const { items, ...before } = backup;
		Object.assign(vault(), before, { epoch: idOf('restored') });
		delete vault().lineage;
		org.items.clear();
		for (const [key, item] of items) org.items.set(key, item);
		for (let n = 0; n < 3; n++) {
			await work(ann);
			expect(await reasons(ann)).toEqual(['vaultOlder']);
			expect(await shown(ann)).toEqual([]);
			expect([...org.items.keys()]).toHaveLength(1);
		}
		await accept(ann);
		await work(ann);
		expect(await warnings(ann)).toEqual([]);
		expect(await shown(ann)).toEqual([['Secret', 'In Secret', 'Unsent']]);
		// From then on it goes by itself again, also elsewhere
		await renew(1);
		await work(other);
		expect(await warnings(other)).toEqual([]);
		expect(await shown(other)).toEqual([['Secret', 'In Secret', 'Unsent']]);
	});
});

describe('what a renewal takes', () => {
	it.each([
		['which is open', true, 'refused', []],
		['out of reach', false, 'closed', ['vaultKey']],
	])('gets no other key of a vault %s', async (_, isOpen, reason, asks) => {
		const bob = await join('bob');
		await work(bob);
		await work(ann);
		// What the server has planted is only in its answer
		const before = { ...vault(), grants: new Map(vault().grants) };
		const key = await plant(2);
		const { from, wrap } = vault().grants.get('member:ann')!;
		Object.assign(vault(), before, { seq: vault().seq + 1 });
		if (!isOpen) vault().grants.clear();
		await work(ann);
		org.members.get('ann')!.key!.stale = true;
		org.writes.length = 0;
		org.lie = (path, answer) =>
			path.endsWith('membership-key/renew')
				? {
						...(answer as object),
						vaults: [{ vaultId: id, keyVersion: 2, from, wrap }],
					}
				: answer;
		await work(ann);
		await work(ann);
		expect((await report(ann))!.stale[0]).toMatchObject({
			...{ kind: 'own', reason },
		});
		expect(await reasons(ann)).toEqual(asks);
		expect(
			org.writes.filter(({ path }) => path.endsWith('/renew'))
		).toEqual([]);
		expect(await readable(key)).toEqual([]);
		if (isOpen) return;
		// The click is all that it waits for
		org.lie = (_path, answer) => answer;
		await accept(ann);
		expect(org.members.get('ann')!.key!.keyId).toBe(2);
		expect(await warnings(ann)).toEqual([]);
	});

	it('goes on with a stale vault after the click', async () => {
		await plant(2, {
			...{ stale: true, epoch: idOf('other'), seq: 1, revision: 1 },
		});
		org.items.clear();
		await work(ann);
		expect(vault().version).toBe(2);
		await accept(ann);
		expect(vault()).toMatchObject({ version: 3, stale: false });
		expect(await warnings(ann)).toEqual([]);
	});
});

it('two pages do not accept two keys', async () => {
	await ann.on(async () => {
		const { orgs, states } = await readOrgs();
		const read = async () => {
			const known = await openKnown(
				...([orgs[0], states.get(org.id)!, ann.opened] as const),
				new Map()
			);
			if (typeof known === 'string') throw new Error(known);
			return known;
		};
		const [one, two] = [await read(), await read()];
		const { admit } = await import('./anchors');
		const vaults = await Promise.all(
			[1, 2].map(() => createSharedVault('x', idOf('new')))
		);
		const take = (known: typeof one, n: number) =>
			admit(known.anchors, idOf('new'), { ...vaults[n], version: 1 });
		expect(await take(one, 0)).toBe(true);
		expect(await take(two, 1)).toBe(true);
		expect(await saveAnchors(ann.opened, org.id, one)).toBe(true);
		expect(await saveAnchors(ann.opened, org.id, two)).toBe(false);
		// Told so, it refuses its own
		expect(await take(two, 1)).toBe(false);
		expect(await take(two, 0)).toBe(true);
	});
});

it('stores what was accepted while another one is being stored', async () => {
	await ann.on(async () => {
		const { orgs, states } = await readOrgs();
		const read = async () => {
			const known = await openKnown(
				...([orgs[0], states.get(org.id)!, ann.opened] as const),
				new Map()
			);
			if (typeof known === 'string') throw new Error(known);
			return known;
		};
		const known = await read();
		const { admit } = await import('./anchors');
		const take = async (name: string) =>
			admit(known.anchors, idOf(name), {
				...(await createSharedVault('x', idOf(name))),
				version: 1,
			});
		await take('one');
		const local = settable('local');
		const set = local.set.bind(local);
		vi.spyOn(local, 'set').mockImplementationOnce(async (data) => {
			await take('two');
			await set(data);
		});
		expect(await saveAnchors(ann.opened, org.id, known)).toBe(true);
		expect(await saveAnchors(ann.opened, org.id, known)).toBe(true);
		const { now } = (await read()).anchors;
		expect([...now.keys()]).toEqual(
			expect.arrayContaining([idOf('one'), idOf('two')])
		);
	});
});

it('forgets what was not stored if another page was faster', async () => {
	await ann.on(async () => {
		const { orgs, states } = await readOrgs();
		const read = async () => {
			const known = await openKnown(
				...([orgs[0], states.get(org.id)!, ann.opened] as const),
				new Map()
			);
			if (typeof known === 'string') throw new Error(known);
			return known;
		};
		const { admit } = await import('./anchors');
		const [slow, fast] = [await read(), await read()];
		const take = async ({ anchors }: typeof slow, name: string) =>
			admit(anchors, idOf(name), {
				...(await createSharedVault('x', idOf(name))),
				version: 1,
			});
		await take(slow, 'one');
		await take(slow, 'two');
		await take(fast, 'one');
		expect(await saveAnchors(ann.opened, org.id, fast)).toBe(true);
		expect(await saveAnchors(ann.opened, org.id, slow)).toBe(false);
		// Accepted once more by the next try, and stored then
		expect(slow.anchors.now.has(idOf('two'))).toBe(false);
		expect(slow.anchors.now.get(idOf('one'))).toEqual(
			fast.anchors.now.get(idOf('one'))
		);
		expect(await take(slow, 'two')).toBe(true);
		expect(await saveAnchors(ann.opened, org.id, slow)).toBe(true);
		expect((await read()).anchors.now.has(idOf('two'))).toBe(true);
	});
});

describe('the name of a vault', () => {
	const kept = () =>
		ann.on(async () => {
			const known = await readKnown(ann.opened, org.id);
			if (!known || typeof known === 'string') throw new Error();
			return known.anchors.now.get(id)?.name;
		});

	// By another device
	async function renamed(title: string) {
		const { key, version = 1 } = (await openedBy(ann))!;
		Object.assign(vault(), {
			name: await sealVaultName(id, version, key, title),
			...{ seq: vault().seq + 1, revision: vault().revision + 1 },
		});
	}

	it('is kept as last read, and follows each new one', async () => {
		expect(await kept()).toBe('Secret');
		await renamed('Marketing');
		await work(ann);
		expect(await kept()).toBe('Marketing');
		await renew(1);
		expect(await kept()).toBe('Marketing');
	});

	it('is never that of a refused key, and stays with an accepted one', async () => {
		await renamed('Marketing');
		await work(ann);
		await plant(2);
		await work(ann);
		expect(await reasons(ann)).toEqual(['vaultKey']);
		expect(await kept()).toBe('Marketing');
		const [{ vault: key }] = await warnings(ann);
		await ann.on(() => acceptVaultKey(ann.opened, org.id, key!));
		expect(await kept()).toBe('Marketing');
		await work(ann);
		// Read with the key which was accepted
		expect(await kept()).toBe('Secret');
	});

	it('decides nothing: another page may have stored another one', async () => {
		await ann.on(async () => {
			const read = async () => {
				const known = await readKnown(ann.opened, org.id);
				if (!known || typeof known === 'string') throw new Error();
				return known;
			};
			const [one, two] = [await read(), await read()];
			nameAnchor(one.anchors, id, 'One');
			nameAnchor(two.anchors, id, 'Two');
			expect(await saveAnchors(ann.opened, org.id, one)).toBe(true);
			expect(await saveAnchors(ann.opened, org.id, two)).toBe(true);
		});
		expect(await kept()).toBe('Two');
	});
});

describe('a name which does not open', () => {
	it('does not hide a planted key', async () => {
		await plant(2, { name: vault().name });
		await work(ann);
		expect(await reasons(ann)).toEqual(['vaultKey']);
		expect(await shown(ann)).toEqual([]);
	});

	// As long as the end of a membership can be taken back, its grant stays behind
	it('is no question with a grant that a renewal has left out', async () => {
		const { grants, version } = vault();
		const before = new Map(grants);
		const known = ann.otherDevice();
		await work(known);
		await renew(1);
		Object.assign(vault(), { grants: before, version });
		org.touch();
		for (const device of [known, ann.otherDevice()]) {
			await work(device);
			expect(await shown(device)).toEqual([]);
			expect(await reasons(device)).toEqual([]);
		}
	});
});
