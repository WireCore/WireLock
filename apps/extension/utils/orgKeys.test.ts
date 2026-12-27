import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	createMembershipKey,
	createOrgKey,
	createSharedVault,
	createTeamKey,
	openMembershipKey,
	openOrgKey,
	openPins,
	openRecovery,
	sealItem,
	sealPins,
	vouch,
	wrapOrgKey,
	wrapTeamKey,
	wrapVaultKey,
	type KeyPair,
} from '@wirelock/core';
import type { MemberDto, Right } from '@wirelock/client';
import { closePages } from '../test/pages';
import { OrgServer, Person, idOf } from '../test/orgServer';
import { keepNull } from '../test/storage';
import { openItems, openVaults } from './open';
import { acceptOwn, acceptPin, orgReportItem, syncOrgKeys } from './orgKeys';
import { readRecords } from './records';
import { removeCopy, serverArea } from './serverArea';
import { readOrgs, saveState } from './sharedKeys';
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
});

async function join(name: string, role?: 'owner' | 'admin' | 'member') {
	const person = await Person.create(name, org);
	org.join(name, role);
	return person;
}

// As an open page does: until a pass changes nothing
async function work(person: Person): Promise<void> {
	await person.on(async () => {
		await runSync();
		for (let n = 0; n < 12; n++)
			if (!(await syncOrgKeys(person.opened, () => true))) return;
		throw new Error('It does not end');
	});
}

// One pass, without those which follow
const pass = (person: Person) =>
	person.on(async () => {
		await runSync();
		await syncOrgKeys(person.opened, () => true);
	});

const report = (person: Person) => person.on(() => orgReportItem.getValue());
const warnings = async (person: Person) =>
	(await report(person))?.warnings ?? [];
// The user lets everything pass which waits for a click
async function confirm(person: Person): Promise<void> {
	for (const warning of await warnings(person))
		if (warning.reason === 'confirm')
			await person.on(() =>
				acceptPin(person.opened, warning, warning.key!)
			);
	await work(person);
}
const keyOf = (person: Person): Promise<KeyPair> =>
	openMembershipKey(
		`user-${person.name}`,
		org.id,
		org.members.get(person.name)!.key!,
		person.opened.userKey
	);

// What the device shows of the shared vaults
const shown = (person: Person) =>
	person.on(async () => {
		const records = await readRecords(serverArea);
		const vaults = await openVaults(records, person.opened);
		const { items } = await openItems(records, vaults, person.opened);
		return [...vaults]
			.filter(([id]) => records.vaults.get(id)?.org)
			.map(([id, { name }]) => [
				name,
				...items
					.filter((i) => i.vaultId === id)
					.map((i) => (i.type === 'note' ? i.title : i.type)),
			]);
	});

// A vault with an entry, sealed by `by` for each of the grantees
async function share(
	name: string,
	by: Person,
	grants: Record<string, Right>,
	key?: KeyPair
): Promise<string> {
	const me = key ?? (await keyOf(by));
	const vault = await createSharedVault(name);
	const { id } = vault;
	const publicOf = (grantee: string) => {
		const [kind, to] = grantee.split(':');
		if (kind === 'org') return org.orgKey!.publicKey;
		return kind === 'team'
			? org.teams.get(to)!.key!.publicKey
			: org.members.get(to)!.key!.publicKey;
	};
	const sealed = await Promise.all(
		Object.entries(grants).map(async ([grantee, right]) => {
			const to = publicOf(grantee);
			const wrap = await wrapVaultKey(id, 1, vault.raw, me, to);
			return [grantee, { right, from: me.publicKey, wrap }] as const;
		})
	);
	org.vaults.set(id, {
		...{ id, org: org.id, name: vault.name, revision: 1, seq: 1 },
		...{ epoch: idOf(`epoch-${name}`), version: 1, stale: false },
		grants: new Map(sealed),
	});
	const item = idOf(`item-${name}`);
	const content = {
		...{ type: 'note' as const, title: `In ${name}`, content: '' },
		...{ parentId: null, createdAt: 1 },
	};
	org.items.set(item, {
		...(await sealItem(id, vault.key, item, content)),
		...{ id: item, t: null, revision: 1, kv: 1, editedAt: 1, seq: 1 },
	} as never);
	return id;
}

async function addTeam(id: string, by: Person, members: Person[]) {
	const me = await keyOf(by);
	const team = await createTeamKey();
	const to = { type: 'member' as const, id: org.memberId(by.name) };
	const wrap = await wrapTeamKey(id, 1, to, team, me, me.publicKey);
	org.teams.set(id, {
		id,
		members: new Set([by, ...members].map(({ name }) => name)),
		key: { keyId: 1, publicKey: team.publicKey, stale: false },
		wraps: new Map([[by.name, { from: me.publicKey, wrap }]]),
	});
	return team;
}

const envelopes = () =>
	org.writes.filter(({ path }) => path.endsWith('/fulfill'));

