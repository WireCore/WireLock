// New vaults of an organisation, and who gets access to one
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	createMembershipKey,
	createSharedVault,
	createTeamKey,
	openVaultKey,
	wrapVaultKey,
	type KeyPair,
} from '@wirelock/core';
import { closePages, type Page } from '../test/pages';
import { Person, type OrgServer } from '../test/orgServer';
import {
	addTeam,
	closeVault,
	confirm,
	keyOf as ownKey,
	onPage,
	setRight,
	share as plantVault,
	shown,
	team,
	warnings,
	work,
} from '../test/orgSteps';
import { keepNull } from '../test/storage';
import { readKnown } from '../utils/orgKeys';
import { hintOf } from '../utils/renew';
import { VAULT_KEYS } from '../utils/sharedKeys';
import { runSync } from '../utils/syncRunner';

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
const setGrant = (name: string) =>
	vaultOf().grants.set(`member:${name}`, {
		...vaultOf().grants.get('member:ann')!,
		right: 'read',
	});
const names = ({ store }: Page) => store.vaults.value.map(({ name }) => name);

describe('a closed vault', () => {
	const shut = (who: string) => {
		const { grants } = vaultOf();
		// Else that is another way for the owner
		grants.delete('org');
		grants.set(who, { ...grants.get(who)!, wrap: '' });
		org.touch();
	};

	it('shows with its name, and goes once its manager deletes it', async () => {
		shut('member:ann');
		await onPage(ann, async ({ store }) => {
			const own = await view();
			await runSync();
			await store.load();
			expect(store.vaults.value.some((v) => v.id === id)).toBe(false);
			const [found, ...others] = await own.closedVaults(org.id);
			expect(others).toEqual([]);
			expect(found).toMatchObject({
				...{ id, name: 'Team' },
				closed: { state: 'shut', mayDelete: true },
			});
			expect(await own.closedVaults('another')).toEqual([]);
			await store.deleteVault(id, [], found.closed!.stamp);
			await runSync();
			expect(await store.hasVaultRecord(id)).toBe(false);
			expect(await own.closedVaults()).toEqual([]);
		});
		expect(vaultOf().name).toBeNull();
	});

	it('is not deleted by who only writes there, nor one which may open later', async () => {
		shut('member:ben');
		vaultOf().grants.get('member:ann')!.wrap =
			org.members.get('ben')!.key!.wrap;
		org.touch();
		for (const [person, code, closed] of [
			[ben, 'right', { state: 'shut', mayDelete: false }],
			[ann, 'noVault', undefined],
		] as const)
			await onPage(person, async ({ store }) => {
				const own = await view();
				const { runSync } = await import('../utils/syncRunner');
				await runSync();
				await store.load();
				const [found] = await own.closedVaults();
				expect(found.name).toBe('Team');
				if (closed) expect(found.closed).toMatchObject(closed);
				else expect(found.closed).toBeUndefined();
				await expect(
					store.deleteVault(id, [], found.closed?.stamp)
				).rejects.toMatchObject({ code });
			});
		expect(vaultOf().name).not.toBeNull();
	});
});

