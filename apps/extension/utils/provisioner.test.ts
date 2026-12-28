// How the device which makes the access of a provisioner recognises it afterwards
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	createOrgKey,
	hashOrgKey,
	openOrgKey,
	readAccess,
	type KeyPair,
} from '@wirelock/core';
import { OrgServer, Person, ROBOT, idOf } from '../test/orgServer';
import { addTeam, confirm, share, warnings, work } from '../test/orgSteps';
import { closePages } from '../test/pages';
import { keepNull } from '../test/storage';
import {
	acceptPin,
	asking,
	noteMembers,
	orgReportItem,
	retryRenewal,
} from './orgKeys';
import { listMembers } from './orgs';
import {
	checkProvisioner,
	noteProven,
	removeProvisioner,
	startProvisioner,
} from './provisioner';
import { ownerOf, currentLogin } from './server';

const DAY = 24 * 60 * 60_000;

let org: OrgServer;
let ann: Person;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	org = new OrgServer();
	ann = await join('ann', 'owner');
	await work(ann);
});
afterEach(() => {
	closePages();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function join(name: string, role?: 'owner' | 'admin' | 'member') {
	const person = await Person.create(name, org);
	org.join(name, role);
	return person;
}
const askOf = async ({ opened }: Person) =>
	asking(opened, ownerOf(await currentLogin()), () => true);
const start = (person = ann) =>
	person.on(async () =>
		startProvisioner(person.opened, await askOf(person), org.id)
	);
const stored = (person = ann) =>
	person.on(async () =>
		JSON.stringify(await browser.storage.local.get(null))
	);
const noted = () =>
	ann.on(async () => {
		const all = await browser.storage.local.get(null);
		return Reflect.get(all, `srv:access:${org.id}`) as object;
	});
const isGiven = () => org.orgKey!.wraps.has(ROBOT);
const robot = () => org.members.get(ROBOT)!;
const about = (reason: string, key = robot().key!, member = robot().id) => ({
	...{ org: org.id, member, reason },
	key: { keyId: key.keyId, publicKey: key.publicKey },
});
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

const opens = (pair: KeyPair) => {
	const { keyId, publicKey, wraps } = org.orgKey!;
	const { wrap, from } = wraps.get(ROBOT)!;
	return openOrgKey(
		...([org.id, keyId, robot().id, wrap, pair, from] as const),
		publicKey
	);
};

describe('the access', () => {
	it('names this organisation and its key, and its secret stays here', async () => {
		const text = await start();
		const { orgId, secret, memberId, orgKeyHash } = await readAccess(text);
		expect(orgId).toBe(org.id);
		expect(orgKeyHash).toBe(
			await hashOrgKey(org.id, org.orgKey!.publicKey)
		);
		expect(org.provisioner).toMatchObject({ memberId, tag: null });
		const sent = JSON.stringify([ann.server.calls, org.writes]);
		for (const hidden of [secret, orgKeyHash])
			expect(sent).not.toContain(hidden);
		expect(await stored()).not.toContain(secret);
	});

	it('is made only by who has compared the key of the organisation', async () => {
		const bob = await join('bob', 'admin');
		await work(bob);
		await expect(start(bob)).rejects.toMatchObject({ code: 'notCompared' });
		expect(org.provisioner).toBeNull();
	});

	it('is not made for a key which is stale, nor without the rule', async () => {
		org.orgKey!.stale = true;
		await ann.on(async () => (await import('./syncRunner')).runSync());
		await expect(start()).rejects.toMatchObject({ code: 'R-ORD' });
		org.orgKey!.stale = false;
		org.adminsSeeAll = false;
		await work(ann);
		await expect(start()).rejects.toMatchObject({ code: 'PV-D36' });
	});
});

describe('the device which has made the access', () => {
	it('hands over the key by itself once the provisioner has used it', async () => {
		const pair = await org.setUp(await start());
		await work(ann);
		expect(await warnings(ann)).toEqual([]);
		expect((await opens(pair)).publicKey).toBe(org.orgKey!.publicKey);
		// The secret has done its work
		expect(Object.keys(await noted())).toEqual(['memberId', 'key']);
	});

	it.each(['another key', 'no tag'])(
		'gives nothing if the server names %s, however long it does',
		async (what) => {
			vi.useFakeTimers({ toFake: ['Date'] });
			const { publicKey } = await createOrgKey();
			const isKey = what === 'another key';
			await org.setUp(await start(), isKey ? publicKey : undefined);
			if (what === 'no tag') org.provisioner!.tag = null;
			for (const wait of [0, 2 * DAY]) {
				later(wait);
				await work(ann);
				expect(await warnings(ann)).toEqual([about('forged')]);
				expect(isGiven()).toBe(false);
			}
			const [shown] = await warnings(ann);
			await expect(
				ann.on(() => acceptPin(ann.opened, shown, shown.key!))
			).rejects.toMatchObject({ code: 'changed' });
		}
	);

	it('goes on when the server names the right key after all', async () => {
		const { publicKey } = await createOrgKey();
		const pair = await org.setUp(await start(), publicKey);
		await work(ann);
		expect(await warnings(ann)).toEqual([about('forged')]);
		robot().key!.publicKey = pair.publicKey;
		await work(ann);
		expect(await warnings(ann)).toEqual([]);
		expect(isGiven()).toBe(true);
	});

	it.each(['before', 'after'])(
		'offers no click on another key, seen %s the right one',
		async (when) => {
			const { publicKey } = await createOrgKey();
			const pair = await org.setUp(await start());
			const show = async (key: string) => {
				robot().key!.publicKey = key;
				// As the list of members does it
				await ann.on(async () => {
					const list = await listMembers(await askOf(ann), org.id);
					const read = async () => list;
					await noteMembers(ann.opened, org.id, list, read);
				});
			};
			await show(when === 'before' ? publicKey : pair.publicKey);
			robot().key!.publicKey = publicKey;
			await work(ann);
			expect(await warnings(ann)).toEqual([about('forged')]);
			expect(isGiven()).toBe(false);
		}
	);

	it('waits, however long the server does not say what the tag is, and says so', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		await org.setUp(await start());
		org.lie = (path, answer) =>
			path.endsWith('/provisioner') ? 'nothing' : answer;
		for (const wait of [0, 2 * DAY]) {
			later(wait);
			await work(ann);
			expect(await warnings(ann)).toEqual([]);
			expect(isGiven()).toBe(false);
			const report = await ann.on(() => orgReportItem.getValue());
			expect(report?.unproven).toEqual([org.id]);
		}
		// Nor does a click on something else hide it
		await ann.on(async () => {
			const { keyId, publicKey } = org.orgKey!;
			const about = {
				...{ org: org.id, reason: 'confirm' as const },
				key: { keyId, publicKey },
			};
			const last = (await orgReportItem.getValue())!;
			await orgReportItem.setValue({ ...last, warnings: [about] });
			await acceptPin(ann.opened, about, about.key);
			const left = await orgReportItem.getValue();
			expect(left).toMatchObject({ warnings: [], unproven: [org.id] });
			await retryRenewal(ann.opened, org.id);
			expect(await orgReportItem.getValue()).toEqual(left);
		});
		org.lie = (_, answer) => answer;
		later(1000);
		await work(ann);
		expect(isGiven()).toBe(true);
		const report = await ann.on(() => orgReportItem.getValue());
		expect(report?.unproven).toEqual([]);
	});

	it('asks nothing for a renewal while it still waits', async () => {
		await org.setUp(await start());
		org.lie = (path, answer) =>
			path.endsWith('/provisioner') ? 'nothing' : answer;
		org.orgKey!.stale = true;
		org.orgKey!.wraps.set(ROBOT, { from: 'x', wrap: 'x' });
		await work(ann);
		expect(await warnings(ann)).toEqual([]);
	});

	it('recognises it also after somebody else has given it the key', async () => {
		await start().then((access) => org.setUp(access));
		org.orgKey!.wraps.set(ROBOT, { from: 'x', wrap: 'x' });
		await work(ann);
		expect(Object.keys(await noted())).toEqual(['memberId', 'key']);
	});

	it('does not take the right key for a wrong one after another one', async () => {
		const pair = await org.setUp(await start());
		const { publicKey } = await createOrgKey();
		for (const key of [publicKey, pair.publicKey]) {
			robot().key!.publicKey = key;
			await ann.on(async () => {
				const list = await listMembers(await askOf(ann), org.id);
				const read = async () => list;
				await noteMembers(ann.opened, org.id, list, read);
			});
		}
		expect(await warnings(ann)).toEqual([]);
	});

	it('recognises it also days later', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		await org.setUp(await start());
		later(5 * DAY);
		await work(ann);
		expect(await warnings(ann)).toEqual([]);
		expect(isGiven()).toBe(true);
	});

	it.each(['another one', 'none'])(
		'asks like the others once the server names %s as the provisioner',
		async (what) => {
			await org.setUp(await start());
			if (what === 'none') org.provisioner = null;
			else org.provisioner!.memberId = idOf('other');
			await work(ann);
			expect(await warnings(ann)).toEqual([about('confirm')]);
			expect(isGiven()).toBe(false);
			expect(await noted()).toBeUndefined();
		}
	);

	it('forgets an access which the server has not any more', async () => {
		await start();
		org.provisioner = null;
		await work(ann);
		expect(await noted()).toBeUndefined();
	});

	describe.each(['with its mark', 'without its mark', 'as an admin'])(
		'after it was proven, %s',
		(what) => {
			it('offers no click on another key', async () => {
				await org.setUp(await start());
				await work(ann);
				expect(isGiven()).toBe(true);
				const { publicKey } = await createOrgKey();
				robot().key!.publicKey = publicKey;
				org.orgKey!.wraps.delete(ROBOT);
				if (what !== 'with its mark') delete robot().service;
				if (what === 'as an admin') robot().role = 'admin';
				// Named by the list of members first, then by a pass
				await ann.on(async () => {
					const list = await listMembers(await askOf(ann), org.id);
					const read = async () => list;
					await noteMembers(ann.opened, org.id, list, read);
				});
				expect(await warnings(ann)).toEqual([about('forged')]);
				await work(ann);
				expect(await warnings(ann)).toEqual([about('forged')]);
				expect(isGiven()).toBe(false);
				// Nor by what a renewal names
				org.orgKey!.stale = true;
				org.orgKey!.wraps.set(ROBOT, { from: 'x', wrap: 'x' });
				await work(ann);
				const all = await warnings(ann);
				expect(all.map(({ reason }) => reason)).toEqual(['forged']);
			});
		}
	);

	it('keeps a newer access than the one a pass has looked at', async () => {
		await start();
		const old = (await noted()) as { memberId: string; sealed: string };
		await start();
		const now = await noted();
		await ann.on(async () => {
			await checkProvisioner(
				ann.opened,
				org.id,
				old,
				[],
				async () => null
			);
			await noteProven(ann.opened, org.id, {
				...{ id: old.memberId, key: { keyId: 1, publicKey: 'x' } },
			});
		});
		expect(await noted()).toEqual(now);
		expect(now).toHaveProperty('sealed');
	});

	it('knows only the newest access', async () => {
		const first = await start();
		const second = await start();
		await expect(org.setUp(first)).rejects.toThrow('PV-IV');
		await org.setUp(second);
		await work(ann);
		expect(isGiven()).toBe(true);
	});

	it('still asks about an admin whom the server has invented', async () => {
		await start();
		org.join('eve', 'admin');
		const { publicKey } = await createOrgKey();
		const eve = org.members.get('eve')!;
		eve.key = { ...{ keyId: 1, publicKey }, wrap: 'x', stale: false };
		await work(ann);
		expect(await warnings(ann)).toEqual([
			about('confirm', eve.key, eve.id),
		]);
		expect(org.orgKey!.wraps.has('eve')).toBe(false);
	});
});