describe('the keys of an organisation', () => {
	it('come by themselves, from person to person', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		// The first org key, held by who made it
		expect(org.orgKey?.wraps.has('ann')).toBe(true);
		const bob = await join('bob');
		await work(bob);
		await share('Shared', ann, { 'member:ann': 'manage' });
		// The org gets its grant from who manages the vault
		await work(ann);
		expect(org.vaults.values().next().value!.grants.has('org')).toBe(true);

		const id = await share('For Bob', ann, {
			'member:ann': 'manage',
			'member:bob': 'read',
		});
		await work(bob);
		expect(await shown(bob)).toEqual([['For Bob', 'In For Bob']]);
		// Sealed to himself: a new device needs no trust in Ann
		const grant = org.vaults.get(id)!.grants.get('member:bob')!;
		expect(grant.from).toBe(org.members.get('bob')!.key!.publicKey);

		// A new admin gets the org key, and with it all vaults
		const cem = await join('cem', 'admin');
		await work(cem);
		expect((await report(cem))?.waiting).toEqual([org.id]);
		await work(ann);
		await confirm(ann);
		await work(cem);
		expect((await report(cem))?.waiting).toEqual([]);
		expect((await shown(cem)).flat()).toContain('In Shared');
		expect(org.orgKey!.wraps.get('cem')!.from).toBe(
			org.members.get('cem')!.key!.publicKey
		);
		for (const person of [ann, bob, cem])
			expect(await warnings(person)).toEqual([]);
	});

	it('of a team come from a member who is no admin', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		const cem = await join('cem');
		for (const person of [ann, bob, cem]) await work(person);
		await addTeam('team', bob, [cem]);
		await share('Of the team', ann, { 'team:team': 'write' });
		await work(cem);
		expect((await report(cem))?.waiting).toEqual([org.id]);
		expect(await shown(cem)).toEqual([]);
		await work(bob);
		// Also to the org
		await confirm(bob);
		expect([...org.teams.get('team')!.wraps.keys()].sort()).toEqual([
			...['bob', 'cem', 'org'],
		]);
		await work(cem);
		expect(await shown(cem)).toEqual([['Of the team', 'In Of the team']]);
	});

	it('are made once by two devices at the same time', async () => {
		const ann = await join('ann', 'owner');
		const other = ann.otherDevice();
		await ann.on(runSync);
		await other.on(runSync);
		await work(ann);
		const { publicKey } = org.members.get('ann')!.key!;
		const shared = org.orgKey!.publicKey;
		// It has not synced since: both keys look missing
		await other.on(async () => {
			expect(await syncOrgKeys(other.opened, () => true)).toBe(true);
		});
		await work(other);
		expect(org.members.get('ann')!.key!.publicKey).toBe(publicKey);
		expect(org.orgKey!.publicKey).toBe(shared);
		expect(await warnings(other)).toEqual([]);
		await share('Shared', ann, { 'member:ann': 'manage' });
		await work(other);
		expect(await shown(other)).toEqual([['Shared', 'In Shared']]);
	});

	it('are made once by two pages at the same time', async () => {
		const ann = await join('ann', 'owner');
		await ann.on(async () => {
			await runSync();
			const pass = () => syncOrgKeys(ann.opened, () => true);
			await Promise.all([pass(), pass()]);
		});
		const isKey = ({ path }: { path: string }) =>
			path.endsWith('/membership-key');
		expect(org.writes.filter(isKey)).toHaveLength(1);
	});

	it('do not come back when the copy goes meanwhile', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		const other = ann.otherDevice();
		await other.on(async () => {
			await runSync();
			ann.server.after = async ({ path }) => {
				if (path.endsWith('/members')) await removeCopy();
			};
			await syncOrgKeys(other.opened, () => true);
			const left = Object.keys(await browser.storage.local.get(null));
			expect(left.filter((key) => /org/i.test(key))).toEqual([]);
		});
	});

	it('never lie unsealed in the storage, and go with the copy', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		await share('Shared', ann, { 'member:ann': 'manage' });
		const pkcs8 = async ({ privateKey }: KeyPair) =>
			Buffer.from(
				await crypto.subtle.exportKey('pkcs8', privateKey)
			).toString('base64url');
		const me = await keyOf(ann);
		const { publicKey, keyId, wraps } = org.orgKey!;
		const orgKey = await openOrgKey(
			...([org.id, keyId, org.memberId('ann')] as const),
			...([wraps.get('ann')!.wrap, me, me.publicKey, publicKey] as const)
		);
		await work(ann);
		await ann.on(async () => {
			const stored =
				JSON.stringify(await browser.storage.local.get(null)) +
				JSON.stringify(await browser.storage.session.get(null));
			for (const key of [me, orgKey, ann.opened.userKey])
				expect(stored).not.toContain((await pkcs8(key)).slice(-43));
			await removeCopy();
			const left = Object.keys(await browser.storage.local.get(null));
			expect(left.filter((key) => /org/i.test(key))).toEqual([]);
			const records = await readRecords(serverArea);
			expect(await openVaults(records, ann.opened)).toEqual(new Map());
		});
	});

	it('wait while the page is locked', async () => {
		const ann = await join('ann', 'owner');
		await ann.on(async () => {
			await runSync();
			const calls = ann.server.calls.length;
			expect(await syncOrgKeys(ann.opened, () => false)).toBe(false);
			expect(ann.server.calls.length).toBe(calls);
			// Locked while it waits for an answer
			let isOpen = true;
			ann.server.after = ({ path }) => {
				if (path.endsWith('/members')) isOpen = false;
			};
			await syncOrgKeys(ann.opened, () => isOpen);
		});
		expect(org.writes).toEqual([]);
	});

	it('need no request once all is done, and none without an organisation', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		await share('Shared', ann, { 'member:ann': 'manage' });
		await work(ann);
		const quiet = async (person: Person) => {
			const { calls } = person.server;
			const before = calls.length;
			await work(person);
			return calls.slice(before).map(({ path }) => path);
		};
		expect(await quiet(ann)).toEqual(['/api/v1/sync']);
		const bob = await Person.create('bob', org);
		await work(bob);
		expect(await quiet(bob)).toEqual(['/api/v1/sync']);
		expect(await report(bob)).toBeNull();
	});

	it('of a resting one stay as they are', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		const before = structuredClone(org.members.get('bob')!);
		org.members.get('bob')!.resting = true;
		const calls = bob.server.calls.length;
		await work(bob);
		expect(bob.server.calls.length).toBe(calls + 1);
		org.members.get('bob')!.resting = false;
		await share('For Bob', ann, { 'member:bob': 'read' });
		await work(bob);
		expect(org.members.get('bob')).toEqual(before);
		expect(await shown(bob)).toEqual([['For Bob', 'In For Bob']]);
	});

	it('are not replaced if the own one does not open', async () => {
		const ann = await join('ann', 'owner');
		const stranger = await createOrgKey();
		const { record } = await createMembershipKey(
			...(['user-ann', org.id, stranger, 1] as const)
		);
		const member = org.members.get('ann')!;
		member.key = { ...record, stale: false };
		member.lastKeyId = 1;
		await work(ann);
		expect(await warnings(ann)).toEqual([
			{ org: org.id, reason: 'closed' },
		]);
		member.key.userKeyId = 1;
		await work(ann);
		expect(await warnings(ann)).toHaveLength(1);
		expect(org.writes).toEqual([]);
	});

	it('get a wrap for a recovery if the policy is on', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		expect(org.members.get('bob')!.recovery).toBeUndefined();
		org.recovery = true;
		await work(bob);
		await confirm(bob);
		const { recovery } = org.members.get('bob')!;
		const me = await keyOf(ann);
		const { wraps, publicKey } = org.orgKey!;
		const orgKey = await openOrgKey(
			...([
				org.id,
				1,
				org.memberId('ann'),
				wraps.get('ann')!.wrap,
			] as const),
			...([me, me.publicKey, publicKey] as const)
		);
		const own = org.members.get('bob')!.key!.publicKey;
		const opened = await openRecovery(
			...([org.id, 1, org.memberId('bob'), 1] as const),
			...([recovery!.wrap, orgKey, own] as const)
		);
		expect(opened.publicKey).toBe(own);
	});
});

