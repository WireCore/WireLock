// New vaults of an organisation, and who gets access to one
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { createMembershipKey } from '@wirelock/core';
import { closePages, type Page } from '../test/pages';
import { Person, type OrgServer } from '../test/orgServer';
import {
	addTeam,
	confirm,
	onPage,
	shown,
	team,
	warnings,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';
import { readKnown } from '../utils/orgKeys';

let org: OrgServer;
let ann: Person;
let ben: Person;
let cem: Person;
let id: string;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	({ org, ann, ben, id } = await team());
	cem = await Person.create('cem', org);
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
const member = (name: string) => ({
	...{ type: 'member' as const, id: org.memberId(name) },
});
const keyOf = (name: string) => {
	const { keyId, publicKey } = org.members.get(name)!.key!;
	return { keyId, publicKey };
};
const vaultOf = (which = id) => org.vaults.get(which)!;
const markStale = () => {
	vaultOf().stale = true;
	org.touch();
};
const posts = (path: string) =>
	org.writes.filter((one) => one.path.endsWith(path));
const stale = async (person: Person) => {
	const { orgReportItem } = await import('../utils/orgKeys');
	return person.on(async () => (await orgReportItem.getValue())?.stale);
};
// The server names another key for this person from now on
async function swap(name: string, person: Person) {
	const { record } = await createMembershipKey(
		...([`user-${name}`, org.id, person.opened.userKey, 1] as const)
	);
	org.members.get(name)!.key!.publicKey = record.publicKey;
}
const names = ({ store }: Page) => store.vaults.value.map(({ name }) => name);

describe('a new vault', () => {
	it('is there for its maker alone, with a proof and a key accepted at once', async () => {
		await onPage(ben, async (page) => {
			const own = await view();
			const make = own.startVault(org.id);
			const made = await make('Neu');
			await page.store.load();
			expect(names(page)).toContain('Neu');
			const known = await readKnown(ben.opened, org.id);
			if (!known || typeof known === 'string') throw new Error();
			expect(known.anchors.now.get(made)).toMatchObject({
				...{ version: 1, name: 'Neu' },
			});
			const { grants } = vaultOf(made);
			expect(grants.get('member:ben')).toMatchObject({ right: 'manage' });
			expect(grants.get('member:ben')!.proof).toBeTruthy();
			// Nobody here has compared the key of the organisation
			expect(posts('/vaults')[0].body.grants).toHaveLength(1);
			await vi.waitFor(() =>
				expect(own.warnings.value).toMatchObject([
					{ reason: 'confirm' },
				])
			);
			await own.accept(own.warnings.value[0]);
			await vi.waitFor(() =>
				expect(vaultOf(made).grants.has('org')).toBe(true)
			);
		});
	});

	it('goes to the organisation at once if its key was compared', async () => {
		await onPage(ann, async () => {
			const own = await view();
			await own.startVault(org.id)('Neu');
			const [, forOrg] = posts('/vaults')[0].body.grants;
			expect(forOrg.granteeType).toBe('org');
			expect(forOrg).not.toHaveProperty('proof');
		});
	});

	it('is none without the server, and only one after a lost answer', async () => {
		await onPage(ben, async (page) => {
			const own = await view();
			const make = own.startVault(org.id);
			const { intercept } = ben.server;
			ben.server.intercept = () => new Response(null, { status: 503 });
			await expect(make('Neu')).rejects.toThrow();
			await page.store.load();
			expect(names(page)).not.toContain('Neu');
			// Its key is known before the server can answer with another one
			const known = await readKnown(ben.opened, org.id);
			if (!known || typeof known === 'string') throw new Error();
			expect([...known.anchors.now.values()]).toContainEqual(
				expect.objectContaining({ version: 1, name: 'Neu' })
			);
			ben.server.intercept = (call) => {
				const answer = intercept(call);
				return call.method === 'POST' && call.path.endsWith('/vaults')
					? new Response(null, { status: 503 })
					: answer;
			};
			await expect(make('Neu')).rejects.toThrow();
			ben.server.intercept = intercept;
			await make('Neu');
			await page.store.load();
			expect(names(page).filter((name) => name === 'Neu')).toHaveLength(
				1
			);
			expect(org.vaults.size).toBe(2);
		});
	});

	it('is never a private one, whatever the server answers', async () => {
		await onPage(ben, async (page) => {
			const own = await view();
			const [mine] = page.store.vaults.value;
			org.lie = (path, answer) =>
				path.endsWith('/vaults')
					? { ...(answer as object), id: mine.id }
					: answer;
			const made = await own.startVault(org.id)('Neu');
			expect(made).not.toBe(mine.id);
			await page.store.load();
			const { vaults } = page.store;
			expect(vaults.value.find((v) => v.id === mine.id)).toEqual(mine);
			expect(vaults.value.find((v) => v.id === made)).toMatchObject({
				...{ name: 'Neu', shared: true },
			});
		});
	});
});

describe('sharing', () => {
	it('gives exactly the shown key the vault, and marks it as compared only if told', async () => {
		for (const isCompared of [false, true]) {
			await onPage(ann, async () => {
				const own = await view();
				await own.members(org.id);
				await own.share(id, member('cem'), 'read', keyOf('cem'), {
					isCompared,
				});
				const state = async () =>
					(await own.look(org.id))?.stateOf(
						org.memberId('cem'),
						keyOf('cem')
					);
				await vi.waitFor(async () =>
					expect(await state()).toBe(isCompared ? 'compared' : 'seen')
				);
			});
			await work(cem);
			expect(await shown(cem)).toEqual([['Team', 'In Team']]);
			if (isCompared) continue;
			// The proof is enough for the next key
			markStale();
			await work(ann);
			expect(vaultOf().version).toBe(2);
			expect(await warnings(ann)).toEqual([]);
			await onPage(ann, async () =>
				(await view()).takeAway(id, member('cem'))
			);
		}
	});

	it('waits for no renewal', async () => {
		await onPage(ann, async () => {
			const own = await view();
			await own.members(org.id);
			const { promise, resolve } = Promise.withResolvers<void>();
			const pass = navigator.locks.request(
				'wirelock-orgs',
				() => promise
			);
			await own.share(id, member('cem'), 'read', keyOf('cem'), {
				isCompared: true,
			});
			await own.changeRight(id, member('cem'), 'write');
			await own.takeAway(id, member('cem'));
			expect(vaultOf().grants.has('member:cem')).toBe(false);
			resolve();
			await pass;
		});
	});

	it('sends nothing if the key is another one than shown', async () => {
		await onPage(ann, async () => {
			const own = await view();
			await own.members(org.id);
			const before = keyOf('cem');
			await vi.waitFor(async () =>
				expect(
					(await own.look(org.id))?.stateOf(
						org.memberId('cem'),
						before
					)
				).toBe('seen')
			);
			await swap('cem', cem);
			for (const key of [before, keyOf('cem')])
				await expect(
					own.share(id, member('cem'), 'read', key, {
						isCompared: true,
					})
				).rejects.toMatchObject({ code: 'changed' });
			expect(posts('/grants')).toEqual([]);
			expect(vaultOf().grants.has('member:cem')).toBe(false);
		});
	});

	it('goes to a team only with the key which this device can open', async () => {
		await addTeam('T', ann, [ben]);
		await work(ann);
		await work(ben);
		await onPage(ann, async () => {
			const own = await view();
			const { keyId, publicKey } = org.teams.get('T')!.key!;
			const to = { type: 'team' as const, id: 'T' };
			expect(await own.openTeams(org.id)).toEqual(['T']);
			const other = { keyId, publicKey: keyOf('cem').publicKey };
			await expect(
				own.share(id, to, 'read', other)
			).rejects.toMatchObject({ code: 'changed' });
			await own.share(id, to, 'read', { keyId, publicKey });
			expect(vaultOf().grants.get('team:T')).toMatchObject({
				right: 'read',
			});
		});
		markStale();
		await work(ann);
		expect(vaultOf().version).toBe(2);
	});

	it('is only for who manages the vault', async () => {
		await onPage(ben, async () => {
			const own = await view();
			await own.members(org.id);
			await expect(
				own.share(id, member('cem'), 'read', keyOf('cem'))
			).rejects.toMatchObject({ code: 'right' });
			expect(posts('/grants')).toEqual([]);
		});
	});
});

describe('withdrawing', () => {
	it('leaves the last manager, and forgets that it was tried', async () => {
		await onPage(ann, async () => {
			const own = await view();
			vaultOf().grants.delete('org');
			await expect(
				own.changeRight(id, member('ann'), 'read')
			).rejects.toMatchObject({ code: 'O-LM', ids: [id] });
			await expect(own.takeAway(id, member('ann'))).rejects.toMatchObject(
				{ code: 'O-LM' }
			);
			expect(await own.withdrawnFrom(id)).toEqual([]);
		});
	});

	it('renews the key, and gives none to whom the server names again', async () => {
		const old = vaultOf().grants.get('member:ben')!;
		await onPage(ann, async () =>
			(await view()).takeAway(id, member('ben'))
		);
		await work(ann);
		expect(vaultOf().version).toBe(2);
		expect(await shown(ben)).toEqual([['Team', 'In Team']]);
		await work(ben);
		expect(await shown(ben)).toEqual([]);

		vaultOf().grants.set('member:ben', old);
		markStale();
		await work(ann);
		expect(vaultOf().version).toBe(2);
		expect(await stale(ann)).toMatchObject([
			{
				...{ id, reason: 'withdrawn' },
				ids: [`member:${org.memberId('ben')}`],
			},
		]);

		// Until the user shares it with them again
		await onPage(ann, async () => {
			const own = await view();
			expect(await own.withdrawnFrom(id)).toEqual([
				`member:${org.memberId('ben')}`,
			]);
			await own.members(org.id);
			await own.share(id, member('ben'), 'read', keyOf('ben'));
			expect(await own.withdrawnFrom(id)).toEqual([]);
		});
		await work(ann);
		expect(vaultOf().version).toBe(3);
		expect(await stale(ann)).toEqual([]);
	});

	it('counts for a renewal which has begun before it', async () => {
		await onPage(ann, async () => {
			const own = await view();
			const { useSync } = await import('./useSync');
			const { intercept } = ann.server;
			ann.server.intercept = (call) =>
				call.method === 'DELETE'
					? new Response(null, { status: 503 })
					: intercept(call);
			ann.server.after = async ({ method, path }) => {
				if (method !== 'GET' || !path.endsWith('/renew')) return;
				// Its answer is still under way when the user clicks
				ann.server.after = async () => {};
				await own.takeAway(id, member('ben')).catch(() => {});
			};
			markStale();
			await useSync().refresh();
			await vi.waitFor(() =>
				expect(useSync().stale.value).toMatchObject([
					{ reason: 'withdrawn' },
				])
			);
			expect(vaultOf().version).toBe(1);
		});
	});

	it('of a team whose proof is missing helps, and sharing again', async () => {
		await addTeam('T', ann, [ben]);
		await work(ann);
		const to = { type: 'team' as const, id: 'T' };
		const { keyId, publicKey } = org.teams.get('T')!.key!;
		const { from, wrap } = vaultOf().grants.get('member:ann')!;
		// As the server says it alone
		vaultOf().grants.set('team:T', { from, wrap, right: 'read' });
		markStale();
		await work(ann);
		expect(await stale(ann)).toMatchObject([
			{ reason: 'unproven', ids: ['T'] },
		]);
		await onPage(ann, async () =>
			(await view()).share(id, to, 'write', { keyId, publicKey })
		);
		await work(ann);
		expect(vaultOf().version).toBe(2);
		expect(vaultOf().grants.get('team:T')).toMatchObject({
			right: 'write',
		});
	});
});

it('the user is told whose vaults go with a reset of the account', async () => {
	await onPage(ann, async () => {
		const own = await view();
		// The organisation has a grant, but nobody else its key
		expect(await own.onlyMine()).toEqual({ ids: [id], isAll: true });
		vaultOf().grants.set('member:ben', {
			...vaultOf().grants.get('member:ben')!,
			right: 'manage',
		});
		expect(await own.onlyMine()).toEqual({ ids: [], isAll: true });
	});
	org.members.get('cem')!.role = 'admin';
	await work(ann);
	await confirm(ann);
	expect(org.orgKey!.wraps.has('cem')).toBe(true);
	vaultOf().grants.get('member:ben')!.right = 'read';
	await onPage(ann, async () => {
		expect((await (await view()).onlyMine()).ids).toEqual([]);
	});
});
