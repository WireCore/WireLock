// What an owner or admin sets for the whole organisation, and its log
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { hashOrgKey, readAccess } from '@wirelock/core';
import { closePages } from '../test/pages';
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
import type { StaleKey } from '../utils/renew';
import type { LogEvent } from '../utils/orgs';
import { abandoned, readLog } from '../utils/orgSettings';

let org: OrgServer;
let ann: Person;
let ben: Person;
let id: string;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	({ org, ann, ben, id } = await team());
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

it('gives the organisation another name, and deletes it once it is empty', async () => {
	await onPage(ann, async () => {
		const own = await view();
		await own.rename(org.id, 'New name');
		await vi.waitFor(() => expect(own.org.value?.name).toBe('New name'));
		await expect(own.removeOrg(org.id)).rejects.toMatchObject({
			code: 'O-VE',
		});
		org.vaults.clear();
		await own.removeOrg(org.id);
		await vi.waitFor(() => expect(own.orgs.value).toEqual([]));
	});
});

it('switches what admins see, both rules at once if the other one needs it', async () => {
	await onPage(ann, async () => {
		const own = await view();
		org.recovery = true;
		const { useSync } = await import('./useSync');
		await useSync().refresh();
		await vi.waitFor(() => expect(own.org.value?.recovery).toBe(true));
		const sent = () =>
			ann.server.calls.filter((c) => c.path.endsWith('/policy'));
		await own.setSeeAll(org.id, false);
		expect(sent().at(-1)?.body).toEqual({
			...{ adminsSeeAll: false, recovery: false },
		});
		await vi.waitFor(() => expect(own.org.value?.adminsSeeAll).toBe(false));
		org.recovery = false;
		await own.setSeeAll(org.id, true);
		expect(sent().at(-1)?.body).toEqual({ adminsSeeAll: true });
	});
});

describe('a provisioner', () => {
	it('is made for the key which the organisation has by now', async () => {
		const text = await onPage(ann, async () => {
			const own = await view();
			// Renewed meanwhile, on the other device of ann
			org.orgKey!.stale = true;
			await expect(own.makeProvisioner(org.id)).rejects.toMatchObject({
				code: 'R-ORD',
			});
			await vi.waitFor(() =>
				expect(own.org.value?.orgKey?.keyId).toBe(2)
			);
			return own.makeProvisioner(org.id);
		});
		const { orgKeyHash } = await readAccess(text);
		const { publicKey } = org.orgKey!;
		expect(orgKeyHash).toBe(await hashOrgKey(org.id, publicKey));
	});

	it('is in no list of people, and is not one who could help', async () => {
		await onPage(ann, async () => {
			const own = await view();
			await org.setUp(await own.makeProvisioner(org.id));
			const names = async () =>
				(await own.members(org.id)).map(({ name }) => name);
			expect(await names()).toEqual(['ann', 'ben']);
			expect(await own.everyone(org.id)).toHaveLength(3);
			expect(await own.lonely()).toMatchObject([{ isSure: true }]);
			// Nobody is left but ann
			org.vaults.clear();
			org.leave('ben');
			expect(await own.lonely()).toEqual([]);
		});
	});

	it.each(['an admin', 'in a team', 'with a grant'])(
		'is no way to hide a person: %s',
		async (what) => {
			await addTeam('team', ann, []);
			const member = org.members.get('ben')!;
			member.service = true;
			org.vaults.get(id)!.grants.delete('member:ben');
			if (what === 'an admin') member.role = 'admin';
			if (what === 'in a team') org.teams.get('team')!.members.add('ben');
			await work(ann);
			await onPage(ann, async () => {
				const own = await view();
				const isShown = async () =>
					(await own.members(org.id)).some(
						(one) => one.id === member.id
					);
				if (what === 'with a grant') {
					expect(await isShown()).toBe(false);
					const { from, wrap } = org.vaults
						.get(id)!
						.grants.get('member:ann')!;
					org.vaults.get(id)!.grants.set('member:ben', {
						from,
						wrap,
						right: 'read',
					});
					const { people } = await own.sharedWith(id);
					expect(people.map((one) => one.id)).toContain(member.id);
					return;
				}
				expect(await isShown()).toBe(true);
				// It counts like a person, too
				expect(await own.lonely()).toMatchObject([{ isSure: true }]);
			});
		}
	);

	it('is gone after a removal whose answer was lost', async () => {
		await onPage(ann, async () => {
			const own = await view();
			await org.setUp(await own.makeProvisioner(org.id));
			expect(await own.provisioner(org.id)).toMatchObject({
				...{ expiresAt: null, hasKey: false },
			});
			ann.server.after = ({ method }) => {
				if (method === 'DELETE') throw new TypeError('Failed to fetch');
			};
			await expect(own.removeProvisioner(org.id)).rejects.toThrow();
			ann.server.after = () => {};
			await own.removeProvisioner(org.id);
			expect(await own.provisioner(org.id)).toBeNull();
		});
	});
});

