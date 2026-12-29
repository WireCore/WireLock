import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	createOrgKey,
	openOrgKey,
	openProof,
	openTeamKey,
	openVaultKey,
	randomId,
	sealItem,
	sealVaultName,
	wrapVaultKey,
	type KeyPair,
} from '@wirelock/core';
import type { StoredRecord } from '@wirelock/client';
import { closePages } from '../test/pages';
import { OrgServer, Person, idOf } from '../test/orgServer';
import {
	addTeam,
	confirm,
	keyOf,
	proofFor,
	pass,
	report,
	share,
	shown,
	warnings,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';
import { openVaults } from './open';
import { retryRenewal, syncOrgKeys } from './orgKeys';
import { ITEM, VAULT, readRecords, type AnyVault } from './records';
import { hintOf, type StaleKey } from './renew';
import { createReplicaStore, serverArea } from './serverArea';
import { openKnown, readOrgs, saveKnown } from './sharedKeys';
import { runSync } from './syncRunner';

let org: OrgServer;
beforeEach(() => {
	fakeBrowser.reset();
	keepNull();
	org = new OrgServer();
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function join(name: string, role?: 'owner' | 'admin' | 'member') {
	const person = await Person.create(name, org);
	org.join(name, role);
	return person;
}

// Ann is the owner, Cem an admin, Bob a member and in a team with Ann. All are known
// to each other, and `Shared` is shared with everybody in some way.
async function begin() {
	const ann = await join('ann', 'owner');
	await work(ann);
	const bob = await join('bob');
	const cem = await join('cem', 'admin');
	await work(bob);
	await work(cem);
	await work(ann);
	await confirm(ann);
	await addTeam('team', ann, [bob]);
	await work(ann);
	const id = await share('Shared', ann, {
		'member:ann': 'manage',
		'team:team': 'write',
	});
	const all = [ann, bob, cem];
	for (let round = 0; round < 2; round++)
		for (const person of all) {
			await work(person);
			await confirm(person);
		}
	for (const person of all) {
		expect(await warnings(person)).toEqual([]);
		expect(await shown(person)).toEqual([['Shared', 'In Shared']]);
	}
	org.writes.length = 0;
	return { ann, bob, cem, id, all };
}

const isStale = () =>
	[
		...[...org.members.values()].map(({ key }) => key),
		...[org.orgKey, ...[...org.teams.values()].map(({ key }) => key)],
		...org.vaults.values(),
	].some((key) => key?.stale);

// Everybody has an open page for a while
async function settle(people: Person[]): Promise<void> {
	for (let n = 0; n < 8; n++) {
		for (const person of people) await work(person);
		if (!isStale()) break;
	}
	for (const person of people) await work(person);
	expect(isStale()).toBe(false);
}

const renewals = () =>
	org.writes
		.filter(({ path }) => path.endsWith('/renew'))
		.map(({ person, path }) => `${person} ${path.slice(8, -6)}`);
const vaultOf = (id: string) => org.vaults.get(id)!;
const markStale = (id: string) =>
	Object.assign(vaultOf(id), {
		stale: true,
		revision: vaultOf(id).revision + 1,
		seq: vaultOf(id).seq + 1,
	});
const stale = async (person: Person) => (await report(person))?.stale ?? [];
const noteOf = (title: string) => ({
	...{ type: 'note' as const, title, content: '' },
	...{ parentId: null, createdAt: 1 },
});
const pinOf = (person: Person, name: string) =>
	person.on(async () => {
		const { orgs, states } = await readOrgs();
		const known = await openKnown(
			orgs[0],
			states.get(org.id)!,
			person.opened,
			new Map()
		);
		if (typeof known === 'string') throw new Error(known);
		return known.pins[org.memberId(name)];
	});
const openVault = (person: Person, id: string) =>
	person.on(async () => {
		const records = await readRecords(serverArea);
		return (await openVaults(records, person.opened)).get(id)!;
	});

// Written by somebody with the key which `person` has open
async function put(person: Person, vault: string, title: string) {
	const id = idOf(title);
	const { key, version = 1 } = await openVault(person, vault);
	const sealed = await sealItem(vault, key, id, noteOf(title), version);
	const { seq } = Object.assign(vaultOf(vault), {
		seq: vaultOf(vault).seq + 1,
	});
	org.items.set(id, {
		...{ ...sealed, id, t: null, revision: 1, kv: version },
		...{ editedAt: 1, seq, moved: false },
	});
	return id;
}

// A change of the user on the device, not sent yet
async function edit(
	person: Person,
	vault: string,
	title: string,
	id = randomId()
) {
	const { key, version } = await openVault(person, vault);
	const sealed = await sealItem(vault, key, id, noteOf(title), version);
	const record: StoredRecord = { ...sealed, kv: version };
	await person.on(() =>
		createReplicaStore().apply((now) => ({
			records: new Map([[ITEM + id, record]]),
			marks: new Map([
				[
					ITEM + id,
					{
						revision: now.revisions.get(ITEM + id) ?? 0,
						base: now.records.get(ITEM + id) ?? null,
					},
				],
			]),
		}))
	);
	return id;
}

async function rename(person: Person, id: string, title: string) {
	const { key, version = 1 } = await openVault(person, id);
	const name = await sealVaultName(id, version, key, title);
	await person.on(() =>
		createReplicaStore().apply((now) => {
			const base = now.records.get(VAULT + id)!;
			const revision = now.revisions.get(VAULT + id)!;
			return {
				records: new Map([[VAULT + id, { ...base, name }]]),
				marks: new Map([[VAULT + id, { revision, base }]]),
			};
		})
	);
}

const pathsOf = async (person: Person, task: () => Promise<unknown>) => {
	const { calls } = person.server;
	const before = calls.length;
	await task();
	return calls
		.slice(before)
		.map(
			({ method, path }) => `${method} ${path.slice('/api/v1/'.length)}`
		);
};
const quiet = (person: Person) => pathsOf(person, () => work(person));

describe('a stale key', () => {
	it('of a vault is renewed after somebody has left, and all go on', async () => {
		const { ann, bob, cem, id } = await begin();
		const dan = await join('dan');
		await work(dan);
		const other = await share('With Dan', ann, {
			'member:ann': 'manage',
			'member:bob': 'write',
			'member:dan': 'read',
		});
		for (const person of [ann, bob, cem, dan]) await work(person);
		org.leave('dan');
		expect(vaultOf(other).stale).toBe(true);
		org.writes.length = 0;
		await work(ann);
		expect(renewals()).toEqual([`ann vaults/${other}`]);
		expect(vaultOf(other)).toMatchObject({ version: 2, stale: false });
		expect(vaultOf(id).version).toBe(1);
		await work(bob);
		await put(bob, other, 'By Bob');
		for (const person of [ann, bob, cem]) {
			await work(person);
			expect((await shown(person)).sort()).toEqual([
				['Shared', 'In Shared'],
				['With Dan', 'By Bob', 'In With Dan'],
			]);
			expect(await warnings(person)).toEqual([]);
			expect(await stale(person)).toEqual([]);
			expect(await quiet(person)).toEqual(['POST sync']);
		}
	});

	it('of every kind is renewed after an admin has left, without a click', async () => {
		const { ann, bob, cem, id } = await begin();
		org.recovery = true;
		for (const person of [ann, bob, cem]) {
			await work(person);
			await confirm(person);
		}
		org.leave('cem');
		for (const person of [ann, bob])
			expect(org.members.get(person.name)!.key!.stale).toBe(true);
		const other = ann.otherDevice();
		await settle([ann, bob, other]);
		expect(org.members.get('bob')!.key!.keyId).toBe(2);
		expect(org.orgKey!.keyId).toBeGreaterThan(1);
		expect(org.teams.get('team')!.key!.keyId).toBeGreaterThan(1);
		expect(vaultOf(id).version).toBeGreaterThan(1);
		const kinds = renewals().map((path) => path.split(/[ /]/)[1]);
		expect(kinds.indexOf('orgs')).toBe(0);
		expect(kinds.indexOf('teams')).toBeLessThan(kinds.indexOf('vaults'));
		for (const person of [ann, bob, other]) {
			expect(await shown(person)).toEqual([['Shared', 'In Shared']]);
			expect(await warnings(person)).toEqual([]);
			expect(await quiet(person)).toEqual(['POST sync']);
		}
		// The recovery wraps came along
		expect(org.members.get('bob')!.recovery?.orgKeyId).toBe(
			org.orgKey!.keyId
		);
	});

	it('is taken from the other manager who was faster', async () => {
		const { ann, cem, id } = await begin();
		markStale(id);
		await ann.on(runSync);
		// He has not needed the org key yet, and seals to it now
		await work(cem);
		await confirm(cem);
		expect(renewals()).toEqual([`cem vaults/${id}`]);
		// Without a sync before
		await ann.on(async () => {
			await syncOrgKeys(ann.opened, () => true);
		});
		await work(ann);
		expect(vaultOf(id).version).toBe(2);
		expect(await warnings(ann)).toEqual([]);
		expect(await shown(ann)).toEqual([['Shared', 'In Shared']]);
	});

	it('of a vault is tried again after somebody has written into it', async () => {
		const { ann, bob, id } = await begin();
		markStale(id);
		let isWritten = false;
		const key = await openVault(bob, id);
		const item = idOf('Meanwhile');
		const sealed = await sealItem(id, key.key, item, noteOf('Meanwhile'));
		ann.server.after = ({ method, path }) => {
			if (isWritten || method !== 'GET' || !path.endsWith('/renew'))
				return;
			isWritten = true;
			org.items.set(item, {
				...{ ...sealed, id: item, t: null, revision: 1, kv: 1 },
				...{ editedAt: 1, seq: ++vaultOf(id).seq, moved: false },
			});
		};
		await work(ann);
		expect(renewals()).toHaveLength(2);
		expect(vaultOf(id).version).toBe(2);
		await work(bob);
		expect(await shown(bob)).toEqual([
			['Shared', 'In Shared', 'Meanwhile'],
		]);
	});

	it('is tried three times, and then only after a change', async () => {
		const { ann, id } = await begin();
		markStale(id);
		// Nobody has heard of this grantee when it is sent
		org.lie = (path, answer) => {
			if (!path.endsWith(`${id}/renew`)) return answer;
			const { grants, ...rest } = answer as { grants: object[] };
			return { ...rest, grants: grants.slice(1) };
		};
		await work(ann);
		expect(renewals()).toHaveLength(3);
		const [found] = await stale(ann);
		expect(found).toMatchObject({ kind: 'vault', id, reason: 'refused' });
		expect(await quiet(ann)).toEqual(['POST sync']);
		org.lie = (_, answer) => answer;
		expect(await quiet(ann)).toEqual(['POST sync']);
		// The user wants it now
		await ann.on(() => retryRenewal(ann.opened, org.id));
		await work(ann);
		expect(vaultOf(id).version).toBe(2);
		expect(await stale(ann)).toEqual([]);
	});

	it('waits for a later sync when there were too many requests', async () => {
		const { ann, id } = await begin();
		markStale(id);
		const { intercept } = ann.server;
		ann.server.intercept = (call) =>
			call.path.endsWith('/renew')
				? new Response(JSON.stringify({ code: 'RL' }), { status: 429 })
				: intercept(call);
		const paths = await quiet(ann);
		expect(paths).toEqual(['POST sync', `GET vaults/${id}/renew`]);
		expect((await stale(ann))[0].reason).toBe('limit');
		ann.server.intercept = intercept;
		await work(ann);
		expect(vaultOf(id).version).toBe(2);
	});

	it.each([
		['502', () => new Response('', { status: 502 })],
		['500', () => new Response('', { status: 500 })],
		['413', () => new Response('<html>', { status: 413 })],
		['no answer', () => Promise.reject(new TypeError('Failed'))],
	])('which does not get through holds up nothing: %s', async (_, answer) => {
		const { ann, id } = await begin();
		const small = await share('Small', ann, { 'member:ann': 'manage' });
		await work(ann);
		[id, small].forEach(markStale);
		const { fetch } = ann.server;
		let tries = 0;
		ann.server.fetch = async (url, init) => {
			if (init?.method !== 'POST' || !url.endsWith(`${id}/renew`))
				return fetch(url, init);
			tries++;
			return answer();
		};
		const { now } = Date;
		let later = 0;
		vi.spyOn(Date, 'now').mockImplementation(() => now() + later);
		await work(ann);
		expect(vaultOf(small).version).toBe(2);
		expect(tries).toBe(1);
		expect(await stale(ann)).toEqual([
			expect.objectContaining({ id, reason: 'failed', fails: 1 }),
		]);
		expect(hintOf(await stale(ann), id, Date.now())).toBeUndefined();
		// Five hours, with a sync every five minutes
		for (let n = 0; n < 60; n++) {
			later += 5 * 60_000;
			await work(ann);
		}
		expect(tries).toBe(5);
		expect(hintOf(await stale(ann), id, Date.now())?.reason).toBe('failed');
		// The user does not wait
		ann.server.fetch = fetch;
		await ann.on(() => retryRenewal(ann.opened, org.id));
		await work(ann);
		expect(vaultOf(id).version).toBe(2);
		expect(await stale(ann)).toEqual([]);
	});

	it('whose question gets no answer holds up nothing while the server is there', async () => {
		const { ann, id } = await begin();
		const small = await share('Small', ann, { 'member:ann': 'manage' });
		await work(ann);
		[id, small].forEach(markStale);
		const { fetch } = ann.server;
		let isDown = false;
		ann.server.fetch = async (url, init) =>
			url.endsWith(`${id}/renew`) ||
			(isDown && !url.endsWith('/api/v1/sync'))
				? new Response('', { status: 503 })
				: fetch(url, init);
		await work(ann);
		expect(vaultOf(small).version).toBe(2);
		expect(await stale(ann)).toEqual([
			expect.objectContaining({ id, reason: 'failed', fails: 1 }),
		]);
		// Without the server it says nothing about this vault
		isDown = true;
		await ann.on(() => retryRenewal(ann.opened, org.id));
		await work(ann);
		expect((await stale(ann))[0].fails).toBe(1);
	});

	it('is known although the pass ends with an error', async () => {
		const { ann, id } = await begin();
		markStale(id);
		const { fetch } = ann.server;
		ann.server.fetch = (url, init) =>
			url.endsWith('/sync')
				? fetch(url, init)
				: Promise.reject(new TypeError('Failed'));
		expect(await quiet(ann)).toEqual(['POST sync']);
		const [found] = await stale(ann);
		expect(found).toMatchObject({ kind: 'vault', id });
		expect(found.reason).toBeUndefined();
		ann.server.fetch = fetch;
		await work(ann);
		expect(vaultOf(id).version).toBe(2);
	});

	it('leaves other organisations alone after too many requests', async () => {
		const { ann, id } = await begin();
		markStale(id);
		const { intercept } = ann.server;
		ann.server.intercept = (call) =>
			call.path.endsWith('/renew')
				? new Response(JSON.stringify({ code: 'RL' }), { status: 429 })
				: intercept(call);
		const paths = await ann.on(async () => {
			await runSync();
			const { 'srv:orgs': orgs } =
				await browser.storage.local.get<Record<string, object[]>>(
					'srv:orgs'
				);
			await browser.storage.local.set({
				'srv:orgs': [...orgs, { ...orgs[0], id: 'org-2' }],
			});
			return pathsOf(ann, () => syncOrgKeys(ann.opened, () => true));
		});
		expect(paths).toEqual([`GET vaults/${id}/renew`]);
	});

	it('stays known since when, for whom may not renew it', async () => {
		const { bob, id } = await begin();
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(1_800_000_000_000);
		markStale(id);
		await work(bob);
		vi.setSystemTime(1_800_100_000_000);
		expect(await quiet(bob)).toEqual(['POST sync']);
		expect(await stale(bob)).toEqual([
			{
				...{ org: org.id, kind: 'vault', id },
				...{ since: 1_800_000_000_000, reason: 'right' },
			},
		]);
	});

	it('of the person waits as long as there is nobody to pin', async () => {
		const ann = await join('ann');
		await work(ann);
		org.members.get('ann')!.key!.stale = true;
		await work(ann);
		expect(renewals()).toEqual([]);
		expect((await stale(ann))[0]).toMatchObject({
			...{ kind: 'own', reason: 'order' },
		});
		const other = ann.otherDevice();
		await work(other);
		const bob = await join('bob', 'owner');
		await work(bob);
		await work(ann);
		expect(org.members.get('ann')!.key!.keyId).toBe(2);
		await work(other);
		await work(bob);
		expect(await warnings(other)).toEqual([]);
		expect(await warnings(bob)).toEqual([]);
	});

	it('is not renewed on a locked page, nor with a stale own key', async () => {
		const { ann, id } = await begin();
		markStale(id);
		org.orgKey!.stale = true;
		await ann.on(async () => {
			await runSync();
			let isOpen = true;
			ann.server.after = ({ path }) => {
				if (path.endsWith('/renew')) isOpen = false;
			};
			await syncOrgKeys(ann.opened, () => isOpen);
			ann.server.after = () => {};
		});
		expect(renewals()).toEqual([]);
		org.members.get('ann')!.key!.stale = true;
		// The server refuses the own one for good
		const { intercept } = ann.server;
		ann.server.intercept = (call) =>
			call.path.endsWith('membership-key/renew')
				? new Response(JSON.stringify({ code: 'R-SET' }), {
						status: 409,
					})
				: intercept(call);
		expect(await quiet(ann)).not.toContain('GET orgs/org-1/keys/renew');
		expect(renewals()).toEqual([]);
		expect(
			(await stale(ann)).map(({ kind, reason }) => [kind, reason])
		).toEqual([
			['own', 'refused'],
			['org', 'order'],
			['vault', 'order'],
		]);
	});
});

describe('a renewal', () => {
	it('survives a page or an answer which is gone at any step', async () => {
		for (const way of ['closed', 'lost'] as const)
			for (let step = 1; ; step++) {
				fakeBrowser.reset();
				keepNull();
				org = new OrgServer();
				const { ann, bob, id } = await begin();
				org.recovery = true;
				for (const person of [ann, bob]) {
					await work(person);
					await confirm(person);
				}
				org.leave('cem');
				const unsent = await edit(ann, id, 'Unsent');
				let count = 0;
				let isOpen = true;
				ann.server.after = () => {
					if (++count !== step) return;
					if (way === 'lost') throw new TypeError('Failed to fetch');
					isOpen = false;
				};
				await ann.on(async () => {
					await runSync().catch(() => {});
					for (let n = 0; n < 12 && isOpen; n++) {
						const work = syncOrgKeys(ann.opened, () => isOpen);
						if (!(await work.catch(() => false))) break;
					}
					// Another page of the browser later
				});
				ann.server.after = () => {};
				const isOver = count < step;
				await ann.on(() =>
					browser.storage.local
						.get('srv:status')
						.then(({ 'srv:status': old }) =>
							browser.storage.local.set({
								'srv:status': {
									...(old as object),
									retryAt: undefined,
								},
							})
						)
				);
				const other = ann.otherDevice();
				await settle([ann, bob, other]);
				const label = `${way} at ${step}`;
				for (const person of [ann, bob, other]) {
					expect(await warnings(person), label).toEqual([]);
					expect(await shown(person), label).toEqual([
						['Shared', 'In Shared', 'Unsent'],
					]);
				}
				expect(org.items.has(unsent), label).toBe(true);
				if (isOver) break;
				expect(step).toBeLessThan(60);
			}
	}, 120_000);

	it('takes what waits along: new, changed, renamed, and from long ago', async () => {
		const { ann, cem, id } = await begin();
		const first = await edit(cem, id, 'Written before');
		await edit(cem, id, 'Changed here', idOf('item-Shared'));
		await rename(cem, id, 'New name');
		// Twice, while Cem is away
		for (const version of [2, 3]) {
			markStale(id);
			await work(ann);
			expect(vaultOf(id).version).toBe(version);
		}
		// Not sent before it is sealed anew
		await pass(cem);
		await work(cem);
		expect(org.items.get(first)!.kv).toBe(3);
		await work(ann);
		expect(await shown(ann)).toEqual([
			['New name', 'Changed here', 'Written before'],
		]);
		expect(await shown(cem)).toEqual(await shown(ann));
	});

	it('takes along what waited while the access was gone', async () => {
		const { ann, bob, id } = await begin();
		const vault = vaultOf(id);
		const me = await keyOf(ann);
		// Sealed by Ann with the key which the vault has now
		const grant = async () => {
			const { from, wrap } = vault.grants.get('member:ann')!;
			const { version } = vault;
			const sent = { from, key: wrap, version };
			const { raw } = await openVaultKey(id, sent, me);
			const { publicKey: to } = org.members.get('bob')!.key!;
			vault.grants.set('member:bob', {
				...{ right: 'manage', from: me.publicKey },
				wrap: await wrapVaultKey(id, version, raw, me, to),
			});
			vault.revision++;
			vault.seq++;
		};
		await grant();
		await work(bob);
		await edit(bob, id, 'Unsent');
		await rename(bob, id, 'New name');
		const { grants } = vault;
		grants.delete('member:bob');
		grants.delete('team:team');
		markStale(id);
		await work(bob);
		expect(await shown(bob)).toEqual([]);
		await work(ann);
		expect(vault.version).toBe(2);
		await grant();
		await work(bob);
		await work(ann);
		for (const person of [ann, bob])
			expect(await shown(person)).toEqual([
				['New name', 'In Shared', 'Unsent'],
			]);
	});

	it('is sealed to the own key alone when it is adopted', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		const bob = await join('bob');
		const cem = await join('cem', 'admin');
		for (const person of [bob, cem, ann]) await work(person);
		await confirm(ann);
		await addTeam('team', ann, [bob]);
		const id = await share('Shared', ann, { 'member:bob': 'read' });
		for (const person of [ann, bob, cem]) await work(person);
		const mine = org.writes
			.filter(({ path }) => path.endsWith('/mine'))
			.map(({ person, path, body }) => ({
				...{ person, kind: path.split('/').at(-4)! },
				body,
			}));
		expect(mine.map(({ person, kind }) => [person, kind]).sort()).toEqual([
			['bob', 'teams'],
			['bob', 'vaults'],
			['cem', 'orgs'],
		]);
		const { publicKey: orgKey } = org.orgKey!;
		const { publicKey: teamKey } = org.teams.get('team')!.key!;
		for (const { person, kind, body } of mine) {
			const { from, wrap, proof } = body as Record<string, string>;
			const opens = async (by: Person) => {
				const me = await keyOf(by);
				const to = {
					...{ type: 'member' as const, id: org.memberId(person) },
					publicKey: me.publicKey,
				};
				if (kind === 'orgs')
					return openOrgKey(
						...([org.id, 1, to.id, wrap, me, from, orgKey] as const)
					);
				if (kind === 'teams')
					return openTeamKey(
						...(['team', 1, to, wrap, me, from, teamKey] as const)
					);
				const sent = { from, key: wrap, version: 1 };
				const { key } = await openVaultKey(id, sent, me);
				expect(await openProof(id, 1, key, to, proof)).toBe(from);
				return key;
			};
			for (const by of [ann, bob, cem])
				if (by.name === person) {
					expect(from).toBe((await keyOf(by)).publicKey);
					await opens(by);
				} else await expect(opens(by)).rejects.toThrow();
		}
	});

	it('leaves what waits as it is once the page is locked', async () => {
		const { ann, cem, id } = await begin();
		const first = await edit(cem, id, 'First');
		const second = await edit(cem, id, 'Second');
		markStale(id);
		await work(ann);
		await cem.on(async () => {
			await runSync();
			let isOpen = true;
			browser.storage.onChanged.addListener((changes) => {
				if (Object.keys(changes).some((k) => k.includes(ITEM)))
					isOpen = false;
			});
			await syncOrgKeys(cem.opened, () => isOpen);
			const { items } = await readRecords(serverArea);
			const kvs = [first, second].map((item) => items.get(item)!.kv);
			expect(kvs.sort()).toEqual([1, 2]);
		});
	});

	it('does not wait for own changes in the same vault', async () => {
		const { ann, bob, id } = await begin();
		await edit(ann, id, 'Unsent');
		const { fetch } = ann.server;
		// They arrive only after the renewal
		ann.server.fetch = (url, init) =>
			url.endsWith('/changes') && vaultOf(id).version === 1
				? Promise.resolve(
						new Response(
							JSON.stringify({
								results: [{ id: 'x', ok: false, code: 'S-FL' }],
							})
						)
					)
				: fetch(url, init);
		markStale(id);
		await work(ann).catch(() => {});
		ann.server.fetch = fetch;
		await settle([ann]);
		await work(bob);
		expect(await shown(bob)).toEqual([['Shared', 'In Shared', 'Unsent']]);
	});

	it('stops at an entry which does not open, and names it', async () => {
		const { ann, id } = await begin();
		const bad = await put(ann, id, 'Bad');
		const { k } = org.items.get(idOf('item-Shared'))!;
		Object.assign(org.items.get(bad)!, { k });
		markStale(id);
		await work(ann);
		expect(renewals()).toEqual([]);
		expect(await stale(ann)).toEqual([
			expect.objectContaining({ id, reason: 'items', ids: [bad] }),
		]);
		expect(await quiet(ann)).toEqual(['POST sync']);
		// Deleted for good
		Object.assign(org.items.get(bad)!, {
			...{ k: null, d: null, seq: ++vaultOf(id).seq },
			revision: 2,
		});
		await work(ann);
		expect(vaultOf(id).version).toBe(2);
		expect(await stale(ann)).toEqual([]);
	});

	// So that it takes three portions
	async function fill(person: Person, id: string) {
		const { key } = await openVault(person, id);
		for (let n = 0; n < 450; n++) {
			const item = randomId();
			org.items.set(item, {
				...(await sealItem(id, key, item, noteOf(`${n}`))),
				...{ id: item, t: null, revision: 1, kv: 1, editedAt: 1 },
				...{ seq: ++vaultOf(id).seq, moved: false },
			});
		}
		markStale(id);
	}

	it('tells how far it is, with many entries', async () => {
		const { ann, id } = await begin();
		await fill(ann, id);
		const seen: [string, number, number][] = [];
		await ann.on(async () => {
			await runSync();
			await syncOrgKeys(
				ann.opened,
				() => true,
				(...now) => seen.push(now)
			);
		});
		expect(seen).toEqual([0, 200, 400, 451].map((done) => [id, done, 451]));
		expect(vaultOf(id).version).toBe(2);
	});

	it('sends nothing if the page is locked between two portions', async () => {
		const { ann, id } = await begin();
		await fill(ann, id);
		await ann.on(() => runSync());
		for (const end of [0, 200, 400, 451]) {
			const seen: number[] = [];
			await ann.on(() =>
				syncOrgKeys(
					ann.opened,
					() => seen.at(-1) !== end,
					(_, done) => seen.push(done)
				)
			);
			expect(seen.at(-1)).toBe(end);
			expect(renewals()).toEqual([]);
			expect(vaultOf(id)).toMatchObject({ version: 1, stale: true });
		}
	});

	it('of many vaults goes on after 50, and after one which cannot be', async () => {
		const { ann, id } = await begin();
		const ids = [id];
		for (let n = 0; n < 60; n++)
			ids.push(
				await share(`Vault ${n}`, ann, { 'member:ann': 'manage' })
			);
		await work(ann);
		await work(ann);
		ids.forEach(markStale);
		const bad = org.items.get(idOf('item-Shared'))!;
		bad.k = org.items.get(idOf('item-Vault 1'))!.k;
		bad.seq = ++vaultOf(id).seq;
		org.writes.length = 0;
		await work(ann);
		expect(renewals()).toHaveLength(60);
		expect((await stale(ann)).map((one) => one.id)).toEqual([id]);
	});

	it('of the org key drops a recovery wrap which does not open', async () => {
		const { ann, bob } = await begin();
		org.recovery = true;
		for (const person of [ann, bob]) {
			await work(person);
			await confirm(person);
		}
		const [mine, his] = ['ann', 'bob'].map((n) => org.members.get(n)!);
		his.recovery!.wrap = mine.recovery!.wrap;
		org.orgKey!.stale = true;
		org.writes.length = 0;
		await work(ann);
		expect(org.orgKey!.keyId).toBe(2);
		expect(his.recovery).toBeUndefined();
		expect(mine.recovery?.orgKeyId).toBe(2);
	});

	it('of a vault waits until a member without a proof is confirmed', async () => {
		const { ann, cem, id } = await begin();
		const dan = await join('dan');
		await work(dan);
		const { grants } = vaultOf(id);
		grants.set('member:dan', { ...grants.get('org')!, right: 'read' });
		markStale(id);
		// The second time his pin is not new any more
		for (let n = 0; n < 2; n++) {
			await work(ann);
			expect(renewals()).toEqual([]);
			expect(await warnings(ann)).toEqual([
				expect.objectContaining({
					...{ member: idOf('m-dan'), reason: 'confirm' },
				}),
			]);
		}
		await confirm(ann);
		expect(renewals()).toEqual([`ann vaults/${id}`]);
		await work(dan);
		expect(await shown(dan)).toEqual([['Shared', 'In Shared']]);

		// Now there are proofs, so the next manager is only asked for the org key
		markStale(id);
		await work(cem);
		expect(
			(await warnings(cem)).map(({ member, reason }) => [member, reason])
		).toEqual([[undefined, 'confirm']]);
		await confirm(cem);
		expect(vaultOf(id).version).toBe(3);
		expect(await warnings(cem)).toEqual([]);
	});

	it('of a vault needs no click for whom another manager has let in', async () => {
		const { ann, cem } = await begin();
		const dan = await join('dan');
		await work(dan);
		const id = await share('With Dan', cem, {
			'member:cem': 'manage',
			'member:ann': 'manage',
			'member:dan': 'read',
		});
		markStale(id);
		await work(ann);
		expect(vaultOf(id)).toMatchObject({ version: 2, stale: false });
		expect(await warnings(ann)).toEqual([]);
		const { confirmed } = await pinOf(ann, 'dan');
		expect(confirmed).toBeUndefined();
		// Also by the proofs which Ann has made. Only the org key is new to Cem.
		markStale(id);
		await work(cem);
		expect(
			(await warnings(cem)).map(({ member, reason }) => [member, reason])
		).toEqual([[undefined, 'confirm']]);
		await confirm(cem);
		expect(vaultOf(id)).toMatchObject({ version: 3, stale: false });
		await work(dan);
		expect(await shown(dan)).toEqual([['With Dan', 'In With Dan']]);
	});

	it('of a vault needs no click after a member has renewed their key', async () => {
		const { ann } = await begin();
		const dan = await join('dan');
		await work(dan);
		const id = await share('With Dan', ann, {
			'member:ann': 'manage',
			'member:dan': 'read',
		});
		markStale(id);
		await work(ann);
		await work(dan);
		const grant = () => vaultOf(id).grants.get('member:dan')!;
		const { proof } = grant();
		org.members.get('dan')!.key!.stale = true;
		await work(dan);
		expect(org.members.get('dan')!.key!.keyId).toBe(2);
		expect(grant().proof).not.toBe(proof);
		// One which names the key before is enough
		grant().proof = proof;
		markStale(id);
		await work(ann);
		expect(vaultOf(id)).toMatchObject({ version: 3, stale: false });
		expect(await warnings(ann)).toEqual([]);
		await work(dan);
		expect(await shown(dan)).toEqual([['With Dan', 'In With Dan']]);
	});

	it('of a team seals to a new member without a click, once the pin is stored', async () => {
		const { ann } = await begin();
		const dan = await join('dan');
		await work(dan);
		const team = org.teams.get('team')!;
		team.members.add('dan');
		team.key!.stale = true;
		await work(ann);
		expect(team.key).toMatchObject({ keyId: 2, stale: false });
		expect(await warnings(ann)).toEqual([]);
		const { paths } = ann.server;
		const last = (end: string) =>
			paths().findLastIndex((path) => path.endsWith(end));
		expect(last('/pins')).toBeGreaterThan(0);
		expect(last('/pins')).toBeLessThan(last('/renew'));
		await work(dan);
		expect(await shown(dan)).toEqual([['Shared', 'In Shared']]);
	});

	it('leaves a device which only reads with one version at a time', async () => {
		const { ann, bob, id } = await begin();
		vaultOf(id).grants.get('team:team')!.right = 'read';
		await work(bob);
		markStale(id);
		await work(ann);
		// Before its sync, and right after it
		expect(await shown(bob)).toEqual([['Shared', 'In Shared']]);
		await bob.on(runSync);
		expect(await shown(bob)).toEqual([['Shared', 'In Shared']]);
	});

	it('of an own key is taken by the others and the own devices', async () => {
		const { ann, bob, cem } = await begin();
		const other = bob.otherDevice();
		await work(other);
		org.members.get('bob')!.key!.stale = true;
		await work(bob);
		expect(org.members.get('bob')!.key!.keyId).toBe(2);
		await settle([ann, other, bob, cem]);
		for (const person of [ann, bob, cem, other]) {
			expect(await warnings(person)).toEqual([]);
			expect(await shown(person)).toEqual([['Shared', 'In Shared']]);
		}
	});

	it('of an own key keeps open what the old one has sealed', async () => {
		const { ann } = await begin();
		await share('For the team', ann, { 'team:team': 'manage' });
		await work(ann);
		const before = await shown(ann);
		expect(before).toHaveLength(2);
		org.members.get('ann')!.key!.stale = true;
		// Only the own one, not what follows
		await pass(ann);
		expect(org.members.get('ann')!.key!.keyId).toBe(2);
		expect(isStale()).toBe(true);
		expect(await shown(ann)).toEqual(before);
	});

	it('of the org key is followed by the own devices before the pins are', async () => {
		const { ann } = await begin();
		const other = ann.otherDevice();
		await work(other);
		org.orgKey!.stale = true;
		// The page is gone right after the answer
		let isOpen = true;
		ann.server.after = ({ method, path }) => {
			if (method === 'POST' && path.endsWith('/keys/renew'))
				isOpen = false;
		};
		await ann.on(async () => {
			await runSync();
			await syncOrgKeys(ann.opened, () => isOpen);
		});
		expect(org.orgKey!.keyId).toBe(2);
		await work(other);
		expect(await warnings(other)).toEqual([]);
		expect(await shown(other)).toEqual([['Shared', 'In Shared']]);
	});
});

// Each with what the server says about the renewal, and who is asked for what
describe('a wrap which does not open', () => {
	// Sealed to somebody else, whoever has planted it
	const spoil = (sent: { wrap: string }) =>
		Object.assign(sent, { wrap: org.members.get('bob')!.key!.wrap });
	const grantOf = (id: string, to: string) => vaultOf(id).grants.get(to);
	const closed = async (person: Person) =>
		(await warnings(person))
			.filter(({ reason }) => reason === 'closedVault')
			.map(({ vault }) => vault!.id);

	it('from an admin who leaves holds up nobody', async () => {
		const { ann, bob, cem, id } = await begin();
		const planted = await share('Planted', cem, {
			'member:cem': 'manage',
			org: 'manage',
		});
		spoil(grantOf(planted, 'org')!);
		const kept = await share('Kept', cem, {
			'member:cem': 'manage',
			org: 'manage',
		});
		for (const person of [ann, bob, cem]) await work(person);
		org.leave('cem');
		for (let n = 0; n < 4; n++)
			for (const person of [ann, bob]) await work(person);

		expect(org.orgKey).toMatchObject({ keyId: 2, stale: false });
		expect(org.teams.get('team')!.key).toMatchObject({ stale: false });
		for (const one of [id, kept])
			expect(vaultOf(one)).toMatchObject({ version: 2, stale: false });
		expect((await shown(ann)).sort()).toEqual([
			['Kept', 'In Kept'],
			['Shared', 'In Shared'],
		]);
		// Nobody can open it any more. It is still in the list, and nothing repeats.
		expect(grantOf(planted, 'org')).toMatchObject({
			right: 'manage',
			wrap: '',
		});
		expect(await stale(ann)).toEqual([]);
		expect(await closed(ann)).toEqual([planted]);
		expect(await closed(bob)).toEqual([]);
		expect(await quiet(ann)).toEqual(['POST sync']);
	});

	it('for the org is given again by who has the vault or the team', async () => {
		const { ann, bob, cem, all } = await begin();
		const id = await share('Bobs', bob, {
			'member:bob': 'manage',
			org: 'manage',
		});
		await settle(all);
		spoil(grantOf(id, 'org')!);
		const { wraps } = org.teams.get('team')!;
		spoil(wraps.get('org')!);
		wraps.delete('ann');
		org.teams.get('team')!.members.delete('ann');
		org.touch();
		await work(ann);
		org.orgKey!.stale = true;
		org.touch();
		await work(ann);
		expect(org.orgKey).toMatchObject({ keyId: 2, stale: false });
		expect(grantOf(id, 'org')).toBeUndefined();
		expect(wraps.has('org')).toBe(false);
		await work(bob);
		await confirm(bob);
		await settle([bob, cem, ann]);
		expect(await shown(ann)).toContainEqual(['Bobs', 'In Bobs']);
		expect(wraps.get('org')?.from).toBe(
			org.members.get('bob')!.key!.publicKey
		);
		expect(await closed(ann)).toEqual([]);
	});

	it('stays while the key of the organisation is not confirmed', async () => {
		const { ann } = await begin();
		const id = await share('Anns', ann, { org: 'manage' });
		spoil(grantOf(id, 'org')!);
		await work(ann);
		// As on a device which has only just seen it
		await ann.on(async () => {
			const { orgs, states } = await readOrgs();
			const known = await openKnown(
				...([orgs[0], states.get(org.id)!] as const),
				...([ann.opened, new Map<string, AnyVault>()] as const)
			);
			if (typeof known === 'string') throw new Error(known);
			delete known.pins.org.confirmed;
			org.members.get('ann')!.pins = await saveKnown(
				...([ann.opened, orgs[0], known] as const)
			);
		});
		org.orgKey!.stale = true;
		org.touch();
		await work(ann);
		expect(org.orgKey!.keyId).toBe(1);
		expect(await stale(ann)).toMatchObject([
			{ kind: 'org', reason: 'confirm' },
		]);
		await confirm(ann);
		expect(org.orgKey!.keyId).toBe(2);
		expect(grantOf(id, 'org')?.wrap).toBe('');
	});

	it('of a team goes with the next key', async () => {
		const { ann, bob, cem, id } = await begin();
		const only = await share('Only', ann, { 'team:team': 'manage' });
		const { from } = grantOf(only, 'team:team')!;
		for (const vault of [id, only]) spoil(grantOf(vault, 'team:team')!);
		org.teams.get('team')!.key!.stale = true;
		org.touch();
		await work(ann);
		expect(org.teams.get('team')!.key).toMatchObject({
			keyId: 2,
			stale: false,
		});
		expect(grantOf(only, 'team:team')).toMatchObject({ from, wrap: '' });
		expect(await closed(ann)).toEqual([only]);
		// She has this one herself, so the team gets it again.
		await settle([ann, bob, cem]);
		expect(await shown(bob)).toEqual([['Shared', 'In Shared']]);
	});

	it('for a member goes with their next key, and is asked for', async () => {
		const { ann, bob, cem, id } = await begin();
		const mine = await share('Mine', ann, {
			'member:ann': 'manage',
			'member:bob': 'read',
		});
		await settle([ann, bob, cem]);
		spoil(grantOf(mine, 'member:bob')!);
		const { wraps } = org.teams.get('team')!;
		spoil(wraps.get('bob')!);
		org.members.get('bob')!.key!.stale = true;
		org.touch();
		await work(bob);
		expect(org.members.get('bob')!.key).toMatchObject({
			keyId: 2,
			stale: false,
		});
		expect(grantOf(mine, 'member:bob')).toBeUndefined();
		expect(wraps.has('bob')).toBe(false);
		await settle([ann, bob, cem]);
		expect(await shown(bob)).toEqual([['Shared', 'In Shared']]);
		expect(grantOf(id, 'team:team')).toBeDefined();
	});

	it('of the org key makes the person renew their own', async () => {
		const { ann, bob, cem } = await begin();
		spoil(org.orgKey!.wraps.get('cem')!);
		org.touch();
		await work(cem);
		// The key which is not here has to be the right one.
		expect(org.members.get('cem')!.key!.keyId).toBe(1);
		await confirm(cem);
		expect(org.members.get('cem')!.key!.keyId).toBe(2);
		expect(org.orgKey!.wraps.has('cem')).toBe(false);
		await settle([ann, bob, cem]);
		expect(org.orgKey!.wraps.has('cem')).toBe(true);
		expect(await warnings(cem)).toEqual([]);
		expect(await quiet(cem)).toEqual(['POST sync']);
	});
});

describe('a hostile answer to a renewal gets nothing', () => {
	type Named = { memberId?: string; granteeId?: string; publicKey: string };
	type Answer = Record<string, Named[]> & { keyId: number; version: number };
	let stranger: KeyPair;
	let crew: Awaited<ReturnType<typeof begin>>;
	beforeEach(async () => {
		stranger = await createOrgKey();
		crew = await begin();
	});
	const change = (list: string, name: string) => (answer: Answer) => {
		const isIt = ({ memberId, granteeId }: Named) =>
			[memberId, granteeId].includes(name);
		return {
			...answer,
			[list]: answer[list as 'grants'].map((one) =>
				isIt(one) ? { ...one, publicKey: stranger.publicKey } : one
			),
		};
	};
	const invent = (list: string) => (answer: Answer) => ({
		...answer,
		[list]: [
			...answer[list as 'grants'],
			{
				...{ memberId: idOf('m-eve'), granteeType: 'member' },
				...{ granteeId: idOf('m-eve'), keyId: 1 },
				publicKey: stranger.publicKey,
			},
		],
	});
	async function renew(
		kind: 'own' | 'org' | 'team' | 'vault',
		lie: (answer: Answer) => unknown
	) {
		const { ann, id } = crew;
		if (kind === 'own') org.members.get('ann')!.key!.stale = true;
		if (kind === 'org') org.orgKey!.stale = true;
		if (kind === 'team') org.teams.get('team')!.key!.stale = true;
		if (kind === 'vault') markStale(id);
		org.lie = (path, answer) =>
			path.endsWith('/renew') ? lie(answer as Answer) : answer;
		await work(ann);
		// A change would have to follow
		await work(ann);
		expect(renewals()).toEqual([]);
		const [found] = (await stale(ann)).filter((one) => one.kind === kind);
		return {
			reason: found.reason,
			asks: (await warnings(ann)).map(({ member, reason }) => [
				...[member ?? 'org', reason],
			]),
		};
	}

	it('with another key of a member', async () => {
		const bob = idOf('m-bob');
		const cem = idOf('m-cem');
		for (const [kind, list, name] of [
			['own', 'vouches', bob],
			['org', 'grants', cem],
			['org', 'vouches', bob],
			['team', 'grants', bob],
			['vault', 'grants', idOf('m-dan')],
		] as const) {
			if (kind === 'vault') {
				const { ann } = crew;
				const dan = await join('dan');
				await work(dan);
				crew.id = await share('With Dan', ann, {
					'member:ann': 'manage',
					'member:dan': 'read',
				});
				await work(ann);
				await work(dan);
				org.writes.length = 0;
			}
			expect(await renew(kind, change(list, name))).toEqual({
				...{ reason: 'changed', asks: [[name, 'changed']] },
			});
			org.lie = (_, answer) => answer;
			await crew.ann.on(() => retryRenewal(crew.ann.opened, org.id));
			await settle([crew.ann, crew.bob, crew.cem, crew.ann]);
			org.writes.length = 0;
			expect(await warnings(crew.ann)).toEqual([]);
		}
	});

	it('with another key of the org or of a team', async () => {
		for (const [kind, name] of [
			['team', org.id],
			['vault', org.id],
		] as const) {
			expect(await renew(kind, change('grants', name))).toEqual({
				...{ reason: 'changed', asks: [['org', 'changed']] },
			});
			org.teams.get('team')!.key!.stale = false;
			vaultOf(crew.id).stale = false;
			org.lie = (_, answer) => answer;
			await work(crew.ann);
		}
		expect(await renew('vault', change('grants', 'team'))).toEqual({
			...{ reason: 'refused', asks: [] },
		});
	});

	it('with an admin nobody knows', async () => {
		const found = await renew('org', invent('grants'));
		expect(found).toEqual({
			...{ reason: 'confirm', asks: [[idOf('m-eve'), 'confirm']] },
		});
	});

	it('with a member nobody knows who has a grant on a vault', async () => {
		const { ann, id } = crew;
		const other = await share('Other', ann, { 'member:ann': 'manage' });
		await work(ann);
		org.writes.length = 0;
		markStale(id);
		markStale(other);
		org.lie = (path, answer) =>
			path.endsWith(`${id}/renew`)
				? invent('grants')(answer as Answer)
				: answer;
		// The clock goes on: each sync has another time
		const { now } = Date;
		let later = 0;
		vi.spyOn(Date, 'now').mockImplementation(() => now() + later);
		await pass(ann);
		expect(renewals()).not.toContain(`ann vaults/${id}`);
		// However old the pin from first sight is
		for (let day = 0; day < 3; day++) {
			await work(ann);
			expect(renewals()).toEqual([`ann vaults/${other}`]);
			expect(await stale(ann)).toEqual([
				expect.objectContaining({ id, reason: 'confirm' }),
			]);
			expect(await warnings(ann)).toEqual([
				expect.objectContaining({
					...{ member: idOf('m-eve'), reason: 'confirm' },
				}),
			]);
			later += 24 * 60 * 60_000;
		}
	});

	it('with a member who has a proof, but is shown with another key', async () => {
		const { ann, cem } = crew;
		const dan = await join('dan');
		await work(dan);
		const id = await share('With Dan', cem, {
			'member:ann': 'manage',
			'member:dan': 'read',
		});
		org.writes.length = 0;
		markStale(id);
		const name = idOf('m-dan');
		const { publicKey } = stranger;
		// Ann sees him for the first time
		org.lie = (path, answer) =>
			path.endsWith('/members')
				? (answer as { id: string; key: object }[]).map((one) =>
						one.id === name
							? { ...one, key: { ...one.key, publicKey } }
							: one
					)
				: path.endsWith('/renew')
					? change('grants', name)(answer as Answer)
					: answer;
		await work(ann);
		await work(ann);
		expect(renewals()).toEqual([]);
		expect((await stale(ann))[0].reason).toBe('confirm');
		expect(await warnings(ann)).toEqual([
			expect.objectContaining({ member: name, reason: 'confirm' }),
		]);
	});

	it('with a team that nobody has shared the vault with', async () => {
		const { ann, id } = crew;
		// The server knows the key of the team by an invented member
		const eve = await join('eve');
		await work(eve);
		org.teams.get('team')!.members.add('eve');
		await work(ann);
		await work(eve);
		expect(org.teams.get('team')!.wraps.has('eve')).toBe(true);
		const other = await share('Other', ann, { 'member:ann': 'manage' });
		const honest = await share('Honest', ann, { 'member:ann': 'manage' });
		await work(ann);
		const own = vaultOf(other).grants.get('member:ann')!;
		const open = { ...(await openVault(ann, id)), id };
		for (const proof of [
			undefined,
			own.proof,
			await proofFor(org, 'team:team', open),
			await proofFor(org, 'team:team', { ...open, id: other }),
		]) {
			const grant = { ...own, right: 'read' as const, proof };
			vaultOf(other).grants.set('team:team', grant);
			markStale(other);
			markStale(honest);
			org.writes.length = 0;
			await work(ann);
			expect(renewals()).toEqual([`ann vaults/${honest}`]);
			expect(await stale(ann)).toEqual([
				expect.objectContaining({
					...{ id: other, reason: 'unproven', ids: ['team'] },
				}),
			]);
			expect(await quiet(ann)).toEqual(['POST sync']);
			// Nor does a new key of the team get that of the vault
			org.teams.get('team')!.key!.stale = true;
			org.writes.length = 0;
			await work(ann);
			expect(renewals()).toEqual([]);
			const [found] = await stale(ann);
			expect(found).toMatchObject({
				...{ kind: 'team', reason: 'unproven', ids: [other] },
			});
			expect(await quiet(ann)).toEqual(['POST sync']);
			org.teams.get('team')!.key!.stale = false;
			await work(ann);
		}
		await work(eve);
		expect((await shown(eve)).flat()).not.toContain('In Other');
		// Taken away again
		org.teams.get('team')!.key!.stale = true;
		await work(ann);
		vaultOf(other).grants.delete('team:team');
		markStale(other);
		await settle([ann]);
	});

	it('with a wrap from nobody known', async () => {
		const { ann } = crew;
		const { publicKey } = org.members.get('ann')!.key!;
		const raw = new Uint8Array(32);
		const wrap = await wrapVaultKey(
			...([idOf('unknown'), 1, raw, stranger, publicKey] as const)
		);
		expect(
			await renew('own', (answer) => ({
				...answer,
				vaults: [
					{
						...{ vaultId: idOf('unknown'), keyVersion: 1, wrap },
						from: stranger.publicKey,
					},
				],
			}))
		).toEqual({ reason: 'stranger', asks: [['org', 'stranger']] });
		expect((await stale(ann))[0].ids).toEqual([idOf('unknown')]);
	});

	it('with contents which are not what this device has opened', async () => {
		const swap = (answer: Answer) => ({
			...answer,
			teams: answer.teams.map((team) => ({
				...{ ...team, publicKey: stranger.publicKey },
			})),
		});
		const refused = { reason: 'refused', asks: [] };
		expect(await renew('org', swap)).toEqual(refused);
		org.orgKey!.stale = false;
		expect(await renew('own', swap)).toEqual(refused);
		org.members.get('ann')!.key!.stale = false;
		const later = (answer: Answer) => ({ ...answer, version: 7 });
		expect(await renew('vault', later)).toEqual(refused);
	});
});

describe('the hint about a vault', () => {
	const DAY = 24 * 60 * 60_000;
	const one = (more: Partial<StaleKey>): StaleKey => ({
		...{ org: 'org-1', kind: 'vault', id: 'v', since: 0, ...more },
	});

	it('shows at once what somebody has to do, the rest after a day', () => {
		const items = one({ reason: 'items', ids: ['a'] });
		expect(hintOf([items], 'v', 1)).toEqual(items);
		expect(hintOf([items], 'other', 1)).toBeUndefined();
		for (const reason of ['right', 'order', 'limit', undefined] as const) {
			expect(hintOf([one({ reason })], 'v', DAY - 1)).toBeUndefined();
			expect(hintOf([one({ reason })], 'v', DAY)?.reason).toBe(
				reason ?? 'order'
			);
		}
	});

	it('does not take the reason of a key which has nothing to do with it', () => {
		const team = one({ kind: 'team', id: 't', reason: 'unproven' });
		const vault = one({ reason: 'order' });
		expect(hintOf([team, vault], 'v', 1)).toBeUndefined();
		expect(hintOf([team, vault], 'v', DAY)).toEqual(vault);
	});

	it('names a team without a proof at once', () => {
		const vault = one({ reason: 'unproven', ids: ['t'] });
		expect(hintOf([vault], 'v', 1)).toEqual(vault);
	});

	it('names the team whose key waits because of the vault', () => {
		const team = one({
			...{ kind: 'team', id: 't', reason: 'unproven', ids: ['v'] },
		});
		expect(hintOf([team], 'v', 1)).toEqual(team);
		expect(hintOf([team, one({ reason: 'order' })], 'v', 1)).toEqual(team);
		expect(hintOf([team], 'other', 1)).toBeUndefined();
		const items = one({ reason: 'items', ids: ['a'] });
		expect(hintOf([team, items], 'v', 1)).toEqual(items);
	});

	it('names what the vault waits for', () => {
		const own = one({ kind: 'own', id: 'org-1', reason: 'changed' });
		const vault = one({ reason: 'order' });
		expect(hintOf([own, vault], 'v', 1)).toEqual(own);
		expect(
			hintOf([{ ...own, org: 'org-2' }, vault], 'v', 1)
		).toBeUndefined();
	});
});