describe('trust', () => {
	// `person` has seen everybody
	const swapKey = async (name: string, keyId = 2) => {
		const key = await createOrgKey();
		const member = org.members.get(name)!;
		member.key = { ...member.key!, keyId, publicKey: key.publicKey };
		return key;
	};

	it('gives nothing to a member whose key was swapped', async () => {
		const ann = await join('ann', 'owner');
		const cem = await join('cem');
		await work(ann);
		await work(cem);
		// A request makes her look at the members
		await addTeam('team', ann, [cem]);
		await work(ann);
		expect(envelopes()).toHaveLength(2);
		org.teams.get('team')!.wraps.delete('cem');
		for (const keyId of [2, 1]) {
			await swapKey('cem', keyId);
			await work(ann);
			const { publicKey } = org.members.get('cem')!.key!;
			expect(await warnings(ann)).toEqual([
				{
					...{ org: org.id, member: org.memberId('cem') },
					...{ reason: 'changed', key: { keyId, publicKey } },
				},
			]);
			expect(envelopes()).toHaveLength(2);
		}
		// Only the user can let it pass
		const [warning] = await warnings(ann);
		const other = { ...warning.key!, keyId: 3 };
		await expect(
			ann.on(() => acceptPin(ann.opened, warning, other))
		).rejects.toMatchObject({ code: 'changed' });
		await ann.on(() => acceptPin(ann.opened, warning, warning.key!));
		expect(await warnings(ann)).toEqual([]);
		await work(ann);
		expect(await warnings(ann)).toEqual([]);
		expect(envelopes()).toHaveLength(3);
	});

	it('gives nothing if the request names another key than the list', async () => {
		const ann = await join('ann', 'owner');
		const cem = await join('cem');
		await work(ann);
		await work(cem);
		await addTeam('team', ann, [cem]);
		const { publicKey } = await createOrgKey();
		org.lie = (path, answer) =>
			path.endsWith('/key-requests')
				? (answer as object[]).map((r) =>
						'memberId' in r ? { ...r, publicKey } : r
					)
				: answer;
		await work(ann);
		expect(await warnings(ann)).toEqual([
			{
				...{ org: org.id, member: org.memberId('cem') },
				reason: 'changed',
			},
		]);
		expect(envelopes().map(({ path }) => path)).toEqual([
			expect.stringContaining('team_org'),
		]);
	});

	it('gives nothing to an org key which was swapped', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		// He holds it no more
		await share('Of Bob', bob, { 'member:bob': 'manage' });
		const evil = await createOrgKey();
		org.orgKey!.publicKey = evil.publicKey;
		org.recovery = true;
		await work(bob);
		expect(await warnings(bob)).toEqual([
			{
				...{ org: org.id, reason: 'changed' },
				key: { keyId: 1, publicKey: evil.publicKey },
			},
		]);
		expect(envelopes()).toEqual([]);
		expect(org.members.get('bob')!.recovery).toBeUndefined();
	});

	it('gives the org key to nobody who is no admin', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		const { publicKey } = org.members.get('bob')!.key!;
		org.more.push({
			...{ id: 'a', kind: 'org_key', memberId: org.memberId('bob') },
			...{ keyId: 1, publicKey, orgKeyId: 1 },
		});
		await work(ann);
		expect(envelopes()).toEqual([]);
	});

	it('makes no second org key when the server has lost the first', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		org.orgKey = null;
		await work(ann);
		expect(org.orgKey).toBeNull();
		expect(await warnings(ann)).toEqual([
			{ org: org.id, reason: 'changed' },
		]);
		// One look at the members with each sync, not with each page
		const before = ann.server.calls.length;
		await ann.on(() => syncOrgKeys(ann.opened, () => true));
		expect(ann.server.calls.length).toBe(before);
	});

	it('opens nothing from a sender nobody knows', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		const stranger = await createOrgKey();
		await share('Trap', bob, { 'member:bob': 'manage' }, stranger);
		await work(bob);
		expect(await shown(bob)).toEqual([]);
		expect(await warnings(bob)).toEqual([
			{ org: org.id, reason: 'sender' },
		]);
		expect(envelopes()).toEqual([]);
	});

	it('takes an org key only from an owner or admin', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		const cem = await join('cem', 'admin');
		for (const person of [ann, bob, cem]) await work(person);
		// The public key is the right one, but Bob is no admin
		const me = await keyOf(ann);
		const { wraps, publicKey } = org.orgKey!;
		const orgKey = await openOrgKey(
			...([
				org.id,
				1,
				org.memberId('ann'),
				wraps.get('ann')!.wrap,
			] as const),
			...([me, me.publicKey, publicKey] as const)
		);
		const by = await keyOf(bob);
		const to = org.members.get('cem')!.key!.publicKey;
		const wrap = await wrapOrgKey(
			...([org.id, 1, org.memberId('cem'), orgKey, by, to] as const)
		);
		wraps.set('cem', { from: by.publicKey, wrap });
		await work(cem);
		expect(await warnings(cem)).toEqual([
			{ org: org.id, reason: 'sender' },
		]);
		expect(wraps.get('cem')!.wrap).toBe(wrap);
	});

	it('refuses `org` as the id of a member', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		const { publicKey } = await createOrgKey();
		org.lie = (path, answer) =>
			path.endsWith('/members')
				? [
						...(answer as MemberDto[]),
						{
							...(answer as MemberDto[])[0],
							id: 'org',
							key: { keyId: 2, publicKey },
						},
					]
				: answer;
		await share('Of Bob', bob, { 'member:bob': 'manage' });
		org.teams.clear();
		await work(bob);
		// Nothing of that list counts
		expect(envelopes()).toEqual([]);
	});

	it('wraps nothing to or with a stale key', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		await share('Of Bob', bob, { 'member:bob': 'manage' });
		org.members.get('bob')!.key!.stale = true;
		await work(bob);
		expect(envelopes()).toEqual([]);
		org.members.get('bob')!.key!.stale = false;
		org.orgKey!.stale = true;
		org.recovery = true;
		// The server lists none; one that does gets nothing either
		const { publicKey } = org.orgKey!;
		org.more.push({
			...{ id: 'a', kind: 'vault_org', keyId: 1, publicKey },
			...{ vaultId: [...org.vaults.keys()][0], keyVersion: 1 },
		});
		await work(bob);
		expect(envelopes()).toEqual([]);
		expect(org.members.get('bob')!.recovery).toBeUndefined();
	});
});

// Of those which have renewed theirs, by public key
const keys = new Map<string, KeyPair>();

// `name` has another membership key, and tells `to`
async function renew(name: string, by: KeyPair, to: Person, keyId = 2) {
	const person = org.members.get(name)!;
	const key = await createOrgKey();
	const subject = person.id;
	const recipient = {
		memberId: org.memberId(to.name),
		publicKey: org.members.get(to.name)!.key!.publicKey,
	};
	const wrap = await vouch(
		...([org.id, subject, keyId, key.publicKey, by, recipient] as const)
	);
	person.key = { ...person.key!, keyId, publicKey: key.publicKey };
	org.members.get(to.name)!.vouches.push({
		...{ id: `v${keyId}-${key.publicKey}`, subject, keyId },
		...{ from: by.publicKey, wrap },
	});
	return key;
}