describe('a key which nobody holds any more', () => {
	const one = (kind: StaleKey['kind'], more = {}): StaleKey => ({
		...{ org: 'o', kind, id: kind === 'org' ? 'o' : 'T', since: 0 },
		...{ reason: 'right', ...more },
	});
	const DAY = 24 * 60 * 60_000;
	const of = (over = {}) =>
		({ id: 'o', role: 'admin', orgKey: { own: null }, ...over }) as never;

	it('is offered to be replaced only after a day, and to admins', () => {
		const stale = [one('org'), one('team')];
		const none = { org: false, teams: [] };
		expect(abandoned(of(), stale, [], DAY - 1)).toEqual(none);
		expect(abandoned(of(), stale, [], DAY)).toEqual({
			...{ org: true, teams: ['T'] },
		});
		const other = [
			one('org', { org: 'x' }),
			one('team', { reason: 'order' }),
		];
		expect(abandoned(of(), other, [], DAY)).toEqual(none);
		expect(abandoned(of({ role: 'member' }), stale, [], DAY)).toEqual(none);
		// Not while the server says that somebody has it
		const teams = [{ id: 'T', own: null, org: { from: 'a', wrap: 'b' } }];
		expect(abandoned(of({ teams }), stale, [], DAY).teams).toEqual([]);
	});

	it('is offered at once if the server has none though there was one', () => {
		const gone = [{ org: 'o', reason: 'changed' as const }];
		const of0 = of({ orgKey: null });
		expect(abandoned(of0, [], gone, 1).org).toBe(true);
		expect(abandoned(of0, [], [], 1).org).toBe(false);
		// Two different ones are no reason to make a third
		expect(abandoned(of(), [], gone, 1).org).toBe(false);
	});

	it('of the organisation gets a successor by a click, and others are asked', async () => {
		const cem = await Person.create('cem', org);
		org.join('cem', 'admin');
		for (const person of [cem, ann, cem]) await work(person);
		expect(org.orgKey!.wraps.has('cem')).toBe(false);
		// A reset took the only one who had it out
		org.orgKey!.wraps.clear();
		org.orgKey!.stale = true;
		org.touch();
		await onPage(ann, async () => {
			const own = await view();
			await own.replaceOrgKey(org.id);
			expect(org.orgKey).toMatchObject({ keyId: 2, stale: false });
			await vi.waitFor(async () =>
				expect((await own.look(org.id))?.org).toMatchObject({
					isCompared: true,
				})
			);
		});
		await work(ann);
		expect((await warnings(ann)).filter((w) => !w.member)).toEqual([]);
		// The vault goes to the organisation again
		expect(org.vaults.get(id)!.grants.has('org')).toBe(true);
		await work(cem);
		expect(await warnings(cem)).toMatchObject([
			{ reason: 'changed', key: { keyId: 2 } },
		]);
	});

	it('of the organisation gets a successor if the server has none any more', async () => {
		await work(ann);
		org.orgKey = null;
		org.touch();
		await onPage(ann, async () => {
			const own = await view();
			await (await import('./useSync')).useSync().refresh();
			await vi.waitFor(() =>
				expect(own.warnings.value).toMatchObject([
					{ reason: 'changed' },
				])
			);
			await own.replaceOrgKey(org.id);
			expect(org.orgKey).toMatchObject({ keyId: 1, stale: false });
			await vi.waitFor(async () =>
				expect((await own.look(org.id))?.org).toMatchObject({
					isCompared: true,
				})
			);
		});
		await work(ann);
		expect((await warnings(ann)).filter((w) => !w.member)).toEqual([]);
	});

	it('is not replaced while somebody has it', async () => {
		await onPage(ann, async () => {
			const own = await view();
			await expect(own.replaceOrgKey(org.id)).rejects.toMatchObject({
				code: 'O-KE',
			});
			expect(org.orgKey!.keyId).toBe(1);
		});
		await work(ann);
		expect(await warnings(ann)).toEqual([]);
	});

	it('of a team gets a successor, and the vaults have to be shared again', async () => {
		await addTeam('T', ann, [ben]);
		await work(ann);
		await confirm(ann);
		await work(ben);
		const found = org.teams.get('T')!;
		found.wraps.clear();
		found.key!.stale = true;
		org.touch();
		await onPage(ann, async () => {
			const own = await view();
			await own.replaceTeamKey(org.id, 'T');
			expect(found.key).toMatchObject({ keyId: 2, stale: false });
			expect([...found.wraps.keys()].sort()).toEqual(['ann', 'org']);
			await vi.waitFor(async () =>
				expect(await own.openTeams(org.id)).toEqual(['T'])
			);
		});
		await work(ann);
		await work(ben);
		expect(found.wraps.has('ben')).toBe(true);
		expect(await shown(ben)).toEqual([['Team', 'In Team']]);
	});
});