describe('a vault which does not open', () => {
	type Place = Awaited<ReturnType<typeof view>>;
	// The key of the vault for Ann, sealed by whoever has `by`
	async function reseal(by: KeyPair, raw?: Uint8Array<ArrayBuffer>) {
		const me = await ownKey(ann);
		const grant = vaultOf().grants.get('member:ann')!;
		const { version } = vaultOf();
		const old = { from: grant.from, key: grant.wrap, version };
		const key = raw ?? (await openVaultKey(id, old, me)).raw;
		grant.from = by.publicKey;
		grant.wrap = await wrapVaultKey(id, version, key, by, me.publicKey);
		org.touch();
	}
	const wrongKey = async () => (await createSharedVault('x', id)).raw;
	// Ann has it from its first key on, or as on a device which has never opened it
	const forget = () =>
		ann.on(async () => {
			await fakeBrowser.storage.local.remove(VAULT_KEYS);
		});
	const look = (task: (page: Page, own: Place) => Promise<void>) =>
		onPage(ann, async (page) => {
			const own = await view();
			await page.store.load();
			await task(page, own);
		});
	const stateNow = async () => {
		let state: string | undefined = 'open';
		await look(async (_, own) => {
			const [found] = await own.closedVaults();
			if (found) state = found.closed?.state;
			if (found && state) expect(found.closed!.mayDelete).toBe(true);
		});
		return state;
	};
	beforeEach(() => {
		// Else Ann has another way to it as the owner
		vaultOf().grants.delete('org');
	});

	it('for its key is a wrong one: can be deleted', async () => {
		await forget();
		await reseal(await ownKey(ben), await wrongKey());
		await work(ann);
		expect(await stateNow()).toBe('wrong');
		await look(async ({ store }, own) => {
			const [{ closed }] = await own.closedVaults();
			await store.deleteVault(id, [], closed!.stamp);
			await runSync();
		});
		expect(vaultOf().name).toBeNull();
	});

	it('for the user is asked about a key from somebody unknown: can be deleted', async () => {
		await reseal(await createTeamKey());
		await work(ann);
		expect(await stateNow()).toBe('stranger');
		await look(async ({ store }, own) => {
			const [{ closed }] = await own.closedVaults();
			await store.deleteVault(id, [], closed!.stamp);
			await runSync();
		});
		expect(vaultOf().name).toBeNull();
	});

	// Each of them can be an honest one
	it.each<[string, () => Promise<void>, string[]]>([
		[
			'the user is asked about another key than before',
			async () => reseal(await ownKey(ben), await wrongKey()),
			['vaultKey'],
		],
		[
			'its wrap does not open',
			async () => {
				vaultOf().grants.get('member:ann')!.wrap =
					org.members.get('ben')!.key!.wrap;
				org.touch();
			},
			[],
		],
		[
			'its sender has another key than before',
			async () => {
				const evil = await createTeamKey();
				org.members.get('ben')!.key!.publicKey = evil.publicKey;
				await reseal(evil);
			},
			['changed', 'sender'],
		],
	])('for %s: cannot', async (_, change, reasons) => {
		await change();
		await work(ann);
		expect((await warnings(ann)).map((w) => w.reason).sort()).toEqual(
			reasons
		);
		expect(await stateNow()).toBeUndefined();
		await look(({ store }) =>
			expect(store.deleteVault(id, [], '')).rejects.toMatchObject({
				code: 'changed',
			})
		);
		expect(vaultOf().name).not.toBeNull();
	});

	it('for it was not looked at since the sync: cannot', async () => {
		await reseal(await createTeamKey());
		await ann.on(() => runSync());
		const { readClosed } = await import('../utils/orgVaults');
		const { closed } = await ann.on(() => readClosed(ann.opened, org.id));
		expect([...closed]).toEqual([]);
	});

	it('is none while it opens and only waits for a new key', async () => {
		markStale();
		org.lie = (path, answer) =>
			path.endsWith('/renew') ? { version: 9, grants: [] } : answer;
		await work(ann);
		expect((await stale(ann))!.map(({ kind }) => kind)).toEqual(['vault']);
		expect(await stateNow()).toBe('open');
	});

	it('is not deleted if it opens again while the question is open', async () => {
		await forget();
		const { grants } = vaultOf();
		const good = { ...grants.get('member:ann')! };
		for (const spoil of [
			async () => {
				grants.get('member:ann')!.wrap = '';
				org.touch();
			},
			async () => reseal(await createTeamKey()),
		]) {
			await spoil();
			await work(ann);
			await look(async ({ store }, own) => {
				const [{ closed }] = await own.closedVaults();
				expect(closed).toBeDefined();
				grants.set('member:ann', { ...good });
				org.touch();
				await expect(
					store.deleteVault(id, [], closed!.stamp)
				).rejects.toMatchObject({ code: 'changed' });
			});
			expect(vaultOf().name).not.toBeNull();
		}
	});
});

