// One bad key or one unexpected error, and what goes on beside it
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { ORG, type OrgDto } from '@wirelock/client';
import { closePages } from '../test/pages';
import { OrgServer, Person } from '../test/orgServer';
import {
	addTeam,
	confirm,
	report,
	share,
	shown,
	warnings,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';
import { acceptPin, readKnown, syncOrgKeys } from './orgKeys';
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
const pinsOf = (person: Person) =>
	person.on(async () => {
		const known = await readKnown(person.opened, org.id);
		return typeof known === 'object' ? known.pins : undefined;
	});

// Points of low order: 0, and 1 with the bit which X25519 ignores
const UNUSABLE = [
	['zero', 'A'.repeat(43)],
	['one', `AQ${'A'.repeat(39)}IA`],
] as const;

describe('a member to whose key nothing can be sealed', () => {
	// Bob has it from the beginning, or gets it after the others have pinned his real one
	const begin = async (publicKey: string, isLater: boolean) => {
		const ann = await join('ann', 'owner');
		await work(ann);
		const bob = await join('bob');
		const cem = await join('cem', 'admin');
		for (const person of [bob, cem]) await work(person);
		const spoil = () =>
			void (org.members.get('bob')!.key!.publicKey = publicKey);
		if (!isLater) spoil();
		for (const person of [ann, cem, ann]) {
			await work(person);
			await confirm(person);
		}
		await addTeam('team', ann, []);
		const id = await share('V', ann, {
			'member:ann': 'manage',
			'member:cem': 'read',
		});
		for (const person of [ann, cem]) await work(person);
		if (isLater) spoil();
		return { ann, bob, id };
	};

	for (const [name, publicKey] of UNUSABLE)
		for (const isLater of [false, true])
			it(`is named, and holds up only what needs them: ${name}${isLater ? ', later' : ''}`, async () => {
				const { ann, id } = await begin(publicKey, isLater);
				org.leave('cem');
				const dan = await join('dan');
				await work(dan);
				org.teams.get('team')!.members.add('dan');
				await work(ann);
				const about = {
					...{ org: org.id, member: org.memberId('bob') },
					...{ reason: 'unusable', key: { keyId: 1, publicKey } },
				};
				expect(await warnings(ann)).toEqual([about]);
				const { stale } = (await report(ann))!;
				expect(stale.find(({ kind }) => kind === 'org')).toMatchObject({
					...{ reason: 'unusable', asks: [about] },
				});
				// Dan is seen, although he comes behind Bob
				const pins = (await pinsOf(ann))!;
				expect(Object.keys(pins)).toContain(org.memberId('dan'));
				expect(
					JSON.stringify(pins[org.memberId('bob')] ?? {})
				).not.toContain(publicKey);

				// Nobody can accept it
				await expect(
					ann.on(() => acceptPin(ann.opened, about, about.key))
				).rejects.toMatchObject({ code: 'changed' });

				// The way out which the warning names
				org.leave('bob');
				for (let n = 0; n < 3; n++) await work(ann);
				expect(await warnings(ann)).toEqual([]);
				expect((await report(ann))!.stale).toEqual([]);
				expect(org.orgKey).toMatchObject({ keyId: 2, stale: false });
				expect(org.vaults.get(id)!.version).toBe(2);
				expect(org.teams.get('team')!.wraps.has('dan')).toBe(true);
			});

	it('is one like all others with the next key', async () => {
		const { ann, bob } = await begin(UNUSABLE[1][1], false);
		const { keyId } = org.members.get('bob')!.key!;
		expect(Object.keys((await pinsOf(ann))!)).not.toContain(
			org.memberId('bob')
		);
		const real = await pinsOf(bob);
		Object.assign(org.members.get('bob')!.key!, {
			...{ keyId: keyId + 1, publicKey: real![ORG].publicKey },
		});
		await work(ann);
		expect(Object.keys((await pinsOf(ann))!)).toContain(
			org.memberId('bob')
		);
		expect(await warnings(ann)).toEqual([]);
	});
});

it('an org key to which nothing can be sealed is not pinned, nor asked about', async () => {
	const ann = await join('ann', 'owner');
	await work(ann);
	org.orgKey!.publicKey = UNUSABLE[0][1];
	const bob = await join('bob');
	await work(bob);
	expect(Object.keys((await pinsOf(bob))!)).not.toContain(ORG);
	expect(await warnings(bob)).toEqual([
		{
			...{ org: org.id, reason: 'unusable' },
			key: { keyId: 1, publicKey: UNUSABLE[0][1] },
		},
	]);
});

describe('an unexpected error', () => {
	const alone = (orgs: (first: OrgDto) => object[], person: Person) =>
		person.on(async () => {
			await runSync();
			const { 'srv:orgs': stored } =
				await browser.storage.local.get<Record<string, OrgDto[]>>(
					'srv:orgs'
				);
			await browser.storage.local.set({ 'srv:orgs': orgs(stored[0]) });
			await syncOrgKeys(person.opened, () => true);
		});

	it('ends the pass for its organisation only, and the report tells', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const ann = await join('ann', 'owner');
		await work(ann);
		const bob = await join('bob', 'admin');
		await work(bob);
		// Its first step is a new key of its own
		vi.spyOn(crypto.subtle, 'generateKey').mockRejectedValueOnce(
			new Error('Broken')
		);
		await alone(
			(first) => [{ ...first, id: 'broken', key: null }, first],
			ann
		);
		expect(await warnings(ann)).toContainEqual({
			...{ org: 'broken', reason: 'failed' },
		});
		expect(Object.keys((await pinsOf(ann))!)).toContain(
			org.memberId('bob')
		);
		// Gone with the next pass which goes through
		await work(ann);
		expect((await warnings(ann)).map(({ org }) => org)).not.toContain(
			'broken'
		);
	});

	it('of one renewal leaves the others to go on', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const ann = await join('ann', 'owner');
		await work(ann);
		const ids = [
			await share('A', ann, { 'member:ann': 'manage' }),
			await share('B', ann, { 'member:ann': 'manage' }),
		];
		await work(ann);
		for (const id of ids)
			Object.assign(org.vaults.get(id)!, { stale: true, seq: 9 });
		// The hash for the lineage of the first one
		const digest = crypto.subtle.digest.bind(crypto.subtle);
		const broken = vi.spyOn(crypto.subtle, 'digest');
		let left = 1;
		org.lie = (path, answer) => {
			if (path.endsWith(`${ids[0]}/renew`) && left-- > 0)
				broken.mockRejectedValueOnce(new Error('Broken'));
			return answer;
		};
		broken.mockImplementation(digest);
		await work(ann);
		expect(org.vaults.get(ids[1])!.version).toBe(2);
		expect(org.vaults.get(ids[0])!.version).toBe(1);
		expect((await report(ann))!.stale).toMatchObject([
			{ id: ids[0], reason: 'failed', fails: 1 },
		]);
		expect(await shown(ann)).toHaveLength(2);
	});
});