describe('a confirmation', () => {
	const ask = (
		key: { keyId: number; publicKey: string },
		member?: string
	) => ({
		...{ org: org.id, reason: 'confirm', ...(member && { member }) },
		key: { keyId: key.keyId, publicKey: key.publicKey },
	});

	it('comes before an admin gets the org key, also an invented one', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		org.join('eve', 'admin');
		const { publicKey } = await createOrgKey();
		const eve = org.members.get('eve')!;
		eve.key = { ...{ keyId: 1, publicKey }, wrap: 'x', stale: false };
		const cem = await join('cem');
		await work(cem);
		await addTeam('team', ann, [cem]);
		// Not only once, and the others go on
		for (let n = 0; n < 2; n++) {
			await work(ann);
			expect(await warnings(ann)).toEqual([ask(eve.key, eve.id)]);
			expect(org.orgKey!.wraps.has('eve')).toBe(false);
		}
		expect(org.teams.get('team')!.wraps.has('cem')).toBe(true);
		const [warning] = await warnings(ann);
		await expect(
			ann.on(() =>
				acceptPin(ann.opened, warning, { ...warning.key!, keyId: 2 })
			)
		).rejects.toMatchObject({ code: 'changed' });
		await confirm(ann);
		expect(org.orgKey!.wraps.has('eve')).toBe(true);
		expect(await warnings(ann)).toEqual([]);
	});

	it('comes also for a member who was pinned long ago', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(bob);
		await work(ann);
		await addTeam('team', ann, [bob]);
		await work(ann);
		expect(await warnings(ann)).toEqual([]);
		const member = org.members.get('bob')!;
		member.role = 'admin';
		await work(ann);
		expect(await warnings(ann)).toEqual([ask(member.key!, member.id)]);
		expect(org.orgKey!.wraps.has('bob')).toBe(false);
	});

	it('for the org is asked once, before anything else is sealed to it', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		const bob = await join('bob');
		await work(bob);
		for (const name of ['One', 'Two', 'Three'])
			await share(name, bob, { 'member:bob': 'manage' });
		await pass(bob);
		await bob.on(async () => {
			await runSync();
			const seal = vi.spyOn(crypto.subtle, 'encrypt');
			await syncOrgKeys(bob.opened, () => true);
			// Only for the first of them
			expect(seal).toHaveBeenCalledTimes(1);
		});
		expect(await warnings(bob)).toEqual([ask(org.orgKey!)]);
		await confirm(bob);
		expect(envelopes()).toHaveLength(3);
	});

	it('is found beside another warning about the same member', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		const cem = await join('cem', 'admin');
		await work(cem);
		await addTeam('team', ann, [cem]);
		const { publicKey } = await createOrgKey();
		org.lie = (path, answer) =>
			path.endsWith('/key-requests')
				? (answer as { kind: string }[]).map((r) =>
						r.kind === 'team_key' ? { ...r, publicKey } : r
					)
				: answer;
		org.more.push({
			...{ id: 'a', kind: 'team_key', teamId: 'team', teamKeyId: 1 },
			...{ memberId: org.memberId('cem'), keyId: 1, publicKey },
		});
		await work(ann);
		const found = await warnings(ann);
		expect(found.map(({ reason, key }) => [reason, !!key])).toEqual([
			['changed', false],
			['confirm', true],
		]);
		await ann.on(() => acceptPin(ann.opened, found[1], found[1].key!));
		expect(await warnings(ann)).toEqual([found[0]]);
	});

	it('does not take back a pin which has moved on', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		const cem = await join('cem', 'admin');
		await work(cem);
		await work(ann);
		const [old] = await warnings(ann);
		expect(old).toMatchObject({ reason: 'confirm' });
		const other = ann.otherDevice();
		await work(other);
		await renew('cem', await keyOf(cem), ann);
		await work(other);
		await ann.on(async () => {
			await runSync();
			await expect(
				acceptPin(ann.opened, old, old.key!)
			).rejects.toMatchObject({ code: 'changed' });
		});
		await work(ann);
		const { key } = org.members.get('cem')!;
		expect(await warnings(ann)).toEqual([ask(key!, org.memberId('cem'))]);
	});

	it('does not make old what the same key has sealed', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		const cem = await join('cem', 'admin');
		await work(cem);
		await work(ann);
		await share('Of Cem', cem, { 'member:ann': 'read' });
		await ann.on(async () => {
			await runSync();
			const [warning] = (await orgReportItem.getValue())!.warnings;
			await acceptPin(ann.opened, warning, warning.key!);
			const { states } = await readOrgs();
			expect(states.get(org.id)!.former).toEqual([]);
		});
	});

	it.each(['recovery', 'vault', 'team'])(
		'comes before something is sealed to the org: %s',
		async (what) => {
			const ann = await join('ann', 'owner');
			await work(ann);
			const real = org.orgKey!.publicKey;
			const { publicKey } = await createOrgKey();
			org.orgKey!.publicKey = publicKey;
			const bob = await join('bob');
			await work(bob);
			expect(await warnings(bob)).toEqual([]);
			const isSent = () => {
				if (what === 'recovery')
					return !!org.members.get('bob')!.recovery;
				if (what === 'team')
					return org.teams.get('team')!.wraps.has('org');
				return org.vaults.values().next().value!.grants.has('org');
			};
			if (what === 'recovery') org.recovery = true;
			if (what === 'team') await addTeam('team', bob, [ann]);
			if (what === 'vault')
				await share('Of Bob', bob, { 'member:bob': 'manage' });
			await work(bob);
			expect(await warnings(bob)).toEqual([ask({ keyId: 1, publicKey })]);
			expect(isSent()).toBe(false);
			// Teams pass on their keys by themselves
			if (what === 'team')
				expect(org.teams.get('team')!.wraps.has('ann')).toBe(true);
			// The user has seen that it is another one
			org.orgKey!.publicKey = real;
			await work(bob);
			expect(await warnings(bob)).toMatchObject([{ reason: 'changed' }]);
			org.orgKey!.publicKey = publicKey;
			await work(bob);
			await confirm(bob);
			expect(await warnings(bob)).toEqual([]);
			expect(isSent()).toBe(true);
		}
	);

	it('is not needed for reading and writing, nor by who made the org key', async () => {
		const ann = await join('ann', 'owner');
		org.recovery = true;
		await work(ann);
		expect(org.members.get('ann')!.recovery).toBeDefined();
		org.recovery = false;
		const bob = await join('bob');
		await work(bob);
		await addTeam('team', ann, [bob]);
		await share('One', ann, {
			'member:ann': 'manage',
			'member:bob': 'read',
		});
		await share('Two', ann, { 'team:team': 'write' });
		for (const person of [ann, bob]) await work(person);
		expect(org.teams.get('team')!.wraps.has('org')).toBe(true);
		expect(await shown(bob)).toHaveLength(2);
		for (const person of [ann, bob])
			expect(await warnings(person)).toEqual([]);
	});

	it('counts on the other devices, whatever list the server sends', async () => {
		await work(await join('ann', 'owner'));
		const bob = await join('bob');
		await work(bob);
		const member = org.members.get('bob')!;
		const older = member.pins!;
		org.recovery = true;
		await work(bob);
		await confirm(bob);
		const other = bob.otherDevice();
		delete member.recovery;
		await work(other);
		expect(member.recovery).toBeDefined();
		// Who knows it keeps it; a new device has to ask again
		member.pins = older;
		member.pinsRevision++;
		for (const device of [bob, other, bob.otherDevice()]) {
			delete member.recovery;
			await work(device);
			const isKnown = device === bob || device === other;
			expect(!!member.recovery).toBe(isKnown);
			expect(await warnings(device)).toEqual(
				isKnown ? [] : [ask(org.orgKey!)]
			);
		}
	});
});