it('is confirmed by its fingerprint on every other device', async () => {
	const other = ann.otherDevice();
	await work(other);
	const pair = await org.setUp(await start());
	await work(other);
	expect(await warnings(other)).toEqual([about('confirm')]);
	expect(isGiven()).toBe(false);
	await confirm(other);
	expect((await opens(pair)).publicKey).toBe(org.orgKey!.publicKey);
});

it('gets nothing without a click if nobody has set one up', async () => {
	org.join(ROBOT);
	const { publicKey } = await createOrgKey();
	Object.assign(robot(), {
		service: true,
		key: { ...{ keyId: 1, publicKey, wrap: '' }, stale: false },
	});
	await work(ann);
	expect(await warnings(ann)).toEqual([about('confirm')]);
	expect(isGiven()).toBe(false);
});

it('gets a renewed key of the organisation too', async () => {
	const pair = await org.setUp(await start());
	await work(ann);
	const before = org.orgKey!.publicKey;
	org.orgKey!.stale = true;
	await work(ann);
	expect(org.orgKey!.publicKey).not.toBe(before);
	expect((await opens(pair)).publicKey).toBe(org.orgKey!.publicKey);
});

it('ends with its access, also if an answer was lost', async () => {
	await org.setUp(await start());
	const remove = () =>
		ann.on(async () => removeProvisioner(await askOf(ann), org.id));
	await remove();
	expect(org.provisioner).toBeNull();
	expect(org.members.has(ROBOT)).toBe(false);
	expect(await stored()).not.toContain('srv:access:');
	await remove();
});