describe('the log', () => {
	const event = (n: number, more = {}): LogEvent => ({
		...{ id: n, at: new Date(n * 1000).toISOString(), actorId: 'a' },
		...{ action: 'entry.create', data: {}, ...more },
	});
	// 250 events in pages of 100, the newest first
	const all = Array.from({ length: 250 }, (_, i) => event(250 - i));
	const pageOf = (list: LogEvent[]) =>
		vi.fn(async (before?: number) =>
			list.filter(({ id }) => id < (before ?? Infinity)).slice(0, 100)
		);

	it('is read page by page, as far as the user wants', async () => {
		const read = pageOf(all);
		const first = await readLog(read, { matches: () => true });
		expect(first.events).toHaveLength(100);
		expect(first.next).toBe(151);
		const last = await readLog(read, { matches: () => true, before: 51 });
		expect(last.events).toHaveLength(50);
		expect(last.next).toBeUndefined();
	});

	it('goes on while hardly anything fits, but not for ever', async () => {
		const read = pageOf(all);
		const found = await readLog(read, { matches: ({ id }) => id <= 3 });
		expect(found).toMatchObject({
			events: [{ id: 3 }, { id: 2 }, { id: 1 }],
		});
		expect(read).toHaveBeenCalledTimes(3);
		const many = pageOf(
			Array.from({ length: 5000 }, (_, i) => event(5000 - i))
		);
		const none = await readLog(many, { matches: () => false });
		expect(many).toHaveBeenCalledTimes(10);
		expect(none).toEqual({ events: [], next: 4001 });
	});

	it('ends at the chosen time, and with a server which repeats itself', async () => {
		const read = pageOf(all);
		const since = await readLog(read, {
			...{ matches: () => true, from: 200_000 },
		});
		expect(since.events.at(-1)?.id).toBe(200);
		expect(since.next).toBeUndefined();
		const same = vi.fn(async () => all.slice(0, 100));
		const once = await readLog(same, { matches: () => true, before: 151 });
		expect(once).toEqual({ events: [], next: undefined });
	});

	it('comes from the server as it is, and nothing else counts as one', async () => {
		await onPage(ann, async () => {
			const own = await view();
			org.log.push(event(2, { data: { vaultId: id } }), event(1));
			expect(await own.audit(org.id)).toHaveLength(2);
			org.log.push({ id: '3', action: '<b>x</b>' });
			await expect(own.audit(org.id)).rejects.toThrow();
		});
	});
});