describe('a vouch', () => {
	it('from the pinned sender moves the pin, twice in a row', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		const first = await keyOf(ann);
		await share('Before', ann, { 'member:bob': 'read' });
		const second = await renew('ann', first, bob);
		await renew('ann', second, bob, 3);
		await bob.on(async () => {
			await runSync();
			await syncOrgKeys(bob.opened, () => true);
		});
		// Not even for a moment
		expect(await warnings(bob)).toEqual([]);
		await work(bob);
		expect(await warnings(bob)).toEqual([]);
		expect(org.members.get('bob')!.vouches).toEqual([]);
		// What the old key has sealed stays open until it is renewed
		expect(await shown(bob)).toEqual([['Before', 'In Before']]);
	});

	it('from anyone else moves nothing', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		await renew('ann', await createOrgKey(), bob);
		await work(bob);
		const { publicKey } = org.members.get('ann')!.key!;
		const member = org.memberId('ann');
		expect(await warnings(bob)).toEqual(
			expect.arrayContaining([
				{ org: org.id, member, reason: 'sender' },
				{
					...{ org: org.id, member, reason: 'changed' },
					key: { keyId: 2, publicKey },
				},
			])
		);
		expect(org.members.get('bob')!.vouches).toHaveLength(1);
	});

	it('for somebody who has left goes without a warning', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		const cem = await join('cem');
		for (const person of [ann, bob, cem]) await work(person);
		await renew('cem', await keyOf(cem), bob);
		org.members.delete('cem');
		await work(bob);
		expect(org.members.get('bob')!.vouches).toEqual([]);
		expect(await warnings(bob)).toEqual([]);
	});

	it('about somebody seen in the same pass goes without a warning', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		await work(await join('cem'));
		await renew('cem', await createOrgKey(), bob);
		await pass(bob);
		expect(await warnings(bob)).toEqual([]);
		await work(bob);
		expect(await warnings(bob)).toEqual([]);
		expect(org.members.get('bob')!.vouches).toEqual([]);
	});

	describe('for a new org key', () => {
		// `sender`: undefined, nobody vouches for it
		async function renewOrg(by: Person, to: Person[], sender?: KeyPair) {
			const next = await createOrgKey();
			const { publicKey } = next;
			const keyId = org.orgKey!.keyId + 1;
			const me = await keyOf(by);
			for (const { name } of sender ? to : []) {
				const { id: memberId, key, vouches } = org.members.get(name)!;
				const recipient = { memberId, publicKey: key!.publicKey };
				const wrap = await vouch(
					...([org.id, 'org', keyId, publicKey] as const),
					...([sender!, recipient] as const)
				);
				const from = sender!.publicKey;
				const id = `org-${keyId}`;
				vouches.push({ id, subject: 'org', keyId, from, wrap });
			}
			const wraps = new Map<string, { from: string; wrap: string }>();
			for (const [name, { id, role, key }] of org.members) {
				if (role === 'member' || !key) continue;
				const wrap = await wrapOrgKey(
					...([org.id, keyId, id, next, me, key.publicKey] as const)
				);
				wraps.set(name, { from: me.publicKey, wrap });
			}
			org.orgKey = { keyId, publicKey, stale: false, wraps };
			return next;
		}
		const orgKeyOf = async (person: Person) => {
			const { keyId, publicKey, wraps } = org.orgKey!;
			const { from, wrap } = wraps.get(person.name)!;
			return openOrgKey(
				...([org.id, keyId, org.memberId(person.name), wrap] as const),
				...([await keyOf(person), from, publicKey] as const)
			);
		};
		const begin = async () => {
			const ann = await join('ann', 'owner');
			const bob = await join('bob');
			const cem = await join('cem', 'admin');
			for (const person of [ann, bob, cem, ann]) await work(person);
			for (const person of [ann, cem, bob]) await confirm(person);
			await share('Of Ann', ann, { 'member:bob': 'read' });
			await work(bob);
			org.writes.length = 0;
			return { ann, bob, cem };
		};
		const isStopped = async (bob: Person) => {
			const { keyId, publicKey } = org.orgKey!;
			expect(await warnings(bob)).toEqual([
				{
					...{ org: org.id, reason: 'changed' },
					key: { keyId, publicKey },
				},
			]);
			expect(org.members.get('bob')!.recovery).toBeUndefined();
			expect(envelopes()).toEqual([]);
		};

		it('counts from no admin, invented or not', async () => {
			const { ann, bob } = await begin();
			const evil = await createOrgKey();
			org.join('eve', 'admin');
			const { publicKey } = evil;
			org.members.get('eve')!.key = {
				...{ keyId: 1, publicKey, wrap: 'x', stale: false },
			};
			org.recovery = true;
			for (const sender of [evil, await keyOf(ann)]) {
				org.members.get('bob')!.vouches = [];
				org.orgKey!.keyId = 1;
				await renewOrg(ann, [bob], sender);
				await work(bob);
				await isStopped(bob);
			}
		});

		it('counts from the old one, whoever has renewed it', async () => {
			const { bob, cem } = await begin();
			await renewOrg(cem, [bob], await orgKeyOf(cem));
			await work(bob);
			expect(await warnings(bob)).toEqual([]);
			org.recovery = true;
			await work(bob);
			await confirm(bob);
			const member = org.members.get('bob')!;
			expect(member.vouches).toEqual([]);
			expect(member.recovery).toMatchObject({ orgKeyId: 2 });
			expect(await shown(bob)).toEqual([['Of Ann', 'In Of Ann']]);
		});

		it('leads through two while offline, also on another device', async () => {
			const { ann, bob, cem } = await begin();
			const other = bob.otherDevice();
			await work(other);
			const second = await renewOrg(cem, [bob], await orgKeyOf(cem));
			await renewOrg(ann, [bob], second);
			for (const device of [bob, other]) {
				await work(device);
				expect(await warnings(device)).toEqual([]);
			}
			org.recovery = true;
			await work(other);
			await confirm(other);
			const { recovery } = org.members.get('bob')!;
			expect(recovery).toMatchObject({ orgKeyId: 3 });
		});

		it('from the old one goes on with the confirmation', async () => {
			const { ann, bob } = await begin();
			org.recovery = true;
			await work(bob);
			await confirm(bob);
			await renewOrg(ann, [bob], await orgKeyOf(ann));
			await work(bob);
			expect(await warnings(bob)).toEqual([]);
			expect(org.members.get('bob')!.recovery).toMatchObject({
				orgKeyId: 2,
			});
		});

		it('is missing for a replaced one, which takes a click', async () => {
			const { ann, bob } = await begin();
			org.recovery = true;
			await renewOrg(ann, [bob]);
			await work(bob);
			await isStopped(bob);
			const [warning] = await warnings(bob);
			await bob.on(() => acceptPin(bob.opened, warning, warning.key!));
			await work(bob);
			expect(await warnings(bob)).toEqual([]);
			const { recovery } = org.members.get('bob')!;
			expect(recovery).toMatchObject({ orgKeyId: 2 });
		});
	});

	it('which was sent again does not bring an old key back', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		const first = await keyOf(ann);
		const second = await renew('ann', first, bob);
		const [replayed] = org.members.get('bob')!.vouches;
		const third = await renew('ann', second, bob, 3);
		await work(bob);
		org.members.get('bob')!.vouches = [replayed];
		await work(bob);
		expect(org.members.get('bob')!.vouches).toEqual([]);
		expect(await warnings(bob)).toEqual([]);
		// The third one still counts
		await share('After', ann, { 'member:bob': 'read' }, third);
		await work(bob);
		expect(await shown(bob)).toEqual([['After', 'In After']]);
	});
});

