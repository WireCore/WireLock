// Teams of an organisation: who makes, changes and leaves them, and what that gives
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { createMembershipKey, createTeamKey } from '@wirelock/core';
import { PASSWORD, closePages, type Page } from '../test/pages';
import { Person, idOf, type OrgServer } from '../test/orgServer';
import {
	addTeam,
	confirm,
	onPage,
	pass,
	report,
	setRight,
	share as plantVault,
	shown,
	team,
	warnings,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';
import { acceptPin, syncOrgKeys } from '../utils/orgKeys';
import { abandoned } from '../utils/orgSettings';
import { canRenew } from '../utils/orgTeams';
import { readPending } from '../utils/serverArea';
import { runSync } from '../utils/syncRunner';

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

describe('whoever takes their own access away', () => {
	let vault: string;
	// A changed entry in the vault `id`, which the server does not take while `isCut`
	const change = async ({ store }: Page, id: string) => {
		await store.load();
		const item = store.items.value.find((one) => one.vaultId === id)!;
		await store.save({ ...item, title: 'Newer' } as never);
	};
	const cut = (who: Person) => {
		const { intercept } = who.server;
		who.server.intercept = (call) =>
			isOf('/changes', 'POST')(call)
				? new Response(null, { status: 503 })
				: intercept(call);
		return () => (who.server.intercept = intercept);
	};
	const unsent = async () => Object.keys(await readPending());
	const lossOf = async (task: Promise<unknown>) => {
		const { LossError } = await import('./useServer');
		const error = await task.then(
			(done) => (done as { error?: unknown } | undefined)?.error,
			(error: unknown) => error
		);
		expect(error).toBeInstanceOf(LossError);
		return (error as InstanceType<typeof LossError>).losses.get('unsent')!;
	};
	const out = (own: Awaited<ReturnType<typeof view>>) =>
		own.saveTeam(org.id, 'T');
	beforeEach(async () => {
		org.adminsSeeAll = false;
		await addTeam('T', ben, [ann]);
		await work(ben);
		await work(ann);
		vault = await plantVault('Of T', ben, {
			...{ 'member:ben': 'manage', 'team:T': 'write' },
		});
		await work(ann);
	});

	it.each(['dialog', 'button'])(
		'sends first what was changed here: %s',
		async (way) => {
			await onPage(ann, async (page) => {
				const own = await view();
				const mend = cut(ann);
				await change(page, vault);
				const { useSync } = await import('./useSync');
				await useSync()
					.refresh()
					.catch(() => {});
				expect(await unsent()).toHaveLength(1);
				mend();
				if (way === 'button') await own.leaveTeam(org.id, 'T');
				else {
					const removed = [org.memberId('ann')];
					const { error } = await out(own)({ ...NONE, removed });
					expect(error).toBeUndefined();
				}
				expect(await unsent()).toEqual([]);
			});
			expect(teamOf('T').members.has('ann')).toBe(false);
			await work(ben);
			const [, ...titles] = (await shown(ben)).find(
				([name]) => name === 'Of T'
			)!;
			expect(titles).toEqual(['Newer']);
		}
	);

	it('decides about what cannot be sent, before anything is done', async () => {
		await onPage(ann, async (page) => {
			const own = await view();
			cut(ann);
			await change(page, vault);
			const removed = [org.memberId('ann')];
			const save = out(own);
			const lost = await lossOf(
				save({ ...NONE, name: 'Other', removed })
			);
			expect(lost).toHaveLength(1);
			expect(teamOf('T').name).toBeUndefined();
			expect(await lossOf(own.leaveTeam(org.id, 'T'))).toEqual(lost);
			// Nothing of the others is held up
			const { error } = await save({ ...NONE, name: 'Other' });
			expect(error).toBeUndefined();
			await own.leaveTeam(org.id, 'T', lost);
			expect(teamOf('T').members.has('ann')).toBe(false);
			// Not thrown away: it waits here for the access
			expect(await unsent()).toEqual(lost);
		});
	});

	it('is asked in the sharing dialog as well', async () => {
		await onPage(ann, async (page) => {
			const own = await view();
			const { id } = await own.startVault(org.id)('Mine');
			setRight(org, id, 'ann', 'manage');
			await own.share(
				id,
				{ type: 'member', id: org.memberId('ben') },
				'manage',
				keyOf('ben')
			);
			cut(ann);
			await page.store.load();
			const item = page.store.items.value[0];
			await page.store.save({
				...item,
				...{ id: 'a'.repeat(22), vaultId: id, parentId: null },
			} as never);
			const me = { type: 'member' as const, id: org.memberId('ann') };
			const lost = await lossOf(own.changeRight(id, me, 'read'));
			expect(await lossOf(own.takeAway(id, me))).toEqual(lost);
			expect(org.vaults.get(id)!.grants.get('member:ann')).toMatchObject({
				right: 'manage',
			});
			await own.takeAway(id, me, lost);
			expect(org.vaults.get(id)!.grants.has('member:ann')).toBe(false);
		});
	});

	it('is not asked while another way lets them write', async () => {
		const { grants } = org.vaults.get(vault)!;
		await onPage(ann, async (page) => {
			const own = await view();
			cut(ann);
			await change(page, vault);
			const grant = grants.get('team:T')!;
			grants.set('member:ann', { ...grant, right: 'read' });
			const lost = await lossOf(own.leaveTeam(org.id, 'T'));
			expect(lost).toHaveLength(1);
			grants.set('member:ann', { ...grant, right: 'write' });
			await own.leaveTeam(org.id, 'T');
			expect(teamOf('T').members.has('ann')).toBe(false);
			expect(await unsent()).toEqual(lost);
		});
	});

	it('is not asked for a lower right with which they still write', async () => {
		await onPage(ann, async (page) => {
			const own = await view();
			const [id] = [...org.vaults.keys()];
			cut(ann);
			await change(page, id);
			const me = { type: 'member' as const, id: org.memberId('ann') };
			setRight(org, id, 'ben', 'manage');
			await own.changeRight(id, me, 'write');
			expect(org.vaults.get(id)!.grants.get('member:ann')).toMatchObject({
				right: 'write',
			});
		});
	});

	it('is asked when admins stop to see all vaults', async () => {
		org.adminsSeeAll = true;
		const of = await plantVault('Of all', ben, {
			...{ 'member:ben': 'manage', org: 'manage' },
		});
		await work(ann);
		await onPage(ann, async (page) => {
			const own = await view();
			cut(ann);
			await change(page, of);
			const lost = await lossOf(own.setSeeAll(org.id, false));
			expect(org.adminsSeeAll).toBe(true);
			await own.setSeeAll(org.id, false, lost);
			expect(org.adminsSeeAll).toBe(false);
		});
	});
});

describe('the new key of a team', () => {
	const may = (name: string, ids = [...teamOf('T').members]) => {
		const of = org.orgFor(name)!;
		const people = [...org.members.values()].map((one) => ({
			...one,
			...{ ending: false, resting: !!one.resting },
		}));
		return canRenew(
			...([of, people as never] as const),
			of.teams?.find(({ id }) => id === 'T'),
			ids.map(org.memberId)
		);
	};

	it('needs a manager in the team if admins do not see all', async () => {
		org.adminsSeeAll = false;
		await addTeam('T', ann, [ben, cem]);
		for (const one of [ann, ben, cem]) await work(one);
		expect(may('ann')).toBe(true);
		expect(may('ann', ['ben', 'cem'])).toBe(false);
		await onPage(ann, async () => {
			const own = await view();
			await own.leaveTeam(org.id, 'T');
		});
		for (const one of [ann, ben, cem, ann]) await work(one);
		expect(teamOf('T').key).toMatchObject({ keyId: 1, stale: true });
		expect(may('ann')).toBe(false);
		expect(may('ben')).toBe(false);
		await onPage(ann, async () => {
			const own = await view();
			await expect(own.replaceTeamKey(org.id, 'T')).rejects.toMatchObject(
				{ code: 'T-KE' }
			);
			const { error } = await own.saveTeam(
				org.id,
				'T'
			)({ ...NONE, added: [person('ann')] });
			expect(error).toBeUndefined();
		});
		expect(may('ann')).toBe(true);
		for (const one of [ben, ann]) await work(one);
		expect(teamOf('T').key).toMatchObject({ keyId: 2, stale: false });
	});

	it('comes from any manager over the key of the organisation', async () => {
		await addTeam('T', ann, [ben]);
		for (const one of [ann, ben, ann]) await work(one);
		expect(may('ann', ['ben'])).toBe(true);
		// Whoever has not got that key cannot know it
		expect(may('ben', ['ben'])).toBe(true);
		teamOf('T').wraps.delete('org');
		expect(may('ann', ['ben'])).toBe(false);
	});
});

it('counts what was done although the answer was lost', async () => {
	await addTeam('T', ann, [ben]);
	await work(ann);
	await onPage(ann, async () => {
		const own = await view();
		const path = `/members/${org.memberId('cem')}`;
		const mend = loseAnswer(ann, path);
		const { error, done } = await own.saveTeam(
			org.id,
			'T'
		)({ ...NONE, added: [person('cem')] });
		mend();
		expect(teamOf('T').members.has('cem')).toBe(true);
		expect(done.added).toEqual([org.memberId('cem')]);
		expect(error).toBeUndefined();
		// Not what is still to do
		const { intercept } = ann.server;
		ann.server.intercept = (call) =>
			isOf(`/members/${org.memberId('ben')}`, 'DELETE')(call)
				? new Response(null, { status: 503 })
				: intercept(call);
		const next = await own.saveTeam(
			org.id,
			'T'
		)({ ...NONE, name: 'Tech', removed: [org.memberId('ben')] });
		expect(next.error).toBeDefined();
		expect(next.done).toEqual({
			...{ isRenamed: true, added: [], removed: [] },
		});
	});
});

describe('a team from WireCloud, which comes without a key', () => {
	const arrive = (id: string, ...members: string[]) => {
		org.teams.set(id, {
			...{ id, members: new Set(members), key: null, wraps: new Map() },
		});
		org.touch();
	};
	const asked = (id = '') =>
		org.writes.filter(({ path }) => path.endsWith(`teams/${id}/keys`));

	it('gets one by itself, but no vault, and passes it on', async () => {
		arrive('T', 'ben');
		await work(ben);
		expect(asked('T')).toEqual([]);
		await work(ann);
		expect(teamOf('T').key).toMatchObject({ keyId: 1, stale: false });
		expect([...teamOf('T').wraps.keys()].sort()).toEqual(['ben', 'org']);
		for (const { grants } of org.vaults.values())
			expect([...grants.keys()]).not.toContain('team:T');
		const vault = await plantVault('Of T', ann, {
			...{ 'member:ann': 'manage', 'team:T': 'read' },
		});
		await work(ben);
		expect(org.vaults.has(vault)).toBe(true);
		expect((await shown(ben)).map(([name]) => name)).toContain('Of T');
	});

	it('needs a manager in it if admins do not see all', async () => {
		org.adminsSeeAll = false;
		arrive('T', 'ben');
		await work(ann);
		expect(asked('T')).toEqual([]);
		arrive('T', 'ben', 'ann');
		await work(ann);
		expect([...teamOf('T').wraps.keys()].sort()).toEqual(['ann', 'ben']);
	});

	it('asks an admin first to compare the key of the organisation', async () => {
		org.members.get('cem')!.role = 'admin';
		org.touch();
		await work(ann);
		await confirm(ann);
		arrive('T', 'ben');
		await work(cem);
		expect(asked('T')).toEqual([]);
		expect(await warnings(cem)).toMatchObject([
			{ reason: 'confirm', key: { publicKey: org.orgKey!.publicKey } },
		]);
		await confirm(cem);
		expect(teamOf('T').key).toMatchObject({ keyId: 1 });
	});

	it('takes the key of whoever was faster', async () => {
		org.members.get('cem')!.role = 'admin';
		org.touch();
		await work(ann);
		await confirm(ann);
		arrive('T', 'ann', 'cem');
		// Both have seen it without a key
		await cem.on(() => runSync());
		await work(ann);
		const { publicKey } = teamOf('T').key!;
		await cem.on(() => syncOrgKeys(cem.opened, () => true));
		expect(asked('T')).toHaveLength(2);
		await work(cem);
		expect(teamOf('T').key!.publicKey).toBe(publicKey);
		expect(teamOf('T').wraps.has('cem')).toBe(true);
		expect(await warnings(cem)).toEqual([]);
	});

	it('gets no other one by itself if the server hides the one which was there', async () => {
		arrive('T', 'ann', 'ben');
		await work(ann);
		expect(asked('T')).toHaveLength(1);
		const { key, wraps } = teamOf('T');
		// Also if the team was gone in between
		org.teams.delete('T');
		org.touch();
		await work(ann);
		arrive('T', 'ann', 'ben');
		await work(ann);
		await work(ann);
		expect(asked('T')).toHaveLength(1);
		const lost = async (now?: number) => {
			const { stale, warnings } = (await report(ann))!;
			return abandoned(org.orgFor('ann')!, stale, warnings, now).teams;
		};
		expect(await lost()).toEqual(['T']);
		// By a click, which the server refuses while somebody has it
		await onPage(ann, async () => {
			const own = await view();
			await own.replaceTeamKey(org.id, 'T');
		});
		expect(asked('T')).toHaveLength(2);
		expect(teamOf('T').key!.publicKey).not.toBe(key!.publicKey);
		expect(wraps.size).toBeGreaterThan(0);
	});

	it('is not made again and again if the server never shows it', async () => {
		arrive('T', 'ann');
		org.lie = (path, answer) => {
			teamOf('T').key = null;
			teamOf('T').wraps.clear();
			return answer;
		};
		await work(ann);
		await work(ann);
		expect(asked('T')).toHaveLength(1);
	});

	it('waits for its turn if there are many', async () => {
		for (let n = 0; n < 25; n++) arrive(`T${n}`, 'ann');
		await pass(ann);
		const made = () => [...org.teams.values()].filter(({ key }) => key);
		expect(made()).toHaveLength(10);
		await work(ann);
		expect(made()).toHaveLength(25);
	});

	it('goes to others first if some were refused', async () => {
		for (let n = 0; n < 24; n++) arrive(`R${n}`, 'ann');
		const { intercept } = ann.server;
		ann.server.intercept = (call) =>
			/teams\/R1?\d\/keys$/.test((call as { path: string }).path)
				? Response.json({ code: 'V-IP' }, { status: 400 })
				: intercept(call);
		// Ten are refused in each of the first two
		for (let n = 0; n < 3; n++) {
			await work(ann);
			org.touch();
		}
		for (const n of [20, 21, 22, 23])
			expect(teamOf(`R${n}`).key).toMatchObject({ keyId: 1 });
		ann.server.intercept = intercept;
		for (let n = 0; n < 2; n++) {
			await work(ann);
			org.touch();
		}
		expect([...org.teams.values()].every(({ key }) => key)).toBe(true);
	});
});

describe('one request which fails', () => {
	const ANSWERS: [string, () => Response][] = [
		['500', () => Response.json({ code: 'X' }, { status: 500 })],
		['no answer', () => new Response(null, { status: 503 })],
		['nonsense', () => new Response('<html>')],
	];
	// `path`: for which the server fails
	const failAt = (path: string, answer: () => Response) => {
		const { intercept } = ann.server;
		ann.server.intercept = (call) =>
			(call as { path: string }).path.endsWith(path)
				? answer()
				: intercept(call);
	};
	const markStale = () => {
		const [vault] = org.vaults.values();
		vault.stale = true;
		org.touch();
		return vault;
	};

	it.each(ANSWERS)(
		'for a new team holds up nothing else: %s',
		async (_, answer) => {
			const vault = markStale();
			for (const id of ['T1', 'T2'])
				org.teams.set(id, {
					...{ id, members: new Set(['ann']), key: null },
					wraps: new Map(),
				});
			failAt('teams/T1/keys', answer);
			await work(ann);
			expect(vault).toMatchObject({ stale: false, version: 2 });
			expect(teamOf('T1').key).toBeNull();
			expect(teamOf('T2').key).toMatchObject({ keyId: 1 });
		}
	);

	it.each(ANSWERS)(
		'for a key which others wait for holds up nothing else: %s',
		async (_, answer) => {
			await addTeam('T', ann, [ben, cem]);
			const vault = markStale();
			failAt('team_key-T-ben/fulfill', answer);
			await work(ann);
			expect(vault).toMatchObject({ stale: false, version: 2 });
			expect(teamOf('T').wraps.has('ben')).toBe(false);
			expect(teamOf('T').wraps.has('cem')).toBe(true);
		}
	);

	// Cem is an admin whom Ann has not compared yet
	async function promote() {
		org.members.get('cem')!.role = 'admin';
		org.touch();
		await work(ann);
		const open = await warnings(ann);
		expect(open).toMatchObject([
			{ reason: 'confirm', member: org.memberId('cem') },
		]);
		return open;
	}
	const wrapOf = ({ grants }: ReturnType<typeof markStale>) =>
		[...grants.values()][0].wrap;
	const bareTeam = () =>
		org.teams.set('T', {
			...{ id: 'T', members: new Set(['ann']), key: null },
			wraps: new Map(),
		});

	it.each(ANSWERS)(
		'for the list of what others wait for holds up nothing else: %s',
		async (_, answer) => {
			const open = await promote();
			const vault = markStale();
			bareTeam();
			failAt('/key-requests', answer);
			await work(ann);
			expect(vault).toMatchObject({ stale: false, version: 2 });
			expect(teamOf('T').key).toMatchObject({ keyId: 1 });
			expect(await warnings(ann)).toEqual(open);
		}
	);

	// A server which says that it is gone is believed until the next sync
	it.each(ANSWERS.slice(0, 2))(
		'for a vouch which is done holds up nothing else: %s',
		async (_, answer) => {
			const vault = markStale();
			org.members.get('ann')!.vouches.push({
				...{ id: 'V', subject: idOf('gone'), keyId: 1 },
				...{ from: keyOf('ben').publicKey, wrap: wrapOf(vault) },
			});
			failAt('vouches/V', answer);
			await work(ann);
			expect(vault).toMatchObject({ stale: false, version: 2 });
		}
	);

	it('does not hide a question while something is renewed', async () => {
		const open = await promote();
		const vault = markStale();
		await pass(ann);
		// The pass ended with the renewal
		expect(vault).toMatchObject({ stale: false, version: 2 });
		expect(await warnings(ann)).toEqual(open);
		// But not one which is settled
		const [{ key }] = open;
		await ann.on(() => acceptPin(ann.opened, open[0], key!));
		vault.stale = true;
		org.touch();
		await pass(ann);
		expect(await warnings(ann)).toEqual([]);
	});

	it('for being one too many is the last until the next sync', async () => {
		markStale();
		bareTeam();
		failAt('/renew', () => Response.json({ code: 'RL' }, { status: 429 }));
		await work(ann);
		expect(teamOf('T').key).toBeNull();
	});
});
