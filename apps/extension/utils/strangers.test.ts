// Vaults and team keys from somebody whom this device has never seen: docs/protocol.md,
// "Renewing keys"
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	createOrgKey,
	createSharedVault,
	createTeamKey,
	wrapOrgKey,
	wrapTeamKey,
	wrapVaultKey,
} from '@wirelock/core';
import { closePages } from '../test/pages';
import { OrgServer, Person } from '../test/orgServer';
import {
	addTeam,
	confirm,
	keyOf,
	report,
	share,
	shown,
	warnings,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';
import { acceptStranger, readKnown, type OrgWarning } from './orgKeys';
import { openKeys } from './sharedKeys';

let org: OrgServer;
let ann: Person;
let cem: Person;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	org = new OrgServer();
	ann = await join('ann', 'owner');
	await work(ann);
	cem = await join('cem', 'admin');
	await work(cem);
	await work(ann);
	await confirm(ann);
	await work(cem);
	await confirm(cem);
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
async function rounds(person: Person, n = 4) {
	for (let i = 0; i < n; i++) {
		await work(person);
		await confirm(person);
	}
}
const asked = async (person = ann) =>
	(await warnings(person)).filter(({ reason }) => reason === 'stranger');
const accept = (warning: OrgWarning) =>
	ann.on(() => acceptStranger(ann.opened, warning));
const waits = async (kind: string) =>
	(await report(ann))!.stale.find((one) => one.kind === kind);
const isPinned = async (publicKey: string) => {
	const known = await ann.on(() => readKnown(ann.opened, org.id));
	if (!known || typeof known === 'string') throw new Error();
	return JSON.stringify(known.pins).includes(publicKey);
};

// Eve makes a vault and leaves before anybody has looked at the members. Then an admin
// goes, who may still have the key of the organisation.
async function leftBehind() {
	const eve = await join('eve');
	await work(eve);
	const key = await keyOf(eve);
	const id = await share('Eves', eve, {
		'member:eve': 'manage',
		org: 'manage',
	});
	org.leave('eve');
	await rounds(ann, 2);
	org.leave('cem');
	await rounds(ann);
	return { id, key };
}

describe('a vault from somebody who has left unseen', () => {
	it('is asked about, and all keys are renewed after a yes', async () => {
		const { id, key } = await leftBehind();
		expect(org.orgKey).toMatchObject({ keyId: 1, stale: true });
		expect(await shown(ann)).toEqual([]);
		const [question, ...others] = await asked();
		expect(others).toEqual([]);
		expect(question).toMatchObject({
			vault: { id, version: 1 },
			sent: { from: key.publicKey },
		});
		expect(await waits('org')).toMatchObject({
			...{ reason: 'stranger', ids: [id], asks: [question] },
		});
		// It names the vault, and is not about anything else
		expect((await warnings(ann)).map(({ reason }) => reason)).toEqual([
			'stranger',
		]);

		await accept(question);
		expect(await isPinned(key.publicKey)).toBe(false);
		await rounds(ann);
		expect(org.orgKey).toMatchObject({ keyId: 2, stale: false });
		const vault = org.vaults.get(id)!;
		expect(vault).toMatchObject({ version: 2, stale: false });
		expect([...vault.grants.keys()]).toEqual(['org']);
		expect(vault.grants.get('org')!.from).not.toBe(key.publicKey);
		expect(await shown(ann)).toEqual([['Eves', 'In Eves']]);
		expect(await warnings(ann)).toEqual([]);
		expect(await isPinned(key.publicKey)).toBe(false);
	});

	it('holds up nobody once it is deleted', async () => {
		const { id } = await leftBehind();
		org.vaults.delete(id);
		org.touch();
		await rounds(ann);
		expect(org.orgKey).toMatchObject({ keyId: 2, stale: false });
		expect(await warnings(ann)).toEqual([]);
	});

	it.each(['key', 'sender', 'version'])(
		'is asked about again with another %s',
		async (what) => {
			const { id, key } = await leftBehind();
			const [question] = await asked();
			const vault = org.vaults.get(id)!;
			const grant = vault.grants.get('org')!;
			// By the server, before the click or after it
			const evil = await createTeamKey();
			const by = what === 'sender' ? evil : key;
			const { raw } = await createSharedVault('Eves', id);
			if (what === 'version') vault.version = 2;
			vault.grants.set('org', {
				...{ ...grant, from: by.publicKey },
				wrap: await wrapVaultKey(
					...([id, vault.version, raw, by] as const),
					org.orgKey!.publicKey
				),
			});
			await accept(question);
			org.touch();
			await rounds(ann);
			expect(org.orgKey).toMatchObject({ keyId: 1, stale: true });
			expect(await shown(ann)).toEqual([]);
			const [again] = await asked();
			expect(again.sent).not.toEqual(question.sent);
			await expect(accept(question)).rejects.toMatchObject({
				code: 'changed',
			});
		}
	);

	it('is no question while the sender only has another key than before', async () => {
		const bob = await join('bob');
		await work(bob);
		// Ann has to look at the members for that, and so knows Bob
		await share('First', bob, { org: 'manage' });
		await rounds(ann, 2);
		expect(await shown(ann)).toEqual([['First', 'In First']]);
		const evil = await createTeamKey();
		await share('Bobs', bob, { org: 'manage' }, evil);
		org.members.get('bob')!.key!.publicKey = evil.publicKey;
		await rounds(ann);
		expect(await asked()).toEqual([]);
		expect((await warnings(ann)).map((w) => w.reason)).toContain('changed');
	});
});

describe('the key of a team from somebody who has left unseen', () => {
	it('is asked about, as nobody can replace it, and is renewed after a yes', async () => {
		const eve = await join('eve');
		await work(eve);
		const by = await keyOf(eve);
		// Eve was the only one in the team, and has given it to the organisation
		const pair = await addTeam('team', eve, []);
		const { wraps } = org.teams.get('team')!;
		wraps.set('org', {
			from: by.publicKey,
			wrap: await wrapTeamKey(
				...([
					'team',
					1,
					{ type: 'org', id: org.id },
					pair,
					by,
				] as const),
				org.orgKey!.publicKey
			),
		});
		org.touch();
		org.leave('eve');
		await rounds(ann, 2);
		org.leave('cem');
		await rounds(ann);
		expect(org.orgKey).toMatchObject({ keyId: 1, stale: true });
		const [question] = await asked();
		expect(question).toMatchObject({
			team: { id: 'team', keyId: 1, publicKey: pair.publicKey },
			sent: { from: by.publicKey },
		});
		expect(await waits('org')).toMatchObject({ reason: 'stranger' });
		expect(await waits('team')).toBeDefined();

		await accept(question);
		await rounds(ann);
		expect(org.orgKey).toMatchObject({ keyId: 2, stale: false });
		expect(org.teams.get('team')!.key).toMatchObject({
			...{ keyId: 2, stale: false },
		});
		expect(await warnings(ann)).toEqual([]);
		expect(await isPinned(by.publicKey)).toBe(false);
	});
});

describe('the key of the organisation from somebody who has left unseen', () => {
	it('opens if it is the one which the user has compared', async () => {
		const eve = await join('eve', 'admin');
		await work(eve);
		await rounds(cem, 2);
		await rounds(eve, 2);
		await rounds(cem, 1);
		org.leave('cem');
		await rounds(eve, 3);
		expect(org.orgKey).toMatchObject({ keyId: 2, stale: false });
		const { publicKey } = await keyOf(eve);
		expect(org.orgKey!.wraps.get('ann')!.from).toBe(publicKey);
		await share('Honest', eve, { org: 'manage' });
		org.leave('eve');
		await rounds(ann);
		// That does not make the sender known: the vault of the same person is asked about
		expect(await isPinned(publicKey)).toBe(false);
		const [question] = await asked();
		await accept(question);
		await rounds(ann);
		expect(org.orgKey).toMatchObject({ keyId: 3, stale: false });
		expect(await shown(ann)).toEqual([['Honest', 'In Honest']]);
		expect(await warnings(ann)).toEqual([]);
		expect(await isPinned(publicKey)).toBe(false);
	});

	it('waits for the comparison if it was only seen', async () => {
		const bob = await join('bob');
		await work(bob);
		const eve = await join('eve', 'owner');
		await work(eve);
		await rounds(cem, 2);
		await rounds(eve, 2);
		org.members.get('bob')!.role = 'owner';
		org.touch();
		await rounds(eve, 2);
		const { publicKey } = await keyOf(eve);
		expect(org.orgKey!.wraps.get('bob')!.from).toBe(publicKey);
		for (const name of ['eve', 'cem', 'ann']) org.leave(name);
		for (let n = 0; n < 3; n++) await work(bob);
		expect(org.orgKey).toMatchObject({ keyId: 1, stale: true });
		const { keyId, publicKey: orgKey } = org.orgKey!;
		expect(await warnings(bob)).toContainEqual({
			...{ org: org.id, reason: 'confirm' },
			key: { keyId, publicKey: orgKey },
		});
		await rounds(bob);
		expect(org.orgKey).toMatchObject({ keyId: 2, stale: false });
		expect(await warnings(bob)).toEqual([]);
	});

	it.each([
		{ what: 'the pinned key', isReal: true, isCompared: true },
		{ what: 'another key', isReal: false, isCompared: true },
		{ what: 'a key only seen', isReal: true, isCompared: false },
	])(
		'opens only as the compared one: $what',
		async ({ isReal, isCompared }) => {
			const known = await ann.on(() => readKnown(ann.opened, org.id));
			if (!known || typeof known === 'string') throw new Error();
			const dto = org.orgFor('ann')!;
			const pair = (await openKeys(dto, known)).org!;
			const by = await createTeamKey();
			const { keyId, publicKey } = dto.orgKey!;
			// The server still names the real public key
			const wrap = await wrapOrgKey(
				...([org.id, keyId, dto.memberId] as const),
				...([isReal ? pair : await createOrgKey(), by] as const),
				known.key.publicKey
			);
			dto.orgKey!.own = { from: by.publicKey, wrap };
			if (!isCompared) delete known.pins.org.confirmed;
			const pins = JSON.stringify(known.pins);
			const keys = await openKeys(dto, known);
			const isOpen = isReal && isCompared;
			expect(keys.org?.publicKey).toBe(isOpen ? publicKey : undefined);
			expect(keys.isRefused).toBe(!isOpen);
			expect(JSON.stringify(known.pins)).toBe(pins);
		}
	);
});
