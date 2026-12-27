// Teams of an organisation: who makes, changes and leaves them, and what that gives
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { createMembershipKey, createTeamKey } from '@wirelock/core';
import { PASSWORD, closePages } from '../test/pages';
import { Person, type OrgServer } from '../test/orgServer';
import {
	addTeam,
	confirm,
	onPage,
	share as plantVault,
	shown,
	team,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';

let org: OrgServer;
let ann: Person;
let ben: Person;
let cem: Person;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	({ org, ann, ben } = await team());
	cem = await Person.create('cem', org, PASSWORD);
	org.join('cem');
	await work(cem);
	await work(ann);
	org.writes.length = 0;
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const view = async () => {
	const { useSync } = await import('./useSync');
	const { useOrg } = await import('./useOrg');
	await useSync().start();
	const own = useOrg();
	await own.start();
	return own;
};
const NONE = { isIn: true, added: [], removed: [] };
const keyOf = (name: string) => {
	const { keyId, publicKey } = org.members.get(name)!.key!;
	return { keyId, publicKey };
};
const person = (name: string) => ({
	...{ id: org.memberId(name), key: keyOf(name) },
});
const teamOf = (id = '') => org.teams.get(id)!;
const isOf = (name: string, method: string) => (call: object) => {
	const { path, method: by } = call as { path: string; method: string };
	return by === method && path.endsWith(name);
};
// The server does it, but its answer does not arrive
const loseAnswer = (who: Person, path: string) => {
	const { intercept } = who.server;
	who.server.intercept = (call) => {
		const answer = intercept(call);
		return isOf(path, 'POST')(call)
			? new Response(null, { status: 503 })
			: answer;
	};
	return () => (who.server.intercept = intercept);
};
async function swap(name: string) {
	const { record } = await createMembershipKey(
		...([`user-${name}`, org.id, ben.opened.userKey, 1] as const)
	);
	org.members.get(name)!.key!.publicKey = record.publicKey;
}

describe('a new team', () => {
	it('has its maker and the organisation as holders, and takes a vault at once', async () => {
		await onPage(ann, async () => {
			const own = await view();
			const { id, error } = await own.saveTeam(org.id)({
				...{ ...NONE, name: 'Tech', added: [person('ben')] },
			});
			expect(error).toBeUndefined();
			expect(teamOf(id)).toMatchObject({ name: 'Tech' });
			expect([...teamOf(id).members]).toEqual(['ann', 'ben']);
			expect([...teamOf(id).wraps.keys()].slice(0, 2)).toEqual([
				...['ann', 'org'],
			]);
			// Without loading the page again
			expect(own.org.value?.teams?.map((one) => one.id)).toContain(id);
			expect(await own.openTeams(org.id)).toContain(id);
			const { id: vault } = await own.startVault(org.id)('Of Tech');
			const { publicKey } = teamOf(id).key!;
			await own.share(vault, { type: 'team', id: id! }, 'read', {
				...{ keyId: 1, publicKey },
			});
			await vi.waitFor(() =>
				expect(teamOf(id).wraps.has('ben')).toBe(true)
			);
		});
		await work(ben);
		expect((await shown(ben)).map(([name]) => name)).toContain('Of Tech');
	});

	it('goes without its maker, but not without anybody', async () => {
		await onPage(ann, async () => {
			const own = await view();
			const made = await own.saveTeam(org.id)({
				...{ ...NONE, name: 'Tech', isIn: false },
			});
			expect(teamOf(made.id).members.size).toBe(0);
			expect([...teamOf(made.id).wraps.keys()]).toEqual(['org']);
			expect(await own.openTeams(org.id)).toContain(made.id);
			org.adminsSeeAll = false;
			org.touch();
			const { useSync } = await import('./useSync');
			await useSync().refresh();
			const { id, error } = await own.saveTeam(org.id)({
				...{ ...NONE, name: 'Nobody', isIn: false },
			});
			expect(id).toBeUndefined();
			expect(error).toMatchObject({ code: 'T-LK' });
			expect(org.teams.size).toBe(1);
		});
	});

	it('gets no wrap for the organisation before its key was compared', async () => {
		org.members.get('cem')!.role = 'admin';
		await work(cem);
		await onPage(cem, async () => {
			const own = await view();
			await own.saveTeam(org.id)({ ...NONE, name: 'Tech' });
		});
		const [{ body }] = org.writes.filter(({ path }) =>
			path.endsWith('/teams')
		);
		const { key } = body as unknown as {
			key: { grants: { granteeType: string }[] };
		};
		expect(key.grants.map((one) => one.granteeType)).toEqual(['member']);
	});

	it('is one after a lost answer, with what the last try has asked for', async () => {
		await onPage(ann, async () => {
			const own = await view();
			const save = own.saveTeam(org.id);
			const mend = loseAnswer(ann, '/teams');
			const first = await save({ ...NONE, name: 'Old' });
			expect(first).toMatchObject({ id: undefined });
			expect(first.error).toBeDefined();
			mend();
			const { id, error } = await save({
				...{ ...NONE, name: 'New', isIn: false },
			});
			expect(error).toBeUndefined();
			expect(org.teams.size).toBe(1);
			expect(teamOf(id).name).toBe('New');
			expect(teamOf(id).members.size).toBe(0);
		});
	});
});

describe('several changes of a team', () => {
	beforeEach(async () => {
		await addTeam('T', ann, [ben]);
		await work(ann);
		await work(ben);
	});

	it('end with the first which fails, and say what was done', async () => {
		await onPage(ann, async () => {
			const own = await view();
			const { intercept } = ann.server;
			const last = `/members/${org.memberId('cem')}`;
			ann.server.intercept = (call) =>
				isOf(last, 'POST')(call)
					? Response.json({ code: 'NF' }, { status: 404 })
					: intercept(call);
			const save = own.saveTeam(org.id, 'T');
			const change = {
				...{ isIn: true, name: 'Tech', added: [person('cem')] },
				removed: [org.memberId('ben')],
			};
			const { done, error } = await save(change);
			expect(error).toMatchObject({ code: 'NF' });
			expect(done).toEqual({
				...{ isRenamed: true, added: [], removed: change.removed },
			});
			// The real state is here already
			expect(own.org.value?.teams?.[0]).toMatchObject({
				...{ name: 'Tech', members: [org.memberId('ann')] },
			});
			ann.server.intercept = intercept;
			expect((await save(change)).error).toBeUndefined();
			expect([...teamOf('T').members]).toEqual(['ann', 'cem']);
		});
	});

	it('add nobody whose key is another one than shown', async () => {
		await onPage(ann, async () => {
			const own = await view();
			const seen = person('cem');
			await swap('cem');
			const { error } = await own.saveTeam(
				org.id,
				'T'
			)({
				...{ ...NONE, added: [seen] },
			});
			expect(error).toMatchObject({ code: 'changed' });
			expect(teamOf('T').members.has('cem')).toBe(false);
			// Nor with the one which it names now
			const now = await own.saveTeam(
				org.id,
				'T'
			)({
				...{ ...NONE, added: [person('cem')] },
			});
			expect(now.error).toMatchObject({ code: 'changed' });
			expect(teamOf('T').members.has('cem')).toBe(false);
		});
	});

	it('add somebody without a key, who gets it after the first sign-in', async () => {
		const dan = await Person.create('dan', org);
		org.join('dan');
		await onPage(ann, async () => {
			const own = await view();
			const { error } = await own.saveTeam(
				org.id,
				'T'
			)({
				...{ ...NONE, added: [{ id: org.memberId('dan') }] },
			});
			expect(error).toBeUndefined();
			expect(await own.waitingFor(org.id, 'T')).toEqual([]);
		});
		await work(dan);
		await work(ben);
		expect(teamOf('T').wraps.has('dan')).toBe(true);
	});

	it('are refused to who does not manage it, but for leaving', async () => {
		await onPage(ben, async () => {
			const own = await view();
			const { error } = await own.saveTeam(
				org.id,
				'T'
			)({
				...{ ...NONE, name: 'Mine' },
			});
			expect(error).toMatchObject({ code: 'A-NATR' });
			await own.leaveTeam(org.id, 'T');
			expect([...teamOf('T').members]).toEqual(['ann']);
			expect(teamOf('T').key!.stale).toBe(true);
		});
	});
});

it('the only holder cannot leave the others behind', async () => {
	await addTeam('T', ben, [cem]);
	await work(ben);
	await onPage(ben, async () => {
		const own = await view();
		const { intercept } = ben.server;
		ben.server.intercept = (call) =>
			isOf('/fulfill', 'POST')(call)
				? Response.json({ code: 'RL' }, { status: 429 })
				: intercept(call);
		teamOf('T').wraps.delete('cem');
		teamOf('T').wraps.delete('org');
		await expect(own.leaveTeam(org.id, 'T')).rejects.toMatchObject({
			...{ code: 'T-LK', ids: ['T'] },
		});
	});
});

it('a team with a vault is not deleted, and one without it is', async () => {
	await addTeam('T', ann, [ben]);
	await work(ann);
	const vault = await plantVault('Of T', ann, {
		...{ 'member:ann': 'manage', 'team:T': 'read' },
	});
	await work(ann);
	await onPage(ann, async () => {
		const own = await view();
		expect(await own.vaultsWithTeam(org.id, 'T')).toEqual({
			...{ ids: [vault], isAll: true },
		});
		await expect(own.removeTeam('T')).rejects.toMatchObject({
			...{ code: 'T-VG', ids: [vault] },
		});
		await own.takeAway(vault, { type: 'team', id: 'T' });
		await own.removeTeam('T');
		expect(org.teams.size).toBe(0);
		expect(own.org.value?.teams ?? []).toEqual([]);
	});
});

describe('a server which lies', () => {
	const vaultFor = async (name: string, grants: object) =>
		plantVault(name, ann, { 'member:ann': 'manage', ...grants });

	it('gets no vault of a team by naming another key for it', async () => {
		await onPage(ann, async () => {
			const own = await view();
			const { id } = await own.saveTeam(org.id)({
				...{ ...NONE, name: 'Tech' },
			});
			const { publicKey } = await createTeamKey();
			teamOf(id).key!.publicKey = publicKey;
			org.touch();
			const { useSync } = await import('./useSync');
			await useSync().refresh();
			expect(await own.openTeams(org.id)).not.toContain(id);
			const { id: vault } = await own.startVault(org.id)('Mine');
			await expect(
				own.share(vault, { type: 'team', id: id! }, 'read', {
					...{ keyId: 1, publicKey },
				})
			).rejects.toMatchObject({ code: 'closed' });
		});
	});

	it('lets an invented member reach the vaults of that team, and no other', async () => {
		await addTeam('T', ann, [ben]);
		await addTeam('U', ann, []);
		await work(ann);
		await vaultFor('Of T', { 'team:T': 'read' });
		const other = await vaultFor('Of U', { 'team:U': 'read' });
		const eve = await Person.create('eve', org);
		org.join('eve');
		await work(eve);
		teamOf('T').members.add('eve');
		org.touch();
		await work(ann);
		await confirm(ann);
		await work(eve);
		expect((await shown(eve)).map(([name]) => name)).toEqual(['Of T']);
		expect(teamOf('U').wraps.has('eve')).toBe(false);
		expect(org.orgKey!.wraps.has('eve')).toBe(false);
		expect(org.vaults.get(other)!.grants.has('member:eve')).toBe(false);
	});

	it('shows in the team whom it names again after they were removed', async () => {
		await addTeam('T', ann, [ben]);
		await addTeam('U', ann, [ben]);
		await work(ann);
		await vaultFor('Of T', { 'team:T': 'read' });
		await vaultFor('Of U', { 'team:U': 'read' });
		await work(ann);
		await onPage(ann, async () => {
			const own = await view();
			await own.saveTeam(
				org.id,
				'U'
			)({
				...{ ...NONE, removed: [org.memberId('ben')] },
			});
			await own.saveTeam(
				org.id,
				'T'
			)({
				...{ ...NONE, removed: [org.memberId('ben')] },
			});
			teamOf('T').members.add('ben');
			org.touch();
			const { useSync } = await import('./useSync');
			await useSync().refresh();
			const named = own.org.value?.teams?.find(({ id }) => id === 'T');
			expect(named?.members).toContain(org.memberId('ben'));
		});
		await work(ann);
		await work(ben);
		const names = (await shown(ben)).map(([name]) => name);
		expect(names).not.toContain('Of U');
		expect(teamOf('U').wraps.has('ben')).toBe(false);
	});
});