describe('somebody whom the server marks as a service', () => {
	const invent = async () => {
		const eve = await join('eve');
		await work(eve);
		org.members.get('eve')!.service = true;
		return eve;
	};
	const given = () =>
		org.writes.filter(({ path }) => path.includes('team_key-'));

	it('gets no key of a team, nor a renewed one', async () => {
		await addTeam('team', ann, []);
		await invent();
		org.teams.get('team')!.members.add('eve');
		await work(ann);
		expect(given()).toEqual([]);
		// Nor is anybody asked to give them that of the organisation
		expect(await warnings(ann)).toEqual([]);
		// The server names them among those who have the key
		const { teams } = org;
		const team = teams.get('team')!;
		const { publicKey } = team.key!;
		team.wraps.set('eve', { from: 'x', wrap: 'x' });
		team.key!.stale = true;
		await work(ann);
		expect(team.key!.publicKey).toBe(publicKey);
	});

	it('gets no vault, nor its next key', async () => {
		await invent();
		const id = await share('Vault', ann, { 'member:ann': 'manage' });
		await work(ann);
		const { key } = org.members.get('eve')!;
		const to = { type: 'member' as const, id: org.memberId('eve') };
		await expect(
			ann.on(async () => {
				const { share } = await import('./orgVaults');
				await share(
					...([ann.opened, await askOf(ann), id, to] as const),
					...(['read', key!] as const)
				);
			})
		).rejects.toMatchObject({ code: 'NF' });
		const vault = org.vaults.get(id)!;
		const { from, wrap } = vault.grants.get('member:ann')!;
		vault.grants.set('member:eve', { from, wrap, right: 'read' });
		vault.stale = true;
		await work(ann);
		await confirm(ann);
		expect(vault.version).toBe(1);
	});
});