describe('a new vault', () => {
	it('is there for its maker alone, with a proof and a key accepted at once', async () => {
		await onPage(ben, async (page) => {
			const own = await view();
			const make = own.startVault(org.id);
			const { id: made } = await make('Neu');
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

	it('gets one other id if the first is taken, and no third one', async () => {
		await onPage(ben, async () => {
			const own = await view();
			const { intercept } = ben.server;
			const sent: string[] = [];
			let left = 1;
			ben.server.intercept = (call) => {
				if (call.method !== 'POST' || !call.path.endsWith('/vaults'))
					return intercept(call);
				sent.push((call.body as { id: string }).id);
				// Else a test without a limit would never end
				return left-- > 0 || (left > -9 && isTaken)
					? Response.json({ code: 'EX' }, { status: 409 })
					: intercept(call);
			};
			let isTaken = false;
			const { id: made } = await own.startVault(org.id)('Neu');
			expect(sent).toHaveLength(2);
			expect(made).toBe(sent[1]);
			isTaken = true;
			left = 1;
			await expect(own.startVault(org.id)('Neu')).rejects.toMatchObject({
				code: 'EX',
			});
			expect(new Set(sent).size).toBe(4);
		});
	});

	it('says which name it has if it cannot get the other one', async () => {
		await onPage(ben, async (page) => {
			const make = (await view()).startVault(org.id);
			const { intercept } = ben.server;
			ben.server.intercept = (call) => {
				const answer = intercept(call);
				return call.method === 'POST' && call.path.endsWith('/vaults')
					? new Response(null, { status: 503 })
					: answer;
			};
			await expect(make('Alt')).rejects.toThrow();
			ben.server.intercept = intercept;
			const [made] = [...org.vaults.keys()].filter((one) => one !== id);
			setRight(org, made, 'ben', 'read');
			await page.store.load();
			expect(await make('Neu')).toEqual({ id: made, name: 'Alt' });
			setRight(org, made, 'ben', 'manage');
			expect(await make('Neu')).toEqual({ id: made, name: 'Neu' });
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
			const { id: made } = await own.startVault(org.id)('Neu');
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

	describe('again', () => {
		const to = { type: 'team' as const, id: 'T' };
		const teamKeyNow = () => {
			const { keyId, publicKey } = org.teams.get('T')!.key!;
			return { keyId, publicKey };
		};
		const failSecond = (person: Person) => {
			const { intercept } = person.server;
			let isGone = false;
			person.server.intercept = (call) => {
				isGone ||= call.method === 'DELETE';
				return isGone &&
					call.method === 'POST' &&
					call.path.endsWith('/grants')
					? new Response(null, { status: 503 })
					: intercept(call);
			};
			return () => (person.server.intercept = intercept);
		};
		beforeEach(async () => {
			await addTeam('T', ann, [ben]);
			await work(ann);
			await confirm(ann);
			await work(ben);
			await onPage(ann, async () =>
				(await view()).share(id, to, 'manage', teamKeyNow())
			);
		});

		it('takes nothing from a team over which alone the user manages', async () => {
			setRight(org, id, 'ben');
			await work(ben);
			await onPage(ben, async () => {
				const own = await view();
				await expect(
					own.share(id, to, 'manage', teamKeyNow())
				).rejects.toMatchObject({ code: 'onlyWay' });
			});
			expect(vaultOf().grants.has('team:T')).toBe(true);
			await work(ben);
			expect(await shown(ben)).toEqual([['Team', 'In Team']]);
		});

		it('nor from the user', async () => {
			setRight(org, id, 'ben', 'manage');
			vaultOf().grants.delete('team:T');
			await work(ben);
			await onPage(ben, async () => {
				const own = await view();
				await own.members(org.id);
				await expect(
					own.share(id, member('ben'), 'manage', keyOf('ben'))
				).rejects.toMatchObject({ code: 'onlyWay' });
			});
			expect(vaultOf().grants.has('member:ben')).toBe(true);
		});

		it.each([
			[503, undefined, 'maybeGone'],
			[409, 'O-LM', 'O-LM'],
		])(
			'says if it is not known whether the access is gone: %i',
			async (status, refusal, code) => {
				await onPage(ann, async () => {
					const own = await view();
					const { intercept } = ann.server;
					ann.server.intercept = (call) => {
						if (call.method !== 'DELETE') return intercept(call);
						if (!refusal) intercept(call);
						return Response.json({ code: refusal }, { status });
					};
					const again = () =>
						own.share(id, to, 'manage', teamKeyNow());
					await expect(again()).rejects.toMatchObject({ code });
					ann.server.intercept = intercept;
					await again();
					expect(vaultOf().grants.has('team:T')).toBe(true);
				});
			}
		);

		it('says it if the access is gone, and the next try gives it', async () => {
			await onPage(ann, async () => {
				const own = await view();
				await own.members(org.id);
				const targets = [
					[to, teamKeyNow()],
					[member('ben'), keyOf('ben')],
				] as const;
				for (const [one, key] of targets) {
					const name = `${one.type}:${one.type === 'team' ? 'T' : 'ben'}`;
					const goOn = failSecond(ann);
					await expect(
						own.share(id, one, 'write', key)
					).rejects.toMatchObject({ code: 'notGiven' });
					expect(vaultOf().grants.has(name)).toBe(false);
					goOn();
					await own.share(id, one, 'write', key);
					expect(vaultOf().grants.get(name)).toMatchObject({
						right: 'write',
					});
				}
			});
		});
	});

	it('is not for a vault which was private until now', async () => {
		await onPage(ben, async ({ store }) => {
			const own = store.ownVaults.value[0].id;
			await store.createVault('Later');
			await store.deleteVault(own);
			const { runSync } = await import('../utils/syncRunner');
			await runSync();
			const grants = {
				'member:ann': 'manage',
				'member:ben': 'manage',
			} as const;
			await plantVault('Planted', ann, grants, undefined, own);
			org.touch();
			const org1 = await view();
			await runSync();
			await store.load();
			await org1.members(org.id);
			for (const change of [
				() => org1.share(own, member('cem'), 'read', keyOf('cem')),
				() => org1.changeRight(own, member('ann'), 'read'),
				() => org1.takeAway(own, member('ann')),
			])
				await expect(change()).rejects.toMatchObject({ code: 'right' });
			vaultOf(own).grants.delete('member:ann');
			expect((await org1.onlyMine()).ids).toEqual([]);
		});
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

	it('is remembered without a key accepted before, or it says so', async () => {
		await onPage(ann, async () => {
			const own = await view();
			await browser.storage.local.remove(VAULT_KEYS);
			expect(await own.takeAway(id, member('ben'))).toBe(true);
			expect(await own.withdrawnFrom(id)).toEqual([
				`member:${org.memberId('ben')}`,
			]);
		});
		await work(ann);
		setGrant('ben');
		closeVault(org, id, 'ann');
		vaultOf().grants.delete('org');
		await work(ann);
		await onPage(ann, async () => {
			const own = await view();
			await browser.storage.local.remove(VAULT_KEYS);
			expect(await own.takeAway(id, member('ben'))).toBe(false);
			expect(vaultOf().grants.has('member:ben')).toBe(false);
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

	describe('from a team', () => {
		const to = { type: 'team' as const, id: 'T' };
		const teamKeyNow = () => {
			const { keyId, publicKey } = org.teams.get('T')!.key!;
			return { keyId, publicKey };
		};
		beforeEach(async () => {
			await addTeam('T', ann, [ben]);
			await work(ann);
			await confirm(ann);
			await work(ben);
			await onPage(ann, async () =>
				(await view()).share(id, to, 'read', teamKeyNow())
			);
			await work(ann);
			expect(await stale(ann)).toEqual([]);
		});
		const staleTeam = () => {
			org.teams.get('T')!.key!.stale = true;
			org.touch();
		};
		// The server names the team again, and somebody new in it
		const takenAndNamed = async () => {
			const kept = vaultOf().grants.get('team:T')!;
			await onPage(ann, async () => (await view()).takeAway(id, to));
			await work(ann);
			vaultOf().grants.set('team:T', kept);
			org.teams.get('T')!.members.add('cem');
			staleTeam();
			return kept;
		};

		it.each(['share', 'takeAway'] as const)(
			'keeps the vault from the next key of the team, until %s',
			async (way) => {
				const kept = await takenAndNamed();
				await work(ann);
				expect(org.teams.get('T')!.key!.keyId).toBe(1);
				expect(vaultOf().grants.get('team:T')).toEqual(kept);
				const waiting = await stale(ann);
				expect(waiting).toMatchObject([
					{ kind: 'team', id: 'T', reason: 'withdrawn', ids: [id] },
				]);
				expect(hintOf(waiting!, id)).toMatchObject({
					...{ kind: 'team', id: 'T', reason: 'withdrawn' },
				});
				await onPage(ann, async () => {
					const own = await view();
					if (way === 'share') {
						await own.share(id, to, 'write', teamKeyNow());
						expect(vaultOf().grants.get('team:T')).toEqual({
							...{ ...kept, right: 'write' },
						});
					} else await own.takeAway(id, to);
				});
				await work(ann);
				expect(org.teams.get('T')!.key!.keyId).toBe(2);
				expect(await stale(ann)).toEqual([]);
			}
		);

		it('counts for a renewal of the team which has begun before it', async () => {
			await onPage(ann, async () => {
				const own = await view();
				const { useSync } = await import('./useSync');
				const { intercept } = ann.server;
				ann.server.intercept = (call) =>
					call.method === 'DELETE'
						? new Response(null, { status: 503 })
						: intercept(call);
				ann.server.after = async ({ method, path }) => {
					if (method !== 'GET' || !path.endsWith('/keys/renew'))
						return;
					ann.server.after = async () => {};
					await own.takeAway(id, to).catch(() => {});
				};
				staleTeam();
				await useSync().refresh();
				await vi.waitFor(() =>
					expect(useSync().stale.value).toMatchObject([
						{ kind: 'team', reason: 'withdrawn' },
					])
				);
				expect(org.teams.get('T')!.key!.keyId).toBe(1);
			});
		});

		it('counts until the new key of the team is sent', async () => {
			await onPage(ann, async () => {
				const own = await view();
				const { useSync } = await import('./useSync');
				const { subtle } = crypto;
				const make = subtle.generateKey.bind(subtle);
				ann.server.after = async ({ method, path }) => {
					if (method !== 'GET' || !path.endsWith('/keys/renew'))
						return;
					ann.server.after = async () => {};
					// Of the team: made only after the first look
					vi.spyOn(subtle, 'generateKey').mockImplementationOnce(
						(async (...args: Parameters<typeof make>) => {
							const { intercept } = ann.server;
							ann.server.intercept = (call) =>
								call.method === 'DELETE'
									? new Response(null, { status: 503 })
									: intercept(call);
							await own.takeAway(id, to).catch(() => {});
							return make(...args);
						}) as never
					);
				};
				staleTeam();
				await useSync().refresh();
				await vi.waitFor(() =>
					expect(useSync().stale.value).toMatchObject([
						{ kind: 'team', reason: 'withdrawn' },
					])
				);
				expect(org.teams.get('T')!.key!.keyId).toBe(1);
			});
		});

		it.each(['reads it over the team', 'does not see it'])(
			'is forgotten by a click if the user cannot manage the vault: %s',
			async (_) => {
				const isSeen = _.startsWith('reads');
				setRight(org, id, 'ben', 'manage');
				await work(ben);
				const other = await plantVault('Other', ann, {
					'member:ann': 'manage',
				});
				await addTeam('U', ann, [ben]);
				await work(ann);
				await onPage(ann, async () => {
					const own = await view();
					const { keyId, publicKey } = org.teams.get('U')!.key!;
					const last = { type: 'team' as const, id: 'U' };
					await own.share(id, last, 'read', { keyId, publicKey });
					await own.share(other, to, 'read', teamKeyNow());
					for (const [vault, one] of [
						[id, to],
						[id, last],
						[other, to],
					] as const)
						await own.takeAway(vault, one);
				});
				await work(ann);
				await work(ben);
				// Properly, by somebody else who manages it
				await onPage(ben, async () =>
					(await view()).share(id, to, 'read', teamKeyNow())
				);
				setRight(org, id, 'ann');
				vaultOf().grants.delete('org');
				if (!isSeen) {
					const { members, wraps } = org.teams.get('T')!;
					members.delete('ann');
					wraps.delete('ann');
				}
				staleTeam();
				markStale();
				await work(ann);
				const before = org.teams.get('T')!.key!.keyId;
				const waiting = (await stale(ann))!;
				expect(waiting).toContainEqual(
					expect.objectContaining({
						...{ kind: 'team', id: 'T', reason: 'withdrawn' },
						ids: [id],
					})
				);
				expect(hintOf(waiting, id)).toMatchObject({ kind: 'team' });
				await onPage(ann, async (page) => {
					expect(names(page).includes('Team')).toBe(isSeen);
					const own = await view();
					for (const change of [
						() => own.takeAway(id, to),
						() => own.share(id, to, 'read', teamKeyNow()),
					])
						await expect(change()).rejects.toThrow();
					const count = org.writes.length;
					await own.allowTeam(org.id, id, 'T');
					expect(org.writes.length).toBe(count);
					expect(await own.withdrawnFrom(other)).toEqual(['team:T']);
					const known = await readKnown(ann.opened, org.id);
					if (!known || typeof known === 'string') throw new Error();
					expect(known.anchors.now.get(id)!.withdrawn).toEqual([
						'team:U',
					]);
				});
				await work(ann);
				expect(org.teams.get('T')!.key!.keyId).toBe(before + 1);
				await work(ben);
				// Ben has not compared the key of the organisation until now
				await confirm(ben);
				expect(vaultOf().version).toBeGreaterThan(1);
				expect(vaultOf().stale).toBe(false);
			}
		);

		it('stops nothing while the server does what it is told', async () => {
			for (const isStaleFirst of [true, false]) {
				if (isStaleFirst) staleTeam();
				await onPage(ann, async () => (await view()).takeAway(id, to));
				if (!isStaleFirst) staleTeam();
				await work(ann);
				expect(await stale(ann)).toEqual([]);
				await onPage(ann, async () =>
					(await view()).share(id, to, 'read', teamKeyNow())
				);
				staleTeam();
				markStale();
				await work(ann);
				expect(await stale(ann)).toEqual([]);
			}
			expect(org.teams.get('T')!.key!.keyId).toBe(5);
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

it('nothing is said of vaults for which the others could not be read', async () => {
	await onPage(ann, async () => {
		const own = await view();
		const { intercept } = ann.server;
		ann.server.intercept = (call) =>
			call.path.endsWith('/members')
				? new Response(null, { status: 503 })
				: intercept(call);
		expect(await own.onlyMine()).toEqual({ ids: [], isAll: false });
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