describe('the pins', () => {
	// Without those about the key of the org
	const aboutMembers = async (person: Person) =>
		(await warnings(person)).filter(({ member }) => member);

	it('are the same on a second device', async () => {
		const ann = await join('ann', 'owner');
		const cem = await join('cem');
		await work(cem);
		await work(ann);
		await addTeam('team', ann, [cem]);
		await work(ann);
		const count = envelopes().length;
		org.teams.get('team')!.wraps.delete('cem');
		const { publicKey } = await createOrgKey();
		const { key } = org.members.get('cem')!;
		org.members.get('cem')!.key = { ...key!, publicKey };
		const other = ann.otherDevice();
		await work(other);
		expect(await aboutMembers(other)).toMatchObject([
			{ reason: 'changed' },
		]);
		expect(envelopes()).toHaveLength(count);
	});

	it('of two devices are joined, and a contradiction counts as changed', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		const other = ann.otherDevice();
		await work(other);
		const cem = await join('cem');
		await work(cem);
		await addTeam('team', ann, [cem]);
		// Both see him for the first time, but not with the same key
		await ann.on(runSync);
		await other.on(runSync);
		await work(ann);
		org.teams.get('team')!.wraps.delete('cem');
		const { key } = org.members.get('cem')!;
		const { publicKey } = await createOrgKey();
		org.members.get('cem')!.key = { ...key!, publicKey };
		const count = envelopes().length;
		await other.on(async () => {
			// From before the pins of the first device
			expect(await syncOrgKeys(other.opened, () => true)).toBe(true);
		});
		expect(envelopes()).toHaveLength(count);
		await work(other);
		expect(await aboutMembers(other)).toMatchObject([
			{ reason: 'changed' },
		]);
		// Neither of the two keys on the first one either
		org.members.get('cem')!.key = key;
		await work(ann);
		expect(await aboutMembers(ann)).toMatchObject([{ reason: 'changed' }]);
		expect(envelopes()).toHaveLength(count);
	});

	it('stay disputed when the server sends an older list again', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		const other = ann.otherDevice();
		await work(other);
		const cem = await join('cem');
		await work(cem);
		await addTeam('team', ann, [cem]);
		await ann.on(runSync);
		await other.on(runSync);
		await work(ann);
		const member = org.members.get('ann')!;
		const older = member.pins!;
		const { publicKey } = await createOrgKey();
		const cemKey = org.members.get('cem')!;
		const seen = cemKey.key!.publicKey;
		cemKey.key = { ...cemKey.key!, publicKey };
		org.teams.get('team')!.wraps.delete('cem');
		await other.on(() => syncOrgKeys(other.opened, () => true));
		await work(other);
		expect(await aboutMembers(other)).toMatchObject([
			{ reason: 'changed' },
		]);
		member.pins = older;
		member.pinsRevision++;
		// Which this device has seen once
		cemKey.key = { ...cemKey.key, publicKey: seen };
		const count = envelopes().length;
		await work(other);
		expect(await aboutMembers(other)).toMatchObject([
			{ reason: 'changed' },
		]);
		expect(envelopes()).toHaveLength(count);
	});

	it('of a key which another device was made to trust are not taken', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		const member = org.members.get('bob')!;
		const older = member.pins!;
		const cem = await join('cem');
		await work(cem);
		await addTeam('team', bob, [cem]);
		await work(bob);
		const { wraps } = org.teams.get('team')!;
		// The second device gets the list without Cem, and an invented key
		member.pins = older;
		member.pinsRevision++;
		const evil = await createOrgKey();
		const { publicKey } = evil;
		const cemKey = org.members.get('cem')!;
		cemKey.key = { ...cemKey.key!, publicKey };
		const other = bob.otherDevice();
		wraps.delete('cem');
		await pass(other);
		await renew('cem', evil, bob);
		await work(other);
		wraps.delete('cem');
		const count = envelopes().length;
		await work(bob);
		expect(await aboutMembers(bob)).toMatchObject([{ reason: 'changed' }]);
		expect(envelopes()).toHaveLength(count);
	});

	it.each([1, 2, 4])(
		'follow %i renewals which only the other device has heard of',
		async (times) => {
			const ann = await join('ann', 'owner');
			const bob = await join('bob');
			await work(ann);
			await work(bob);
			const other = bob.otherDevice();
			await work(other);
			// Each of the two is the one which hears of it, once
			for (const [first, second] of [
				[bob, other],
				[other, bob],
			]) {
				const { keyId } = org.members.get('ann')!.key!;
				let key = keys.get(org.members.get('ann')!.key!.publicKey);
				key ??= await keyOf(ann);
				for (let n = 1; n <= times; n++) {
					key = await renew('ann', key, bob, keyId + n);
					keys.set(key.publicKey, key);
					await work(first);
				}
				expect(await aboutMembers(first)).toEqual([]);
				await addTeam('team', bob, [ann]);
				await work(second);
				const found = await aboutMembers(second);
				const { wraps } = org.teams.get('team')!;
				if (times < 4) {
					expect(found).toEqual([]);
					expect(wraps.has('ann')).toBe(true);
					continue;
				}
				// Offline for too long: one click, and the first one follows
				expect(found).toMatchObject([{ reason: 'changed' }]);
				expect(wraps.has('ann')).toBe(false);
				await second.on(() =>
					acceptPin(second.opened, found[0], found[0].key!)
				);
				for (const device of [second, first]) {
					wraps.delete('ann');
					await work(device);
					expect(await aboutMembers(device)).toEqual([]);
					expect(wraps.has('ann')).toBe(true);
				}
				return;
			}
		}
	);

	it.each([0, 2])(
		'of a key %i accepted on one device move on the other, and stay',
		async (more) => {
			const ann = await join('ann', 'owner');
			const bob = await join('bob');
			const member = org.members.get('ann')!;
			await work(ann);
			// First seen with number 2: the next one is lower or higher
			member.key = {
				...member.key!,
				...(await createOrgKey()),
				keyId: 2,
			};
			await work(bob);
			const other = bob.otherDevice();
			await work(other);
			const { publicKey } = await createOrgKey();
			member.key = { ...member.key, publicKey, keyId: 1 + more };
			await addTeam('team', bob, [ann]);
			await work(bob);
			const [warning] = await aboutMembers(bob);
			expect(warning).toMatchObject({ key: { publicKey } });
			await bob.on(() => acceptPin(bob.opened, warning, warning.key!));
			for (const device of [bob, other, bob, other]) {
				const { wraps } = org.teams.get('team')!;
				wraps.delete('ann');
				await work(device);
				expect(await aboutMembers(device)).toEqual([]);
				expect(wraps.has('ann')).toBe(true);
			}
		}
	);

	it('of two devices which accept different keys stay until a click', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		const other = bob.otherDevice();
		await work(other);
		const member = org.members.get('ann')!;
		await addTeam('team', bob, [ann]);
		const { wraps } = org.teams.get('team')!;
		const swap = async () => {
			const { publicKey } = await createOrgKey();
			member.key = { ...member.key!, publicKey, keyId: 2 };
			wraps.delete('ann');
		};
		const accept = async (device: Person) => {
			const [warning] = await aboutMembers(device);
			await device.on(() =>
				acceptPin(device.opened, warning, warning.key!)
			);
		};
		await swap();
		const chosen = member.key!;
		await pass(bob);
		await swap();
		await pass(other);
		await accept(bob);
		await accept(other);
		await work(bob);
		const count = envelopes().length;
		await work(other);
		await work(bob);
		for (const device of [bob, other])
			expect(await aboutMembers(device)).toMatchObject([
				{ reason: 'changed' },
			]);
		expect(envelopes()).toHaveLength(count);
		// The click names both sides, so the other device follows
		member.key = chosen;
		await work(bob);
		await accept(bob);
		for (const device of [bob, other, bob]) {
			wraps.delete('ann');
			await work(device);
			expect(await aboutMembers(device)).toEqual([]);
			expect(wraps.has('ann')).toBe(true);
		}
	});

	it('which moved keep open on every device what was here', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		// He cannot seal it to himself
		const { intercept } = bob.server;
		bob.server.intercept = (call) =>
			call.path.endsWith('/grants/mine')
				? new Response('{"code":"NF"}', { status: 404 })
				: intercept(call);
		await work(ann);
		await work(bob);
		const first = await keyOf(ann);
		await share('Before', ann, { 'member:bob': 'read' });
		await work(bob);
		const other = bob.otherDevice();
		await work(other);
		expect(await shown(other)).toEqual([['Before', 'In Before']]);
		await renew('ann', first, bob);
		await work(bob);
		expect(await shown(bob)).toEqual([['Before', 'In Before']]);
		await other.on(runSync);
		// At once, and after the pass
		expect(await shown(other)).toEqual([['Before', 'In Before']]);
		await work(other);
		expect(await aboutMembers(other)).toEqual([]);
		expect(await shown(other)).toEqual([['Before', 'In Before']]);
	});

	it('of a lower number need one click on each device, and stay', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		const other = bob.otherDevice();
		const restored = structuredClone(org.members.get('ann')!.key!);
		await renew('ann', await keyOf(ann), bob);
		await work(bob);
		await work(other);
		expect(await aboutMembers(other)).toEqual([]);
		org.members.get('ann')!.key = restored;
		await join('cem');
		// Something new to look at the members for
		await addTeam('team', bob, [ann]);
		const { wraps } = org.teams.get('team')!;
		const accept = async (device: Person) => {
			wraps.delete('ann');
			await work(device);
			const [warning] = await aboutMembers(device);
			expect(warning).toMatchObject({ key: { keyId: 1 } });
			await device.on(() =>
				acceptPin(device.opened, warning, warning.key!)
			);
			await work(device);
			expect(await aboutMembers(device)).toEqual([]);
		};
		// Somebody new, so that `device` stores its list on the server
		const store = async (device: Person, name: string) => {
			await work(await join(name));
			org.teams.get('team')!.members.add(name);
			const { pinsRevision } = org.members.get('bob')!;
			await work(device);
			expect(org.members.get('bob')!.pinsRevision).toBeGreaterThan(
				pinsRevision
			);
		};
		// What Ann seals again: it needs the pin
		const look = async (device: Person) => {
			wraps.delete('ann');
			await work(device);
			expect(await aboutMembers(device)).toEqual([]);
			expect(wraps.has('ann')).toBe(true);
		};
		await accept(bob);
		// The other one still has the higher number
		await store(other, 'dan');
		await look(bob);
		await accept(other);
		await store(bob, 'eve');
		await store(other, 'fay');
		await look(bob);
		await look(other);
	});

	it('of an older list from the server do not come back', async () => {
		const ann = await join('ann', 'owner');
		const cem = await join('cem');
		await work(cem);
		await addTeam('team', cem, [ann]);
		await work(ann);
		await work(cem);
		await work(ann);
		const member = org.members.get('ann')!;
		// It forgets whom she has seen
		delete member.pins;
		member.pinsRevision = 0;
		const { publicKey } = await createOrgKey();
		const { key } = org.members.get('cem')!;
		org.members.get('cem')!.key = { ...key!, publicKey };
		await share(
			'Of the team',
			cem,
			{ 'team:team': 'read' },
			await createOrgKey()
		);
		await work(ann);
		expect(await aboutMembers(ann)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ reason: 'changed' }),
			])
		);
	});
});

