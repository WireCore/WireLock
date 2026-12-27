// What the views of an organisation show and do
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { createMembershipKey, fingerprint } from '@wirelock/core';
import { bookmark, closePages } from '../test/pages';
import { idOf, Person, type OrgServer } from '../test/orgServer';
import {
	addTeam,
	confirm,
	onPage,
	pass,
	setRight,
	share,
	team,
	warnings,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';
import type { OrgWarning } from '../utils/orgKeys';
import { readPending } from '../utils/serverArea';
import { runSync } from '../utils/syncRunner';

let org: OrgServer;
let ann: Person;
let ben: Person;
let id: string;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	({ org, ann, ben, id } = await team());
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const A = idOf('a');
const view = async () => {
	const { useSync } = await import('./useSync');
	const { useOrg } = await import('./useOrg');
	await useSync().start();
	const own = useOrg();
	await own.start();
	return own;
};
// Another key than the one which the others know
async function swap(who: string, keyId = 1) {
	const { opened } = who === 'ann' ? ann : ben;
	const { record } = await createMembershipKey(
		...([`user-${who}`, org.id, opened.userKey, keyId] as const)
	);
	const { key } = org.members.get(who)!;
	const before = key!.publicKey;
	Object.assign(key!, { publicKey: record.publicKey });
	return { before, now: record.publicKey };
}
// Of Ben, whose key the server has swapped, for Ann
const swapped = async () => {
	const keys = await swap('ben');
	// Whoever joins makes the device read the members
	const cem = await Person.create('cem', org);
	org.join('cem');
	await work(cem);
	return keys;
};

describe('a warning', () => {
	it('shows the known key and the new one, and lets pass what was shown', async () => {
		const { before, now } = await swapped();
		await onPage(ann, async () => {
			const own = await view();
			await own.members(org.id);
			await vi.waitFor(() => expect(own.warnings.value).toHaveLength(1));
			const [warning] = own.warnings.value;
			expect(warning).toMatchObject({
				member: org.memberId('ben'),
				reason: 'changed',
			});
			expect(await own.keysOf(warning)).toEqual({
				shown: await fingerprint(now),
				known: await fingerprint(before),
				others: [],
			});
			await own.accept(warning);
			await vi.waitFor(() => expect(own.warnings.value).toEqual([]));
			const known = await own.look(org.id);
			expect(
				known?.stateOf(org.memberId('ben'), {
					keyId: 1,
					publicKey: now,
				})
			).toBe('compared');
		});
	});

	it('takes nothing if the key has changed since it was shown', async () => {
		await swapped();
		await onPage(ann, async () => {
			const own = await view();
			await own.members(org.id);
			await vi.waitFor(() => expect(own.warnings.value).toHaveLength(1));
			const [shown] = own.warnings.value;
			const { now } = await swap('ben');
			await runSync();
			await own.members(org.id);
			await vi.waitFor(() =>
				expect(own.warnings.value[0].key?.publicKey).toBe(now)
			);
			await expect(own.accept(shown)).rejects.toMatchObject({
				code: 'changed',
			});
			expect(own.warnings.value).toHaveLength(1);
			const known = await own.look(org.id);
			expect(
				known?.stateOf(org.memberId('ben'), {
					keyId: 1,
					publicKey: now,
				})
			).toBe('changed');
		});
	});

	it('has no button without a key, but one for an own key which is gone', async () => {
		const { canAccept } = await import('./useOrg');
		const key = { keyId: 1, publicKey: 'k' };
		const vault = { id: 'v', version: 1, hash: 'h' };
		const may = (one: Partial<OrgWarning>) =>
			canAccept({ org: 'o', reason: 'changed', ...one });
		for (const reason of ['changed', 'confirm', 'own', 'pins'] as const)
			expect(may({ reason, key }), reason).toBe(true);
		for (const reason of ['vaultKey', 'vaultOlder'] as const)
			expect(may({ reason, vault }), reason).toBe(true);
		expect(may({ reason: 'own' })).toBe(true);
		for (const reason of [
			...(['changed', 'confirm', 'pins', 'sender', 'closed'] as const),
			...(['vaultKey', 'vaultOlder'] as const),
		])
			expect(may({ reason }), reason).toBe(false);
	});

	it('comes for a key which only the list of the members shows', async () => {
		const { now } = await swap('ben');
		// Nothing makes a pass read them
		await work(ann);
		expect(await warnings(ann)).toEqual([]);
		await onPage(ann, async () => {
			const own = await view();
			await own.members(org.id);
			expect(own.warnings.value).toMatchObject([
				{ reason: 'changed', key: { keyId: 1, publicKey: now } },
			]);
		});
		// And stays with the next passes
		await work(ann);
		expect(await warnings(ann)).toHaveLength(1);
	});

	it('comes for whoever a view has shown before, although no pass has', async () => {
		org.join('cem');
		await work(await Person.create('cem', org));
		const cem = org.memberId('cem');
		const key = () => org.members.get('cem')!.key!;
		await onPage(ann, async () => {
			const own = await view();
			await own.members(org.id);
			expect((await own.look(org.id))?.stateOf(cem, key())).toBe('seen');
			key().publicKey = (await swap('ben')).now;
			await own.members(org.id);
			expect(own.warnings.value.map(({ member }) => member)).toContain(
				cem
			);
		});
	});

	it('is none for a member with a new id, whatever the name says', async () => {
		org.join('Ben');
		const fake = await Person.create('Ben', org);
		await work(fake);
		await onPage(ann, async () => {
			const own = await view();
			const list = await own.members(org.id);
			const other = list.find((m) => m.name === 'Ben')!;
			const known = await own.look(org.id);
			expect(known?.stateOf(other.id, other.key!)).not.toBe('compared');
		});
	});

	it('never asks who only reads or writes about others', async () => {
		const cem = await Person.create('cem', org);
		org.join('cem');
		await work(cem);
		org.vaults.get(id)!.stale = true;
		org.touch();
		await pass(ben);
		expect(await warnings(ben)).toEqual([]);
		setRight(org, id, 'ben', 'read');
		await pass(ben);
		expect(await warnings(ben)).toEqual([]);
	});
});

describe('the members', () => {
	it('are read once, however many there are', async () => {
		for (let n = 0; n < 500; n++) org.join(`p${n}`);
		await onPage(ann, async () => {
			const own = await view();
			const before = ann.server.calls.length;
			expect(await own.members(org.id)).toHaveLength(502);
			expect(ann.server.calls.length - before).toBeLessThan(5);
		});
	});

	it('get the org key as admin only after the comparison', async () => {
		await onPage(ann, async () => {
			const own = await view();
			await own.changeRole(org.id, org.memberId('ben'), 'admin');
			await vi.waitFor(() =>
				expect(own.warnings.value).toMatchObject([
					{ reason: 'confirm', member: org.memberId('ben') },
				])
			);
			expect(org.orgKey!.wraps.has('ben')).toBe(false);
			await own.accept(own.warnings.value[0]);
			await vi.waitFor(() =>
				expect(org.orgKey!.wraps.has('ben')).toBe(true)
			);
		});
	});

	it('are removed with the names of the vaults which they reached', async () => {
		await addTeam('T', ann, [ben]);
		await work(ann);
		await work(ben);
		const other = await share('Alone', ann, { 'member:ann': 'manage' });
		const forTeam = await share('Of T', ann, {
			'member:ann': 'manage',
			'team:T': 'read',
		});
		await work(ann);
		await confirm(ann);
		await onPage(ann, async () => {
			const own = await view();
			const [member] = (await own.members(org.id)).filter(
				(m) => m.name === 'ben'
			);
			const found = await own.vaultsOf(org.id, member);
			expect(found.ids.sort()).toEqual([id, forTeam].sort());
			expect(found.ids).not.toContain(other);
			expect(found.isAll).toBe(true);
			// An admin reaches what the org has a grant for
			const asAdmin = { ...member, role: 'admin' as const };
			const more = await own.vaultsOf(org.id, asAdmin);
			expect(more.ids).toContain(other);
			await own.remove(org.id, member.id);
			expect(org.members.has('ben')).toBe(false);
		});
	});
});

describe('leaving', () => {
	it('asks first about changes which were never sent, and then drops them', async () => {
		await onPage(ben, async ({ store }) => {
			const own = await view();
			await store.save({ ...bookmark(A), vaultId: id });
			// It stays here
			setRight(org, id, 'ben', 'read');
			await expect(own.leave(org.id)).rejects.toMatchObject({
				losses: new Map([['unsent', [`wl1:item:${A}`]]]),
			});
			expect(org.members.has('ben')).toBe(true);
			await own.leave(org.id, [`wl1:item:${A}`]);
			expect(org.members.has('ben')).toBe(false);
			expect(await readPending()).toEqual({});
			await vi.waitFor(() => expect(own.orgs.value).toEqual([]));
		});
	});
});

describe('the only holder of the org key', () => {
	const ask = (person: Person) =>
		onPage(person, async () => {
			const own = await view();
			return own.lonely();
		});
	it('is told so, unless another manager has it too', async () => {
		expect(await ask(ann)).toEqual([{ name: 'Org', isSure: true }]);
		expect(await ask(ben)).toEqual([]);
		org.members.get('ben')!.role = 'admin';
		await work(ann);
		expect(await ask(ann)).toEqual([{ name: 'Org', isSure: true }]);
		await confirm(ann);
		expect(org.orgKey!.wraps.has('ben')).toBe(true);
		expect(await ask(ann)).toEqual([]);
	});

	it('is told that it may be so if the server does not answer', async () => {
		await onPage(ann, async () => {
			const own = await view();
			ann.server.intercept = () => new Response(null, { status: 503 });
			expect(await own.lonely()).toEqual([
				{ name: 'Org', isSure: false },
			]);
		});
	});

	it('is nobody who is alone in it', async () => {
		org.leave('ben');
		org.orgKey!.stale = false;
		expect(await ask(ann)).toEqual([]);
	});
});