describe('the own membership key', () => {
	// Bob knows everybody, and the server wants his private key
	async function begin() {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		const member = org.members.get('bob')!;
		const real = structuredClone(member.key!);
		org.writes.length = 0;
		return { ann, bob, member, real };
	}
	async function swapOrg() {
		const { publicKey } = await createOrgKey();
		org.orgKey!.publicKey = publicKey;
		org.recovery = true;
		return { keyId: 1, publicKey };
	}
	const forget = (member: { pins?: string; pinsRevision: number }) => {
		delete member.pins;
		member.pinsRevision = 0;
	};
	const own = ({
		keyId,
		publicKey,
	}: {
		keyId: number;
		publicKey: string;
	}) => ({
		...{ org: org.id, reason: 'own' },
		key: { keyId, publicKey },
	});
	const isSafe = (name: string) => {
		expect(org.members.get(name)!.recovery).toBeUndefined();
		expect(envelopes()).toEqual([]);
	};

	it('is not made anew when it is gone, and the pins outlive it', async () => {
		const { bob, member, real } = await begin();
		member.key = null;
		forget(member);
		await work(bob);
		expect(await warnings(bob)).toEqual([{ org: org.id, reason: 'own' }]);
		expect(org.writes).toEqual([]);
		// The old one again, without pins and with another org key
		member.key = real;
		const evil = await swapOrg();
		await work(bob);
		expect(await warnings(bob)).toEqual([
			{ org: org.id, reason: 'changed', key: evil },
		]);
		isSafe('bob');
	});

	it('is made anew after a click, and still with the pins', async () => {
		const { bob, member, real } = await begin();
		member.key = null;
		forget(member);
		await work(bob);
		const [warning] = await warnings(bob);
		await expect(
			bob.on(() => acceptOwn(bob.opened, warning, real))
		).rejects.toMatchObject({ code: 'changed' });
		await bob.on(() => acceptOwn(bob.opened, warning, warning.key));
		const evil = await swapOrg();
		await work(bob);
		expect(member.key).toMatchObject({ keyId: 2 });
		expect(await warnings(bob)).toEqual([
			{ org: org.id, reason: 'changed', key: evil },
		]);
		isSafe('bob');
		// Not back to the first one after that
		member.key = real;
		forget(member);
		await work(bob);
		expect(await warnings(bob)).toEqual([own(real)]);
		await share('For Bob', bob, { 'member:bob': 'read' });
		await bob.on(runSync);
		expect(await shown(bob)).toEqual([]);
		isSafe('bob');
	});

	it('starts again at 1 after leaving and joining, with one click', async () => {
		const { bob, member } = await begin();
		member.key = null;
		member.lastKeyId = 0;
		forget(member);
		await work(bob);
		const [warning] = await warnings(bob);
		await bob.on(() => acceptOwn(bob.opened, warning));
		await work(bob);
		expect(member.key).toMatchObject({ keyId: 1 });
		expect(await warnings(bob)).toEqual([]);
	});

	it('under the same number but another one opens nothing until a click', async () => {
		const { bob, member } = await begin();
		const { record } = await createMembershipKey(
			...(['user-bob', org.id, bob.opened.userKey, 1] as const)
		);
		member.key = { ...record, stale: false };
		forget(member);
		await work(bob);
		const [warning] = await warnings(bob);
		expect(warning).toEqual(own(record));
		expect(org.writes).toEqual([]);
		await bob.on(() => acceptOwn(bob.opened, warning, warning.key));
		// The pins were made with another key: all are seen for the first time
		org.orgKey!.publicKey = (await createOrgKey()).publicKey;
		await work(bob);
		expect(await warnings(bob)).toEqual([]);
		expect(member.pins).toBeDefined();
	});

	it('which another device has renewed keeps the pins', async () => {
		const { bob, member } = await begin();
		const old = await keyOf(bob);
		const { record } = await createMembershipKey(
			...(['user-bob', org.id, bob.opened.userKey, 2] as const)
		);
		member.key = { ...record, stale: false };
		member.lastKeyId = 2;
		const pins = await openPins('user-bob', org.id, member.pins!, old);
		forget(member);
		const evil = await swapOrg();
		// Whoever renews it seals the pins anew
		await work(bob);
		expect(await warnings(bob)).toEqual([
			{ ...own(record), reason: 'pins' },
		]);
		expect(org.writes).toEqual([]);
		const key = await keyOf(bob);
		member.pins = await sealPins('user-bob', org.id, pins, key);
		member.pinsRevision = 3;
		await work(bob);
		expect(await warnings(bob)).toEqual([
			{ org: org.id, reason: 'changed', key: evil },
		]);
		isSafe('bob');
	});

	// The server hides the real key from a new device, which makes one and pins an
	// org key of the server
	async function beginFalsely(keyId: number) {
		await work(await join('ann', 'owner'));
		const bob = await join('bob');
		const member = org.members.get('bob')!;
		member.lastKeyId = keyId - 1;
		await work(bob);
		const { key, pins } = structuredClone(member);
		const real = org.orgKey!.publicKey;
		const other = bob.otherDevice();
		const evil = await swapOrg();
		org.recovery = false;
		member.key = null;
		member.lastKeyId = 0;
		forget(member);
		await work(other);
		expect(member.key).toMatchObject({ keyId: 1 });
		expect(await warnings(other)).toEqual([]);
		member.key = key;
		member.lastKeyId = keyId;
		forget(member);
		org.recovery = true;
		org.writes.length = 0;
		return { other, member, key: key!, pins, real, evil };
	}

	it('with a higher number and no pins gives nothing after a false start', async () => {
		const { other, key } = await beginFalsely(2);
		await work(other);
		expect(await warnings(other)).toEqual([
			{ ...own(key), reason: 'pins' },
		]);
		expect(org.writes).toEqual([]);
		isSafe('bob');
	});

	it('takes no pins of a false start along after a click', async () => {
		const { other, member, key, pins, real, evil } = await beginFalsely(1);
		member.pins = pins;
		member.pinsRevision = 3;
		await work(other);
		const [warning] = await warnings(other);
		expect(warning).toEqual(own(key));
		await other.on(() => acceptOwn(other.opened, warning, warning.key));
		await work(other);
		expect(await warnings(other)).toEqual([
			{ org: org.id, reason: 'changed', key: evil },
		]);
		isSafe('bob');
		// The list knows the real one: no dispute
		org.orgKey!.publicKey = real;
		await work(other);
		expect(await warnings(other)).toMatchObject([{ reason: 'confirm' }]);
		isSafe('bob');
		await confirm(other);
		expect(member.recovery).toBeDefined();
	});

	it('opens nothing after a click which a false start has let in', async () => {
		const { other, member, pins } = await beginFalsely(1);
		member.pins = pins;
		member.pinsRevision = 3;
		const id = await share(
			...(['Planted', other, { 'member:bob': 'read' }] as const),
			await createOrgKey()
		);
		const { wrap } = org.vaults.get(id)!.grants.get('member:bob')!;
		await other.on(async () => {
			const { states } = await readOrgs();
			const state = { ...states.get(org.id)!, former: [wrap] };
			await saveState(other.opened, org.id, state);
		});
		await work(other);
		const [warning] = await warnings(other);
		await other.on(() => acceptOwn(other.opened, warning, warning.key));
		await work(other);
		expect(await shown(other)).toEqual([]);
	});

	it('and its pins outlive a list without the organisation', async () => {
		const { bob, member } = await begin();
		const other = Object.assign(new OrgServer(), { id: 'org-2' });
		other.join('bob');
		const { intercept } = bob.server;
		bob.server.data.org = other as never;
		bob.server.intercept = (call) => other.answer('bob', call);
		await work(bob);
		bob.server.data.org = org as never;
		bob.server.intercept = intercept;
		forget(member);
		const evil = await swapOrg();
		await work(bob);
		expect(await warnings(bob)).toEqual([
			{ org: org.id, reason: 'changed', key: evil },
		]);
		isSafe('bob');
	});

	it('without any pins gives nothing on a new device until a click', async () => {
		const { ann, bob, member } = await begin();
		await addTeam('team', bob, [ann]);
		forget(member);
		await swapOrg();
		const other = bob.otherDevice();
		await work(other);
		const { keyId, publicKey } = member.key!;
		const warning = {
			...{ org: org.id, reason: 'pins' as const },
			key: { keyId, publicKey },
		};
		expect(await warnings(other)).toEqual([warning]);
		expect(org.writes).toEqual([]);
		// Not only once
		await work(other);
		expect(await warnings(other)).toEqual([warning]);
		expect(org.writes).toEqual([]);
		await other.on(() => acceptOwn(other.opened, warning, warning.key));
		await work(other);
		// The key of the org takes a click of its own
		expect(await warnings(other)).toMatchObject([{ reason: 'confirm' }]);
		expect(member.recovery).toBeUndefined();
		expect(envelopes().map(({ path }) => path)).toEqual([
			expect.stringContaining('team_key'),
		]);
	});

	it('made right before the page was closed needs no click', async () => {
		await work(await join('ann', 'owner'));
		const bob = await join('bob');
		await bob.on(async () => {
			await runSync();
			// It is on the server, but the page never hears of it
			let isOpen = true;
			bob.server.after = ({ path }) => {
				if (!path.endsWith('/membership-key')) return;
				isOpen = false;
				throw new Error('closed');
			};
			await syncOrgKeys(bob.opened, () => isOpen);
			bob.server.after = () => {};
		});
		const { key, pins } = org.members.get('bob')!;
		expect(key).not.toBeNull();
		expect(pins).toBeUndefined();
		await work(bob);
		expect(await warnings(bob)).toEqual([]);
		expect(org.members.get('bob')!.pins).toBeDefined();
	});
});

describe('open requests', () => {
	it('behind 50 which cannot be fulfilled are reached', async () => {
		const ann = await join('ann', 'owner');
		const cem = await join('cem');
		await work(ann);
		await work(cem);
		await addTeam('team', ann, [cem]);
		const { publicKey } = org.members.get('cem')!.key!;
		for (let n = 0; n < 50; n++)
			org.more.push({
				...{ id: `a${n}`, kind: 'team_key', teamId: 'other' },
				...{ memberId: org.memberId('cem'), keyId: 1, publicKey },
				teamKeyId: 1,
			});
		// One of a later version
		org.more.unshift({ id: 'a', kind: 'later' } as never);
		await work(ann);
		expect(org.teams.get('team')!.wraps.has('cem')).toBe(true);
	});

	it('go on after a member whose key takes nothing', async () => {
		const ann = await join('ann', 'owner');
		const [bob, cem] = [await join('bob'), await join('cem')];
		for (const person of [ann, bob, cem]) await work(person);
		org.members.get('bob')!.key!.publicKey = 'A'.repeat(43);
		await addTeam('team', ann, [bob, cem]);
		await work(ann);
		expect(org.teams.get('team')!.wraps.has('cem')).toBe(true);
		expect(org.teams.get('team')!.wraps.has('bob')).toBe(false);
	});

	it('of one organisation go on after a wrong answer about another', async () => {
		const ann = await join('ann', 'owner');
		await ann.on(async () => {
			await runSync();
			const { 'srv:orgs': orgs } =
				await browser.storage.local.get('srv:orgs');
			const [first] = orgs as object[];
			await browser.storage.local.set({
				'srv:orgs': [{ ...first, id: 'broken' }, first],
			});
			const { intercept } = ann.server;
			ann.server.intercept = (call) =>
				call.path.includes('/broken/')
					? new Response('[{"id":1}]')
					: intercept(call);
			await syncOrgKeys(ann.opened, () => true);
		});
		expect(org.members.get('ann')!.key).not.toBeNull();
	});

	it('end although the server never shows what it was given', async () => {
		const ann = await join('ann', 'owner');
		const { intercept } = ann.server;
		ann.server.intercept = (call) => {
			const answer = intercept(call);
			if (call.path.endsWith('/membership-key'))
				org.members.get('ann')!.key = null;
			return answer;
		};
		await work(ann);
		expect(org.writes.length).toBeLessThan(12);
	});

	it('go on after one which was refused, and only 50 in one pass', async () => {
		const ann = await join('ann', 'owner');
		await work(ann);
		const id = await share('First', ann, { 'member:ann': 'manage' });
		for (let n = 0; n < 60; n++)
			await share(`V${n}`, ann, { 'member:ann': 'manage' });
		const { publicKey } = org.orgKey!;
		org.more.push({
			...{ id: 'a', kind: 'vault_org', vaultId: id, keyVersion: 1 },
			...{ keyId: 1, publicKey },
		});
		await ann.on(async () => {
			await runSync();
			await syncOrgKeys(ann.opened, () => true);
		});
		expect(envelopes()).toHaveLength(50);
		await work(ann);
		expect([...org.vaults.values()].every((v) => v.grants.has('org'))).toBe(
			true
		);
	});

	it('leave the rest of the own wraps for the next pass', async () => {
		const ann = await join('ann', 'owner');
		const bob = await join('bob');
		await work(ann);
		await work(bob);
		for (let n = 0; n < 55; n++)
			await share(`V${n}`, ann, { 'member:bob': 'read' });
		const mine = () =>
			org.writes.filter(({ path }) => path.endsWith('/grants/mine'));
		await bob.on(async () => {
			await runSync();
			await syncOrgKeys(bob.opened, () => true);
		});
		expect(mine()).toHaveLength(50);
		await work(bob);
		expect(mine()).toHaveLength(55);
	});
});
