// Somebody has lost the master password and the recovery key, and an admin gives the
// access back
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	createAccount,
	createMembershipKey,
	createOrgKey,
	createTeamKey,
	createVault,
	fingerprint,
	openRecovery,
	releaseMembershipKey,
	sealPins,
	type Pins,
} from '@wirelock/core';
import type { SealedKeys } from '@wirelock/client';
import {
	NEW_PASSWORD,
	PASSWORD,
	bookmark,
	closePages,
	openPage,
	state,
	type Page,
} from '../test/pages';
import { idOf, type OrgServer, type Person } from '../test/orgServer';
import { confirm, onPage, shown, team, warnings, work } from '../test/orgSteps';
import { keepNull } from '../test/storage';
import { acceptOwn, type OrgWarning } from '../utils/orgKeys';
import type { RecoveryRequest } from '../utils/orgs';
import { openOrg } from '../utils/orgVaults';
import {
	createReplicaStore,
	nextItem,
	oldKeysItem,
	readPending,
} from '../utils/serverArea';
import type { OldQuestion } from '../utils/recovery';
import { readOrgs } from '../utils/sharedKeys';
import { runSync, statusItem } from '../utils/syncRunner';

let org: OrgServer;
let ann: Person;
let ben: Person;
beforeEach(async () => {
	fakeBrowser.reset();
	keepNull();
	({ org, ann, ben } = await team());
	org.recovery = true;
	org.touch();
	await work(ben);
	await confirm(ben);
	await work(ann);
	expect(org.members.get('ben')!.recovery).toBeTruthy();
});
afterEach(() => {
	closePages();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const helpOf = async () => {
	const { useRecovery } = await import('./useRecovery');
	const help = useRecovery();
	await help.start();
	return help;
};
type Help = Awaited<ReturnType<typeof helpOf>>;
const viewOf = async () => {
	const { useOrg } = await import('./useOrg');
	const own = useOrg();
	await own.start();
	return own;
};

// A page which is still locked
const locked = <T>(
	person: Person,
	task: (page: Page, help: Help) => Promise<T>
) =>
	person.on(async () => {
		const page = await openPage();
		const help = await helpOf();
		try {
			return await task(page, help);
		} finally {
			await page.auth.lock();
			closePages();
		}
	});
// The key is written down, and only then something is sent. Returns it.
const askAs = (person: Person, password = NEW_PASSWORD) =>
	locked(person, async (_, help) => {
		const { next, recoveryKey } = await help.make(password);
		expect(await help.send(next, [org.id])).toEqual(new Map());
		return { recoveryKey, next };
	});

const listed = () =>
	onPage(ann, async () => (await viewOf()).recoveries(org.id));
const release = (request: RecoveryRequest) =>
	onPage(ann, async () => (await viewOf()).release(org.id, request));
async function released() {
	const asked = await askAs(ben);
	const [request] = await listed();
	await release(request);
	return asked;
}

// Where another device has made the new access, its fingerprint is compared first
const enter = (page: Page, password: string) =>
	page.auth.unlock(password).catch((error: { publicKey?: string }) => {
		if (!error.publicKey) throw error;
		const { publicKey } = error;
		return page.auth.unlock(password, { publicKey, isMine: true });
	});

// Unlocked with the new password, and everything has settled
const opened = <T>(
	person: Person,
	task: (page: Page, help: Help) => Promise<T>,
	password = NEW_PASSWORD
) =>
	locked(person, async (page, help) => {
		await runSync();
		expect(await enter(page, password)).toBe(true);
		await state(page, 'open');
		const { userKey, accountId } = page.auth;
		Object.assign(person, {
			opened: { userKey: userKey.value, accountId: accountId.value },
		});
		await page.store.load();
		return task(page, help);
	});
const inTeam = [['Team', 'In Team']];
// Yes to exactly what was shown
const yes = (question: unknown) => [
	{ ...(question as OldQuestion), isMine: true },
];
const vaultOf = (person: Person) =>
	[...person.server.data.data.vaults.values()].find((v) => v.key !== null)!;

it('gives nothing back to somebody whom the server marks as a service', async () => {
	await askAs(ben);
	const [request] = await listed();
	org.members.get('ben')!.service = true;
	await expect(release(request)).rejects.toMatchObject({ code: 'NF' });
});

describe('the whole way', () => {
	it('gives the shared vaults back, and the private ones with the old password', async () => {
		await onPage(ben, async (page) => {
			await page.add(bookmark(idOf('mine')));
			await page.add(bookmark(idOf('old')));
			await page.store.moveToTrash(idOf('old'));
		});
		await work(ben);
		const { next } = await askAs(ben);
		const [request] = await listed();
		expect(request.publicKey).toBe(next.record.publicKey);
		await release(request);
		expect(await listed()).toEqual([]);
		await opened(ben, async (page) => {
			await vi.waitFor(() =>
				expect(page.store.lockedVaults.value).toHaveLength(1)
			);
			// Neither shown as damaged, nor as something which can be deleted
			const [locked] = page.store.lockedVaults.value;
			expect(
				page.store.items.value.filter((i) => i.vaultId === locked)
			).toEqual([]);
			await page.store.emptyTrash();
			expect(await readPending()).toEqual({});
		});
		await work(ben);
		expect(await warnings(ben)).toEqual([]);
		expect(await shown(ben)).toEqual(inTeam);
		const { key } = org.members.get('ben')!;
		expect(key).not.toHaveProperty('from');
		await opened(ben, async (page, help) => {
			expect(await help.restore('wrong')).toBe('wrong');
			expect(await help.restore(PASSWORD)).toBe('done');
			await vi.waitFor(async () => {
				await page.store.load();
				expect(page.store.lockedVaults.value).toEqual([]);
			});
			expect(page.store.items.value).toHaveLength(2);
			expect(page.store.trash.value).toHaveLength(1);
		});
		expect(vaultOf(ben).sealed).toBeUndefined();
		expect(ben.server.data.data.keys).not.toHaveProperty('sealed');
	});

	it('works on a device which is new', async () => {
		await askAs(ben);
		const [request] = await listed();
		await release(request);
		const other = ben.otherDevice();
		await opened(other, async (_, help) => {
			// The old password hands over the private vaults: first the comparison
			expect(help.isTrusted.value).toBe(false);
			await expect(help.restore(PASSWORD)).rejects.toMatchObject({
				code: 'notCompared',
			});
			expect(vaultOf(ben).sealed).toBe(1);
			await help.trust(other.opened.userKey.publicKey);
			// This device has never had the old key, and only the person knows whose it is
			const stored = await browser.storage.local.get(null);
			const { publicKey } = ben.server.data.data.keys!.sealed![0].record;
			const vaults = [{ name: 'Of ben', size: 0, titles: [] }];
			const question = await help.restore(PASSWORD);
			expect(question).toMatchObject({ publicKey, vaults });
			const no = [{ publicKey, isMine: false, seen: [] }];
			expect(await help.restore(PASSWORD, no)).toBe('refused');
			expect(await browser.storage.local.get(null)).toEqual(stored);
			expect(vaultOf(ben).sealed).toBe(1);
			expect(await help.restore(PASSWORD, yes(question))).toBe('done');
		});
		await work(other);
		// First sight is all there is: somebody has to say where the key comes from
		const { publicKey } = org.orgKey!;
		const [warning] = await warnings(other);
		expect(warning).toMatchObject({
			reason: 'released',
			key: { publicKey },
		});
		expect(org.members.get('ben')!.key!.from).toBe(publicKey);
		const evil = { ...warning.key!, publicKey: request.publicKey };
		await opened(other, async () => {
			const own = await viewOf();
			expect(await own.keysOf(warning)).toMatchObject({
				shown: await fingerprint(publicKey),
			});
			await expect(
				own.accept({ ...warning, key: evil })
			).rejects.toMatchObject({ code: 'changed' });
			await own.accept(warning);
		});
		await work(other);
		expect(org.members.get('ben')!.key).not.toHaveProperty('from');
		expect(await shown(other)).toEqual(inTeam);
	});

	// The sync alone tells a device of an organisation. Only the pass over the keys after it
	// remembers whose key that is, and it can be cut off in between.
	it.each([
		{ what: 'has remembered', hasLooked: true, reasons: [] },
		{ what: 'has only synced', hasLooked: false, reasons: ['released'] },
	])(
		'asks on a device which $what the key of the organisation: $reasons',
		async ({ hasLooked, reasons }) => {
			const other = ben.otherDevice();
			if (hasLooked) await work(other);
			else await other.on(() => runSync());
			await released();
			// Its session is over
			await other.on(async () => {
				const { signIn } = await import('../test/server');
				await signIn(other.server);
			});
			await opened(other, async () => {});
			await work(other);
			await work(other);
			const [warning, ...more] = await warnings(other);
			expect(more).toEqual([]);
			expect(warning ? [warning.reason] : []).toEqual(reasons);
			if (warning) {
				// It is the right key all the same, and a yes ends the question
				expect(warning.key!.publicKey).toBe(org.orgKey!.publicKey);
				await opened(other, async () =>
					(await viewOf()).accept(warning)
				);
				await work(other);
			}
			expect(await warnings(other)).toEqual([]);
			expect(await shown(other)).toEqual(inTeam);
		}
	);

	it('leaves the old password in use until the approval, and takes it back', async () => {
		await askAs(ben);
		await onPage(ben, async () => {
			const help = await helpOf();
			expect(help.alarm.value).toMatchObject({
				isOwn: true,
				orgs: [org.name],
			});
			await help.stop();
			await vi.waitFor(() => expect(help.alarm.value).toBeUndefined());
			expect(await nextItem.getValue()).toBeNull();
		});
		expect(await listed()).toEqual([]);
	});
});

describe('a lost answer or a closed window', () => {
	const lose = (person: Person, end: string, method: string) => {
		person.server.after = (call) => {
			if (!call.path.endsWith(end) || call.method !== method) return;
			person.server.after = () => {};
			throw new TypeError('Failed to fetch');
		};
	};

	it.each([
		['the new record', 'PUT', '/keys/me/next'],
		['the request', 'POST', '/recovery-requests'],
	])('at %s: the next try goes on with the same', async (_, method, end) => {
		lose(ben, end, method);
		await locked(ben, async (page, help) => {
			const { next } = await help.make(NEW_PASSWORD);
			await expect(help.send(next, [org.id])).rejects.toThrow();
			closePages();
			// Another window: what the server has of it is shown, or it can be sent
			const other = await openPage();
			const again = await helpOf();
			await runSync();
			const isAsked = method === 'POST';
			await vi.waitFor(() =>
				expect(again.asked.value).toMatchObject(
					isAsked ? [{ org: org.id, state: 'waiting' }] : []
				)
			);
			expect(again.isMade.value).toBe(true);
			expect(await again.print()).toBe(
				await fingerprint(next.record.publicKey)
			);
			if (!isAsked) await again.again(org.id);
			expect(other.app.state.value).toBe('locked');
		});
		expect(org.desk.requests).toHaveLength(1);
		const [request] = await listed();
		await release(request);
		await opened(ben, async () => {});
	});

	it('before anything is sent leaves nothing behind', async () => {
		await locked(ben, async (_, help) => {
			await help.make(NEW_PASSWORD);
			expect(await nextItem.getValue()).toBeNull();
		});
		expect(org.desk.nexts.size).toBe(0);
	});

	it('at the approval: the list has it no more, and the person gets in', async () => {
		await askAs(ben);
		const [request] = await listed();
		lose(ann, '/approve', 'POST');
		await expect(release(request)).rejects.toThrow();
		expect(await listed()).toEqual([]);
		await opened(ben, async () => {});
		await work(ben);
		expect(await shown(ben)).toEqual(inTeam);
	});

	it('at the membership key and at the old access: nothing is half done', async () => {
		await released();
		lose(ben, '/membership-key/mine', 'PUT');
		await opened(ben, async () => {});
		await work(ben);
		expect(await shown(ben)).toEqual(inTeam);
		lose(ben, '/keys/me/restore', 'POST');
		await opened(ben, async (page, help) => {
			expect(await help.restore(PASSWORD)).toBe('here');
			await runSync();
			await vi.waitFor(async () => {
				await page.store.load();
				expect(page.store.lockedVaults.value).toEqual([]);
			});
			// The old record goes here too, once the new key has opened everything
			await vi.waitFor(async () =>
				expect(await help.restore(PASSWORD)).toBe('missing')
			);
		});
	});
});

describe('what happens to a request', () => {
	const stateAfter = async (change: () => unknown) => {
		await askAs(ben);
		await change();
		org.touch();
		return locked(ben, async (_, help) => {
			await runSync();
			await vi.waitFor(() =>
				expect(help.asked.value[0]?.state).not.toBe('waiting')
			);
			return help.asked.value[0].state;
		});
	};
	const deny = () =>
		onPage(ann, async () => {
			const own = await viewOf();
			const [{ id }] = await own.recoveries(org.id);
			await own.deny(id);
		});

	it('is told: denied, and the same key can ask again', async () => {
		expect(await stateAfter(deny)).toBe('denied');
		await locked(ben, async (_, help) => {
			await help.again(org.id);
			expect(help.asked.value).toMatchObject([{ state: 'waiting' }]);
		});
		const [request] = await listed();
		await release(request);
		await opened(ben, async () => {});
	});

	it('is told: switched off, over, or out of the organisation', async () => {
		expect(
			await stateAfter(() =>
				onPage(ann, async () =>
					(await viewOf()).setRecovery(org.id, false)
				)
			)
		).toBe('off');
	});

	it('is told: over after 7 days', async () => {
		const now = Date.now();
		expect(
			await stateAfter(() => {
				org.desk.expire('ben');
				vi.spyOn(Date, 'now').mockReturnValue(now + 8 * 86_400_000);
			})
		).toBe('expired');
	});

	it('is not offered where the own key was never stored for it, but that is said', async () => {
		delete org.members.get('ben')!.recovery;
		org.touch();
		await locked(ben, async (_, help) => {
			await runSync();
			await vi.waitFor(() =>
				expect(help.unable.value).toMatchObject([{ id: org.id }])
			);
			expect(help.helpers.value).toEqual([]);
			expect(help.hasWay.value).toBe(true);
		});
	});

	it('is told if nobody can approve it', async () => {
		org.orgKey!.wraps.delete('ann');
		await locked(ben, async (_, help) => {
			const { next } = await help.make(NEW_PASSWORD);
			const failed = await help.send(next, [org.id]);
			expect(failed.get(org.id)).toMatchObject({ code: 'RC-NH' });
			expect(help.asked.value).toEqual([]);
		});
	});

	it('is withdrawn without the old key, and does not alarm this device then', async () => {
		await askAs(ben);
		await locked(ben, async (_, help) => {
			await help.withdraw();
			expect(help.asked.value).toEqual([]);
			expect(help.way.value).toBe('own');
		});
		expect(org.desk.requests).toEqual([]);
	});
});

describe('another device', () => {
	it('warns, and stops it', async () => {
		const other = ben.otherDevice();
		await work(other);
		await askAs(ben);
		await onPage(other, async () => {
			await runSync();
			const help = await helpOf();
			await vi.waitFor(() =>
				expect(help.alarm.value).toMatchObject({
					isOwn: false,
					orgs: [org.name],
				})
			);
			expect(help.way.value).toBe('foreign');
			// Nothing which somebody could read out as that of this device
			expect(await help.print()).toBeNull();
			await help.stop();
			await vi.waitFor(() => expect(help.alarm.value).toBeUndefined());
		});
		expect(org.desk.requests).toEqual([]);
		expect(org.desk.nexts.size).toBe(0);
	});

	it('goes on after the approval, with what was not sent', async () => {
		const other = ben.otherDevice();
		await work(other);
		await askAs(ben);
		const [request] = await listed();
		await release(request);
		// Its session is over
		await onPage(other, (page) => page.add(bookmark(idOf('later'))));
		await other.on(async () => {
			const { signIn } = await import('../test/server');
			await signIn(other.server);
			await runSync();
			expect((await statusItem.getValue()).keys).toBe('recovered');
			expect(Object.keys(await readPending())).toHaveLength(1);
		});
		// The old password still opens what is here
		await onPage(other, async (page) =>
			expect(await page.list()).toHaveLength(2)
		);
		await opened(other, async (page, help) => {
			await vi.waitFor(() =>
				expect(page.store.lockedVaults.value).toHaveLength(1)
			);
			await runSync();
			expect(Object.keys(await readPending())).toHaveLength(1);
			expect(await help.restore(PASSWORD)).toBe('done');
			// As the background does soon
			await vi.waitFor(async () => {
				await runSync();
				expect(await readPending()).toEqual({});
			});
		});
		expect(other.server.data.data.items.has(idOf('later'))).toBe(true);
	});
});

describe('a server which lies', () => {
	it('names another new record: nothing of it counts, and no fingerprint shows it', async () => {
		const { next } = await askAs(ben);
		const { record } = await createAccount('evil password', 2);
		Object.assign(org.desk.nexts.get('ben')!, { record });
		await locked(ben, async (_, help) => {
			await runSync();
			await vi.waitFor(() => expect(help.way.value).toBe('foreign'));
			expect(await help.print()).toBe(
				await fingerprint(next.record.publicKey)
			);
		});
	});

	it('has made up the approval: the new password opens nothing, the old one still does', async () => {
		await onPage(ben, (page) => page.add(bookmark(idOf('mine'))));
		const { record } = await createAccount('evil password', 2);
		const { data } = ben.server.data;
		const before = data.keys!.record;
		await askAs(ben);
		Object.assign(data.keys!, {
			record,
			revision: 9,
			sealed: [{ keyId: 1, record: before }],
		});
		org.desk.expire('ben');
		await locked(ben, async (page, help) => {
			await runSync();
			await vi.waitFor(() => expect(help.way.value).toBe('released'));
			expect(help.isOwnRelease.value).toBe(false);
			expect(await page.auth.unlock(NEW_PASSWORD)).toBe(false);
		});
		await onPage(ben, async (page) =>
			expect(await page.list()).toHaveLength(2)
		);
	});

	it('says "released" without a key: nothing changes', async () => {
		await askAs(ben);
		org.desk.expire('ben');
		await locked(ben, async (page, help) => {
			await runSync();
			await vi.waitFor(() =>
				expect(help.asked.value[0].state).toBe('denied')
			);
			expect(await page.auth.unlock(NEW_PASSWORD)).toBe(false);
			expect(await page.auth.unlock(PASSWORD)).toBe(true);
		});
	});

	// The server makes a membership key and an org key, and knows both. `pins`: it has
	// stored some with it
	async function forge(
		keyId: number,
		pins = true,
		own?: Awaited<ReturnType<typeof createTeamKey>>
	) {
		const { key } = org.members.get('ben')!;
		const evil = await createOrgKey();
		own ??= await createTeamKey();
		const about = ['user-ben', org.id] as const;
		Object.assign(key!, {
			...{ keyId, from: evil.publicKey, publicKey: own.publicKey },
			wrap: await releaseMembershipKey(
				...([...about, keyId, own, evil] as const),
				ben.server.data.data.keys!.record.publicKey
			),
		});
		const pin = { keyId: 1, publicKey: evil.publicKey, confirmed: true };
		org.members.get('ben')!.pins = await sealPins(
			...about,
			pins ? { org: pin as Pins[string] } : {},
			own
		);
		org.touch();
		org.writes.length = 0;
		const { publicKey } = own;
		return {
			released: {
				...{ org: org.id, reason: 'released' as const },
				key: { keyId, publicKey: evil.publicKey },
			},
			own: {
				org: org.id,
				reason: 'own' as const,
				key: { keyId, publicKey },
			},
			pair: own,
		};
	}
	const take = (warning: OrgWarning) =>
		opened(ben, async () => (await viewOf()).accept(warning));
	const ownKey = async () =>
		(await ben.on(readOrgs)).states.get(org.id)!.own!.publicKey;
	const expectNothingTaken = async (before: string) => {
		expect(org.writes).toEqual([]);
		expect(await ownKey()).toBe(before);
	};

	it.each([
		{ what: 'the same number', add: 0 },
		{ what: 'a higher number', add: 1 },
		{ what: 'no pins', add: 0, pins: false },
	])(
		'names the unknown org key first which has sealed the own key, with $what',
		async ({ add, pins }) => {
			await released();
			await opened(ben, async () => {});
			const before = await ownKey();
			const { keyId } = org.members.get('ben')!.key!;
			const made = await forge(keyId + add, pins);
			await work(ben);
			expect(await warnings(ben)).toEqual([made.released]);
			// The other question was never shown
			await expect(take(made.own)).rejects.toMatchObject({
				code: 'changed',
			});
			await take(made.released);
			await expectNothingTaken(before);
			await work(ben);
			// A later one is what an admin gives after a recovery
			if (add) return;
			expect(await warnings(ben)).toEqual([made.own]);
			await expectNothingTaken(before);
			await take(made.own);
			await work(ben);
			expect(
				(await warnings(ben)).filter(({ reason }) =>
					['released', 'own', 'pins'].includes(reason)
				)
			).toEqual([]);
		}
	);

	it('takes nothing if another org key has sealed the own one by the time of the click', async () => {
		await released();
		await opened(ben, async () => {});
		const before = await ownKey();
		const { keyId } = org.members.get('ben')!.key!;
		const first = await forge(keyId);
		await work(ben);
		await take(first.released);
		await work(ben);
		expect(await warnings(ben)).toEqual([first.own]);

		// The same key from another org key, which no pass has compared yet
		const other = await forge(keyId, true, first.pair);
		await ben.on(() => runSync());
		await expect(
			ben.on(() => acceptOwn(ben.opened, first.own, first.own.key))
		).rejects.toMatchObject({ code: 'changed' });
		await expectNothingTaken(before);
		await work(ben);
		expect(await warnings(ben)).toEqual([other.released]);
	});

	it('does not ask again if another device renews the key before this one has sealed it itself', async () => {
		await released();
		await opened(ben, async () => {});
		const made = await forge(org.members.get('ben')!.key!.keyId);
		await work(ben);
		await take(made.released);
		await work(ben);
		const { intercept } = ben.server;
		ben.server.intercept = (call) =>
			call.path.endsWith('/membership-key/mine')
				? new Response('{}', { status: 503 })
				: intercept(call);
		await take(made.own);
		expect(await ownKey()).toBe(made.pair.publicKey);
		ben.server.intercept = intercept;

		const other = ben.otherDevice();
		await opened(other, async () => {});
		await work(other);
		expect(await warnings(other)).toContainEqual(made.released);
		await opened(other, async () => (await viewOf()).accept(made.released));
		await work(other);
		org.members.get('ben')!.key!.stale = true;
		org.touch();
		await work(other);
		const { key } = org.members.get('ben')!;
		expect(key).toMatchObject({ keyId: made.own.key.keyId + 1 });

		await work(ben);
		expect(
			(await warnings(ben)).filter(({ reason }) =>
				['released', 'own', 'pins'].includes(reason)
			)
		).toEqual([]);
		expect(await ownKey()).toBe(key!.publicKey);
	});

	it('sends what was written before the key was sealed again and all keys renewed elsewhere', async () => {
		await released();
		const { intercept } = ben.server;
		ben.server.intercept = (call) =>
			call.path.endsWith('/membership-key/mine') ||
			call.path.endsWith('/changes')
				? new Response('{}', { status: 503 })
				: intercept(call);
		const late = idOf('late');
		await opened(ben, async ({ store }) => {
			await vi.waitFor(async () => {
				await runSync();
				await store.load();
				expect(store.vaults.value.map((v) => v.name)).toContain('Team');
			});
			const team = store.vaults.value.find((v) => v.name === 'Team')!;
			await store.save({ ...bookmark(late), vaultId: team.id });
		});
		ben.server.intercept = intercept;

		const other = ben.otherDevice();
		await opened(other, async () => {});
		await work(other);
		for (const warning of await warnings(other))
			await opened(other, async () => (await viewOf()).accept(warning));
		await work(other);
		org.members.get('ben')!.key!.stale = true;
		org.touch();
		await work(other);
		expect(org.members.get('ben')!.key!.keyId).toBe(2);
		const [vault] = org.vaults.values();
		vault.stale = true;
		org.touch();
		await work(ann);
		expect(vault.stale).toBe(false);

		await work(ben);
		await work(ben);
		expect(await warnings(ben)).toEqual([]);
		expect(await ben.on(readPending)).toEqual({});
		await work(ann);
		expect((await shown(ann))[0]).toHaveLength(3);
	});

	it.each([
		{ who: 'another device', isOther: true },
		{ who: 'this device', isOther: false },
	])(
		'asks nothing about vaults when $who renews the key after a recovery',
		async ({ isOther }) => {
			await released();
			await opened(ben, async () => {});
			await work(ben);
			const by = isOther ? ben.otherDevice() : ben;
			if (isOther) {
				await opened(by, async () => {});
				await work(by);
				for (const w of await warnings(by))
					await opened(by, async () => (await viewOf()).accept(w));
				await work(by);
			}
			org.members.get('ben')!.key!.stale = true;
			org.touch();
			await work(by);
			const [vault] = org.vaults.values();
			vault.stale = true;
			org.touch();
			await work(ann);
			await work(ben);
			expect(vault.version).toBe(2);
			expect(await warnings(ben)).toEqual([]);
			expect(await shown(ben)).toEqual(inTeam);
		}
	);
	const swapped = async () => {
		const { record } = await createAccount('evil password', 1);
		return { keyId: 1, record };
	};

	it('swaps or leaves out the old record: the device which had it goes on', async () => {
		await released();
		await opened(ben, async () => {});
		const { data } = ben.server.data;
		const twice: SealedKeys[] = [await swapped(), await swapped()];
		for (const sealed of [twice, undefined]) {
			Object.assign(data.keys!, {
				sealed,
				revision: data.keys!.revision + 1,
			});
			await opened(ben, async () => {});
		}
		await opened(ben, async (page, help) => {
			await help.restore(PASSWORD);
			await vi.waitFor(() =>
				expect(
					page.store.vaults.value.map(({ name }) => name)
				).toContain('Of ben')
			);
		});
	});

	it('swaps the old record on a new device: that one waits for the real one', async () => {
		await released();
		const { data } = ben.server.data;
		const real = data.keys!.sealed!;
		const other = ben.otherDevice();
		const name = (sealed: SealedKeys[]) =>
			Object.assign(data.keys!, {
				sealed,
				revision: data.keys!.revision + 1,
			});
		name([await swapped()]);
		await opened(other, async (page, help) => {
			await help.trust(other.opened.userKey.publicKey);
			expect(await help.restore(PASSWORD)).toBe('wrong');
			expect(page.store.lockedVaults.value).toHaveLength(1);
		});
		name(real);
		await opened(other, async (_, help) => {
			const question = await help.restore(PASSWORD);
			const { publicKey } = real[0].record;
			expect(question).toMatchObject({ publicKey });
			expect(await help.restore(PASSWORD, yes(question))).toBe('done');
		});
	});

	// What it can seal itself: the login password opens it
	const planted = async (keyId: number) => {
		const { data } = ben.server.data;
		const { accountId } = data.keys!;
		const evil = await createAccount('login password', keyId, accountId);
		const { id, record } = await createVault(
			...([accountId, evil.userKey, 'Private'] as const)
		);
		const [first] = [...data.vaults.values()].filter((v) => v.key !== null);
		data.vaults.set(id, {
			...{ ...first, ...record, id, seq: 1, epoch: idOf('epoch-evil') },
			sealed: keyId,
		});
		Object.assign(data.keys!, {
			sealed: [
				...(data.keys!.sealed ?? []),
				{ keyId, record: evil.record },
			],
			revision: data.keys!.revision + 1,
		});
		return { id, evil };
	};

	it.each([
		['above the one in use', 7],
		['of the one which was in use here', 1],
	])(
		'names an old record which the login password opens, with a number %s: it counts for nothing',
		async (_, keyId) => {
			await released();
			await opened(ben, async (_, help) => {
				expect(await help.restore(PASSWORD)).toBe('done');
				await vi.waitFor(async () =>
					expect(await help.restore(PASSWORD)).toBe('missing')
				);
			});
			const { id } = await planted(keyId);
			await opened(ben, async (page, help) => {
				await runSync();
				expect(await help.restore('login password')).toBe('wrong');
				expect(page.store.lockedVaults.value).toEqual([id]);
			});
			expect(ben.server.data.data.vaults.get(id)!.sealed).toBe(keyId);
		}
	);

	it('names an old record on a new device: nothing is sealed before the person has seen what it opens', async () => {
		await released();
		const { evil, id } = await planted(1);
		await opened(ben.otherDevice(), async (page, help) => {
			await help.trust(page.auth.userKey.value!.publicKey);
			const { publicKey } = evil.record;
			expect(await help.restore('login password')).toMatchObject({
				publicKey,
				vaults: [{ name: 'Private', size: 0, titles: [] }],
			});
			expect(await oldKeysItem.getValue()).toBeNull();
		});
		expect(ben.server.data.data.vaults.get(id)!.sealed).toBe(1);
	});

	it('names a vault whose name does not open: that is shown, too', async () => {
		await released();
		const { id } = await planted(1);
		const vault = ben.server.data.data.vaults.get(id)!;
		vault.name = `${vault.name!.slice(0, -8)}AAAAAAAA`;
		await opened(ben.otherDevice(), async (page, help) => {
			await help.trust(page.auth.userKey.value!.publicKey);
			expect(await help.restore('login password')).toMatchObject({
				vaults: [{ name: '', size: 0, titles: [] }],
			});
		});
		expect(vault.sealed).toBe(1);
	});

	it('names an old record which opens only a membership key: that is not taken over', async () => {
		await released();
		const { data } = ben.server.data;
		const { accountId } = data.keys!;
		const evil = await createAccount('login password', 1, accountId);
		data.keys!.sealed = [{ keyId: 1, record: evil.record }];
		const key = await createMembershipKey('user-ben', org.id, evil.userKey);
		org.members.get('ben')!.key = {
			...key.record,
			...{ userKeyId: 1, stale: false },
		};
		org.touch();
		await opened(ben.otherDevice(), async (page, help) => {
			await help.trust(page.auth.userKey.value!.publicKey);
			expect(await help.restore('login password')).toBe('nothing');
			expect(await oldKeysItem.getValue()).toBeNull();
		});
		expect(org.members.get('ben')!.key!.userKeyId).toBe(1);
	});

	it('says that nothing is sealed to the old key any more: the old password still opens the vault', async () => {
		await released();
		await opened(ben, async () => {});
		const { data } = ben.server.data;
		const vault = vaultOf(ben);
		delete vault.sealed;
		vault.seq++;
		delete data.keys!.sealed;
		data.keys!.revision++;
		await opened(ben, async (page, help) => {
			await runSync();
			await page.store.load();
			expect(page.store.lockedVaults.value).toHaveLength(1);
			expect(await help.restore(PASSWORD)).toBe('here');
			await vi.waitFor(() =>
				expect(
					page.store.vaults.value.map(({ name }) => name)
				).toContain('Of ben')
			);
		});
	});

	it('drops the own old record only once the new key has opened everything, whatever is marked', async () => {
		await released();
		await opened(ben, async () => {});
		await work(ben);
		const { id } = vaultOf(ben);
		delete vaultOf(ben).sealed;
		await ben.on(async () => {
			const { local } = browser.storage;
			const name = `srv:wl1:vault:${id}`;
			const { sealed, ...vault } = Reflect.get(
				await local.get(name),
				name
			) as { sealed?: number };
			expect(sealed).toBe(1);
			await local.set({ [name]: vault });
		});
		await opened(ben, async () => {
			await runSync();
			await new Promise((done) => setTimeout(done, 300));
			const { sealed } = await createReplicaStore().read();
			expect(sealed).toMatchObject([{ keyId: 1, own: true }]);
		});
	});

	it('gives a wrap back which nothing opens: the old key and its record stay', async () => {
		await released();
		await opened(ben, async () => {});
		const { intercept } = ben.server;
		ben.server.intercept = (call) => {
			const { path } = call;
			if (!path.endsWith('/keys/me/restore')) return intercept(call);
			const vault = vaultOf(ben);
			delete vault.sealed;
			Object.assign(vault, {
				key: `${vault.key!.slice(0, -8)}AAAAAAAA`,
				seq: vault.seq + 1,
			});
			const { keys } = ben.server.data.data;
			delete keys!.sealed;
			return new Response(JSON.stringify({ revision: ++keys!.revision }));
		};
		await opened(ben, async (_, help) =>
			expect(await help.restore(PASSWORD)).toBe('here')
		);
		await opened(ben, async (page) => {
			await runSync();
			await page.store.load();
			expect(page.store.vaults.value).toMatchObject([
				{ name: 'Of ben' },
				{ name: 'Team' },
			]);
			expect(await oldKeysItem.getValue()).toHaveLength(1);
			const { sealed } = await createReplicaStore().read();
			expect(sealed).toMatchObject([{ keyId: 1, own: true }]);
		});
	});

	// The same wrap in each case, so it is still sealed to the old key
	describe.each([
		['drops the mark', undefined, false],
		['names another number', 5, false],
		['marks a wrap which has no mark here with another number', 5, true],
	])('%s', (_, number, isUnmarked) => {
		const lie = async (isVault: boolean) => {
			const { data } = ben.server.data;
			const vault = vaultOf(ben);
			const { key } = org.members.get('ben')!;
			if (isVault) {
				delete vault?.sealed;
				Object.assign(vault, { ...(number && { sealed: number }) });
				vault.seq++;
			} else {
				delete key!.userKeyId;
				Object.assign(key!, number && { userKeyId: number });
				org.touch();
			}
			delete data.keys!.sealed;
			data.keys!.revision++;
			if (isUnmarked)
				await ben.on(async () => {
					const store = createReplicaStore();
					await store.apply(({ records, orgs }) => ({
						records: new Map(
							[...records].flatMap(([name, record]) => {
								if (!record?.sealed) return [];
								const next = { ...record };
								delete next.sealed;
								return [[name, next] as const];
							})
						),
						orgs: orgs.map((one) => {
							const key = { ...one.key! };
							delete key.userKeyId;
							return { ...one, key };
						}),
					}));
				});
		};
		const settled = async () => {
			for (let n = 0; n < 2; n++)
				await opened(ben, async () => {
					await runSync();
					await new Promise((done) => setTimeout(done, 200));
				});
		};
		const expectOwn = () =>
			ben.on(async () =>
				expect(
					(await createReplicaStore().read()).sealed
				).toContainEqual(
					expect.objectContaining({ keyId: 1, own: true })
				)
			);
		const refuse = () => {
			const { intercept } = ben.server;
			ben.server.intercept = (call) =>
				call.path.endsWith('/keys/me/restore')
					? new Response('{"code":"R-SET"}', { status: 409 })
					: intercept(call);
		};

		it('of a vault: neither the own record nor the old key goes', async () => {
			await released();
			await opened(ben, async () => {});
			await work(ben);
			await lie(true);
			await settled();
			await expectOwn();
			refuse();
			await opened(ben, async (_, help) => {
				await help.restore(PASSWORD);
			});
			await settled();
			await expectOwn();
			await ben.on(async () =>
				expect(await oldKeysItem.getValue()).toHaveLength(1)
			);
		});

		it('of a vault which the old key has opened: it stays open', async () => {
			await released();
			refuse();
			await opened(ben, async (_, help) =>
				expect(await help.restore(PASSWORD)).toBe('here')
			);
			await lie(true);
			await settled();
			await expectOwn();
			await opened(ben, async (page) => {
				expect(await oldKeysItem.getValue()).toHaveLength(1);
				if (isUnmarked) return;
				expect(
					page.store.vaults.value.map(({ name }) => name)
				).toContain('Of ben');
			});
		});

		it('of a membership key: neither the own record nor the old key goes', async () => {
			const { wrap, keyId, publicKey } = org.members.get('ben')!.key!;
			await released();
			org.members.get('ben')!.key = {
				...{ keyId, publicKey, wrap, userKeyId: 1, stale: false },
			};
			org.touch();
			// Only the membership key hangs on it
			const vault = vaultOf(ben);
			const { seq, revision } = vault;
			delete vault.sealed;
			Object.assign(vault, {
				...{ key: null, name: null },
				...{ seq: seq + 1, revision: revision + 1 },
			});
			refuse();
			await opened(ben, async () => {});
			await opened(ben, async (_, help) =>
				expect(await help.restore(PASSWORD)).toBe('here')
			);
			await lie(false);
			await settled();
			await expectOwn();
			await ben.on(async () =>
				expect(await oldKeysItem.getValue()).toHaveLength(1)
			);
		});
	});

	describe('marks once what the key in use opens, and corrects itself', () => {
		const falsely = async (mark: (isWrong: boolean) => void) => {
			await work(ben);
			await ben.on(() => runSync());
			for (const isWrong of [true, false]) {
				mark(isWrong);
				await ben.on(() => runSync());
			}
		};

		it('a vault: it opens again, and nothing is sent', async () => {
			await falsely((isWrong) => {
				const vault = vaultOf(ben);
				if (isWrong) vault.sealed = 5;
				else delete vault.sealed;
				vault.seq++;
			});
			const { key, revision } = vaultOf(ben);
			await opened(
				ben,
				async (page, help) => {
					await vi.waitFor(async () => {
						await page.store.load();
						expect(page.store.lockedVaults.value).toEqual([]);
						expect(help.missing.value).toEqual([]);
					});
					expect(await readPending()).toEqual({});
				},
				PASSWORD
			);
			expect(vaultOf(ben)).toMatchObject({ key, revision });
		});

		it('a membership key: its vaults open again', async () => {
			await falsely((isWrong) => {
				const { key } = org.members.get('ben')!;
				if (isWrong) key!.userKeyId = 5;
				else delete key!.userKeyId;
				org.touch();
			});
			org.writes.length = 0;
			await opened(
				ben,
				async () => {
					await vi.waitFor(async () => {
						const { orgs } = await createReplicaStore().read();
						expect(orgs[0].key).not.toHaveProperty('userKeyId');
					});
				},
				PASSWORD
			);
			await work(ben);
			expect(await warnings(ben)).toEqual([]);
			expect(await shown(ben)).toEqual(inTeam);
			expect(org.writes).toEqual([]);
		});
	});

	it('adds a vault after the answer: that one is shown first, too', async () => {
		const { accountId } = ben.server.data.data.keys!;
		const { userKey } = ben.opened;
		await released();
		const { data } = ben.server.data;
		const { id: first } = vaultOf(ben);
		const add = async (name: string) => {
			const made = await createVault(accountId, userKey, name);
			data.vaults.set(made.id, {
				...{ ...vaultOf(ben), ...made.record, id: made.id, seq: 1 },
				...{ epoch: idOf(`epoch-${name}`), sealed: 1 },
			});
			return made.id;
		};
		const { intercept } = ben.server;
		let count = 0;
		let isRefused = false;
		ben.server.intercept = (call) => {
			if (!call.path.endsWith('/keys/me/restore')) return intercept(call);
			count++;
			return isRefused
				? new Response('{"code":"R-SET"}', { status: 409 })
				: intercept(call);
		};
		const other = ben.otherDevice();
		await opened(other, async (page, help) => {
			await help.trust(page.auth.userKey.value!.publicKey);
			const question = await help.restore(PASSWORD);
			const second = await add('Second');
			const again = await help.restore(PASSWORD, yes(question));
			expect(again).toMatchObject({
				vaults: [{ name: 'Of ben' }, { name: 'Second' }],
			});
			expect(count).toBe(0);
			for (const id of [first, second])
				expect(data.vaults.get(id)!.sealed).toBe(1);
			isRefused = true;
			expect(await help.restore(PASSWORD, yes(again))).toBe('here');
		});
		isRefused = false;
		const third = await add('Third');
		count = 0;
		// Nor does the background do it
		await opened(other, async (_, help) => {
			await runSync();
			await new Promise((done) => setTimeout(done, 300));
			expect(count).toBe(0);
			expect(data.vaults.get(third)!.sealed).toBe(1);
			await vi.waitFor(() =>
				expect(help.missing.value.length).toBeGreaterThan(0)
			);
			const question = await help.restore(PASSWORD);
			expect(question).toMatchObject({
				vaults: [{}, {}, { name: 'Third' }],
			});
			expect(await help.restore(PASSWORD, yes(question))).toBe('done');
		});
		expect(data.vaults.get(third)!.sealed).toBeUndefined();
	});

	it('hangs another membership key on the old one: a yes to the vaults does not take it', async () => {
		await released();
		const other = ben.otherDevice();
		await opened(other, async (page, help) =>
			help.trust(page.auth.userKey.value!.publicKey)
		);
		await work(other);
		const [warning] = await warnings(other);
		await opened(other, async () => (await viewOf()).accept(warning));
		await work(other);
		expect(await shown(other)).toEqual(inTeam);
		const { evil } = await planted(1);
		ben.server.data.data.keys!.sealed = [{ keyId: 1, record: evil.record }];
		const key = await createMembershipKey('user-ben', org.id, evil.userKey);
		org.members.get('ben')!.key = {
			...key.record,
			...{ userKeyId: 1, stale: false },
		};
		org.touch();
		await opened(other, async (_, help) => {
			await runSync();
			const question = await help.restore('login password');
			expect(question).toMatchObject({ vaults: [{ name: 'Private' }] });
			expect(await help.restore('login password', yes(question))).toBe(
				'here'
			);
		});
		expect(org.members.get('ben')!.key!.userKeyId).toBe(1);
	});

	it('names an account which the login password opens: nothing is taken before the comparison', async () => {
		await onPage(ben, (page) => page.add(bookmark(idOf('mine'))));
		const { data } = ben.server.data;
		const { accountId, record: before } = data.keys!;
		const evil = await createAccount('login password', 2, accountId);
		Object.assign(data.keys!, {
			...{ record: evil.record, revision: 9 },
			sealed: [{ keyId: 1, record: before }],
		});
		for (const vault of data.vaults.values()) vault.sealed = 1;
		await locked(ben, async (page) => {
			await runSync();
			const stored = await browser.storage.local.get(null);
			await expect(
				page.auth.unlock('login password')
			).rejects.toMatchObject({ publicKey: evil.record.publicKey });
			expect(page.app.state.value).toBe('locked');
			expect(await browser.storage.local.get(null)).toEqual(stored);
			// Another one than the one which was shown
			const other = { publicKey: before.publicKey, isMine: true };
			await expect(
				page.auth.unlock('login password', other)
			).rejects.toMatchObject({ publicKey: evil.record.publicKey });
			const { publicKey } = evil.record;
			const notMine = { publicKey, isMine: false };
			expect(await page.auth.unlock('login password', notMine)).toBe(
				false
			);
			expect(await page.auth.unlock(PASSWORD, notMine)).toBe(true);
		});
	});

	it('changes the wraps of the record of this device: its own one is taken', async () => {
		await released();
		const { data } = ben.server.data;
		const { record } = data.keys!;
		const evil = await createAccount('login password', 2);
		data.keys!.record = { ...record, password: evil.record.password };
		await locked(ben, async (page) => {
			await runSync();
			expect(await page.auth.unlock('login password')).toBe(false);
			expect(await page.auth.unlock(NEW_PASSWORD)).toBe(true);
			expect(page.auth.userKey.value!.publicKey).toBe(record.publicKey);
		});
	});

	it('passes a membership key of its own off as an old one: the old password does not make it that of the person', async () => {
		const { key } = org.members.get('ben')!;
		await released();
		await opened(ben, async () => {});
		await work(ben);
		const evilOrg = await createMembershipKey(
			...(['u', 'o', ann.opened.userKey] as const)
		);
		const evil = await createMembershipKey(
			...(['user-ben', org.id, ann.opened.userKey] as const)
		);
		const keyId = key!.keyId + 1;
		const [old] = ben.server.data.data.keys!.sealed!;
		org.members.get('ben')!.key = {
			...{ keyId, publicKey: evil.key.publicKey, stale: false },
			wrap: await releaseMembershipKey(
				...(['user-ben', org.id, keyId, evil.key] as const),
				...([evilOrg.key, old.record.publicKey] as const)
			),
			...{ from: evilOrg.key.publicKey, userKeyId: 1 },
		};
		org.touch();
		org.writes.length = 0;
		await opened(ben, async (page, help) => {
			expect(await help.restore(PASSWORD)).toBe('here');
			// The private vaults open all the same
			await vi.waitFor(() =>
				expect(
					page.store.vaults.value.map(({ name }) => name)
				).toContain('Of ben')
			);
		});
		await work(ben);
		expect(org.members.get('ben')!.key!.from).toBe(evilOrg.key.publicKey);
		expect((await warnings(ben)).map(({ reason }) => reason)).toEqual([
			'released',
		]);
		const count = org.vaults.size;
		await opened(ben, async () => {
			await expect(
				(await viewOf()).startVault(org.id)('New')
			).rejects.toMatchObject({ code: 'closed' });
		});
		expect(org.vaults.size).toBe(count);
	});
});

describe('the old access on this device', () => {
	const names = (page: Page) =>
		page.store.vaults.value.map(({ name }) => name);
	const titles = (page: Page) =>
		page.store.items.value.flatMap((i) => ('title' in i ? [i.title] : []));
	beforeEach(async () => {
		await onPage(ben, (page) => page.add(bookmark(idOf('mine'))));
		await work(ben);
		await released();
		await opened(ben, async () => {});
		await work(ben);
	});

	it('opens the private vaults without the server, only for reading', async () => {
		await opened(ben, async (page, help) => {
			const all = titles(page).length;
			ben.server.isDown = true;
			expect(await help.restore(PASSWORD)).toBe('here');
			await vi.waitFor(() => expect(names(page)).toContain('Of ben'));
			expect(titles(page).length).toBeGreaterThan(all);
			// Still to be handed over
			expect(page.store.lockedVaults.value).toHaveLength(1);
			expect(help.isOpenHere.value).toBe(true);
			const own = page.store.vaults.value.find(
				({ name }) => name === 'Of ben'
			)!;
			expect(own).toMatchObject({ right: 'read', sealed: true });
			const item = page.store.items.value.find(
				({ vaultId }) => vaultId === own.id
			)!;
			await expect(page.store.moveToTrash(item.id)).rejects.toMatchObject(
				{ code: 'sealed' }
			);
			await expect(
				page.store.renameVault(own.id, 'Other')
			).rejects.toMatchObject({ code: 'sealed' });
			const { useTransfer } = await import('./useTransfer');
			const { content, unreadable } = await useTransfer().backupContent();
			expect(unreadable).toBe(0);
			expect(content.vaults).toMatchObject([
				{ name: 'Of ben', items: [{ id: idOf('mine') }] },
			]);
		});
		// The key is there for the one of today only
		const [kept] = await ben.on(
			async () => (await oldKeysItem.getValue()) ?? []
		);
		expect(kept.sealed).toMatch(/^wl1\.x25519a/);
		ben.server.isDown = false;
		// The next sync hands them over by itself
		await opened(ben, async (page) => {
			await vi.waitFor(async () => {
				await page.store.load();
				expect(page.store.lockedVaults.value).toEqual([]);
				expect(await oldKeysItem.getValue()).toBeNull();
			});
			expect(titles(page).length).toBeGreaterThan(0);
		});
		expect(vaultOf(ben).sealed).toBeUndefined();
	});

	it('is tried once for each sync if the server never takes it', async () => {
		const { intercept } = ben.server;
		let count = 0;
		ben.server.intercept = (call) => {
			if (!call.path.endsWith('/keys/me/restore')) return intercept(call);
			count++;
			return new Response('{"code":"R-SET"}', { status: 409 });
		};
		await opened(ben, async (page, help) => {
			expect(await help.restore(PASSWORD)).toBe('here');
			await vi.waitFor(() => expect(names(page)).toContain('Of ben'));
		});
		const tried = count;
		await opened(ben, async (page) => {
			await vi.waitFor(() => expect(count).toBeGreaterThan(tried));
			await new Promise((done) => setTimeout(done, 300));
			expect(count - tried).toBeLessThan(4);
			expect(names(page)).toContain('Of ben');
		});
	});

	it('goes on with the others if one vault is damaged', async () => {
		const { data } = ben.server.data;
		const [first] = [...data.vaults.values()].filter((v) => v.key !== null);
		const id = idOf('damaged');
		const { key } = first;
		data.vaults.set(id, {
			...{ ...first, id, seq: 1, epoch: idOf('epoch-damaged') },
		});
		await opened(ben, async (page, help) => {
			await runSync();
			await help.restore(PASSWORD);
			await vi.waitFor(async () => {
				await page.store.load();
				expect(names(page)).toContain('Of ben');
				const own = page.store.vaults.value.find(
					({ name }) => name === 'Of ben'
				);
				expect(own).not.toHaveProperty('sealed');
			});
		});
		expect(data.vaults.get(first.id)!.sealed).toBeUndefined();
		// It opens with no key, and stays as it was
		expect(data.vaults.get(id)).toMatchObject({ key });
	});

	it('ends if the answer was lost and one vault is damaged', async () => {
		const { data } = ben.server.data;
		const [first] = [...data.vaults.values()].filter((v) => v.key !== null);
		const id = idOf('damaged');
		data.vaults.set(id, {
			...{ ...first, id, seq: 1, epoch: idOf('epoch-damaged') },
		});
		ben.server.after = (call) => {
			if (!call.path.endsWith('/keys/me/restore')) return;
			ben.server.after = () => {};
			throw new TypeError('Failed to fetch');
		};
		await opened(ben, async (page, help) => {
			await runSync();
			expect(await help.restore(PASSWORD)).toBe('here');
			expect(await help.restore(PASSWORD)).toBe('done');
			await vi.waitFor(async () => {
				await page.store.load();
				expect(page.store.lockedVaults.value).toEqual([]);
			});
			expect(names(page)).toContain('Of ben');
			// The damaged one opens with nothing, so the old key stays for it
			const { sealed } = await createReplicaStore().read();
			expect(sealed).toMatchObject([{ keyId: 1, own: true }]);
		});
	});

	it('shows up to five titles of a vault to a device which never had the key', async () => {
		const title = (n: number) => ({
			...bookmark(idOf(`t${n}`)),
			title: `Title ${n}`,
		});
		const { accountId, record } = ben.server.data.data.keys!;
		expect(accountId && record.keyId).toBe(2);
		await opened(ben, async (page, help) => {
			await help.restore(PASSWORD);
			await vi.waitFor(async () => {
				await page.store.load();
				expect(page.store.lockedVaults.value).toEqual([]);
			});
			for (let n = 0; n < 6; n++) await page.add(title(n));
			await page.store.moveToTrash(idOf('mine'));
			await page.store.moveToTrash(idOf('t0'));
		});
		await work(ben);
		const { next } = await askAs(ben, 'a third password');
		const [request] = await listed();
		await release(request);
		expect(next.record.keyId).toBe(3);
		await opened(
			ben.otherDevice(),
			async (page, help) => {
				await help.trust(page.auth.userKey.value!.publicKey);
				const question = (await help.restore(
					NEW_PASSWORD
				)) as OldQuestion;
				expect(question.vaults).toMatchObject([
					{ name: 'Of ben', size: 5 },
				]);
				expect([...question.vaults[0].titles].sort()).toEqual(
					[1, 2, 3, 4, 5].map((n) => `Title ${n}`)
				);
				const stored = JSON.stringify(
					await browser.storage.local.get(null)
				);
				expect(stored).not.toContain('Title');
			},
			'a third password'
		);
	});

	it('drops only its own record: those of the server go when that names them no more', async () => {
		await opened(ben, async (page, help) => {
			const { sealed } = await createReplicaStore().read();
			const own = sealed.find((one) => one.own)!;
			const other = { keyId: 5, record: own.record };
			await help.restore(PASSWORD);
			await vi.waitFor(async () => {
				await page.store.load();
				expect(page.store.lockedVaults.value).toEqual([]);
			});
			await createReplicaStore().apply(() => ({ sealed: [own, other] }));
			await runSync();
			await vi.waitFor(async () => {
				const { sealed } = await createReplicaStore().read();
				expect(sealed).toEqual([other]);
			});
		});
	});

	it('keeps the own old record if the server has the vault from a backup', async () => {
		const { key } = vaultOf(ben);
		await opened(ben, async (page, help) => {
			const before = await createReplicaStore().read();
			await help.restore(PASSWORD);
			await vi.waitFor(async () => {
				await page.store.load();
				expect(page.store.lockedVaults.value).toEqual([]);
				const { sealed } = await createReplicaStore().read();
				expect(sealed).toEqual([]);
			});
			const vault = vaultOf(ben);
			Object.assign(vault, { key, sealed: 1 });
			vault.seq++;
			vault.revision++;
			await createReplicaStore().apply(() => ({ sealed: before.sealed }));
			await runSync();
			await new Promise((done) => setTimeout(done, 300));
			// Open here, but not what the server has
			expect(names(page)).toContain('Of ben');
			const { sealed } = await createReplicaStore().read();
			expect(sealed).toMatchObject([{ keyId: 1, own: true }]);
		});
	});

	it('goes along to another place as soon as it is open', async () => {
		await opened(ben, async (page, help) => {
			const { useStorageMove } = await import('./useStorageMove');
			const { fromServer } = useStorageMove();
			await runSync();
			await expect(fromServer('local')).rejects.toMatchObject({
				code: 'sealed',
			});
			const { intercept } = ben.server;
			ben.server.intercept = (call) =>
				call.path.endsWith('/keys/me/restore')
					? new Response('{"code":"R-SET"}', { status: 409 })
					: intercept(call);
			expect(await help.restore(PASSWORD)).toBe('here');
			await fromServer('local');
			await vi.waitFor(async () => {
				await page.store.load();
				expect(names(page)).toEqual(['Of ben']);
			});
			expect(titles(page)).toHaveLength(1);
			await page.store.renameVault(
				page.store.vaults.value[0].id,
				'Mine again'
			);
		});
	});
});

// Both names stay until somebody chooses, however many syncs come
const expectBothNames = async (page: Page, id: string) => {
	const { openMerge } = await import('../utils/afterSync');
	for (let n = 0; n < 3; n++) {
		await runSync();
		await new Promise((done) => setTimeout(done, 200));
		const now = await createReplicaStore().read();
		const { userKey, accountId } = page.auth;
		const merge = await openMerge(now, `wl1:vault:${id}`, {
			...{ userKey: userKey.value!, accountId: accountId.value! },
		});
		expect(merge).toMatchObject({ mine: 'Here', theirs: 'There' });
	}
};
const renameOn = (page: Page, name: string) =>
	page.store.renameVault(vaultOf(ben).id, name);

describe('a vault which was renamed here and on the device with the recovery', () => {
	const third = 'a third password';
	it.each([
		['once', NEW_PASSWORD],
		['twice, and this device has missed the first time', third],
		['once, with a name from a restored backup', NEW_PASSWORD],
	])('keeps both names until somebody chooses: %s', async (how, last) => {
		const other = ben.otherDevice();
		await work(other);
		await onPage(ben, (page) => renameOn(page, 'Here'));
		// As `resealVault` leaves it: nobody knows the name from before
		if (how.includes('backup'))
			await ben.on(() =>
				createReplicaStore().apply((now) => {
					const key = `wl1:vault:${vaultOf(ben).id}`;
					const mark = { ...now.marks.get(key)!, base: null };
					return { marks: new Map([[key, mark]]) };
				})
			);
		const recoverOn = async (old: string, password: string) => {
			await askAs(other, password);
			const [request] = await listed();
			await release(request);
			await opened(
				other,
				async (page, help) => {
					expect(await help.restore(old)).toBe('done');
					await vi.waitFor(async () => {
						await page.store.load();
						expect(page.store.lockedVaults.value).toEqual([]);
					});
				},
				password
			);
		};
		await recoverOn(PASSWORD, NEW_PASSWORD);
		if (last === third) await recoverOn(NEW_PASSWORD, third);
		await opened(
			other,
			async (page) => {
				await renameOn(page, 'There');
				await runSync();
			},
			last
		);
		await ben.on(async () => {
			const { signIn } = await import('../test/server');
			await signIn(ben.server);
		});
		await opened(
			ben,
			(page) => expectBothNames(page, vaultOf(ben).id),
			last
		);
	});
});

// Recovered, opened and recovered again on another device: this one knows the first key only
describe('a device which has missed a recovery', () => {
	const third = 'a third password';
	const names = (page: Page) =>
		page.store.vaults.value.map(({ name }) => name);
	beforeEach(async () => {
		const other = ben.otherDevice();
		await work(other);
		await onPage(ben, (page) => page.add(bookmark(idOf('waits'))));
		const again = async (password: string) => {
			await askAs(other, password);
			const [request] = await listed();
			await release(request);
		};
		await again(NEW_PASSWORD);
		await opened(other, async (page, help) => {
			expect(await help.restore(PASSWORD)).toBe('done');
			await vi.waitFor(async () => {
				await page.store.load();
				expect(page.store.lockedVaults.value).toEqual([]);
			});
		});
		await again(third);
		await opened(other, async () => {}, third);
		expect(vaultOf(ben).sealed).toBe(2);
		await ben.on(async () => {
			const { signIn } = await import('../test/server');
			await signIn(ben.server);
		});
	});
	const isAllSent = async (page: Page) => {
		await vi.waitFor(async () => {
			await runSync();
			await page.store.load();
			expect(await readPending()).toEqual({});
			expect(page.store.lockedVaults.value).toEqual([]);
		});
		expect(names(page)).toContain('Of ben');
		expect(ben.server.data.data.items.has(idOf('waits'))).toBe(true);
		expect(vaultOf(ben).sealed).toBeUndefined();
	};

	it('opens everything with the password in between', async () => {
		await opened(
			ben,
			async (page, help) => {
				await runSync();
				const question = await help.restore(NEW_PASSWORD);
				expect(question).toMatchObject({
					vaults: [{ name: 'Of ben' }],
				});
				expect(await help.restore(NEW_PASSWORD, yes(question))).toBe(
					'done'
				);
				await isAllSent(page);
			},
			third
		);
	});

	it('does not call the first password enough, and takes the other one then', async () => {
		await opened(
			ben,
			async (page, help) => {
				await runSync();
				expect(await help.restore(PASSWORD)).toBe('more');
				await vi.waitFor(() => expect(names(page)).toContain('Of ben'));
				expect(page.store.lockedVaults.value).toHaveLength(1);
				expect(help.missing.value).toHaveLength(1);
				// The old access decides that, and no choice between two versions
				await new Promise((done) => setTimeout(done, 300));
				const stored = await browser.storage.local.get(null);
				expect(
					Object.keys(stored).filter((k) => k.includes('conflict'))
				).toEqual([]);
			},
			third
		);
		await opened(
			ben,
			async (page, help) => {
				await runSync();
				await vi.waitFor(() =>
					expect(help.missing.value).toHaveLength(1)
				);
				const { sealed } = await createReplicaStore().read();
				expect(sealed.map(({ keyId }) => keyId).sort()).toEqual([1, 2]);
				const question = await help.restore(NEW_PASSWORD);
				expect(question).toMatchObject({
					vaults: [{ name: 'Of ben' }],
				});
				expect(await help.restore(NEW_PASSWORD, yes(question))).toBe(
					'done'
				);
				await isAllSent(page);
				await vi.waitFor(() => expect(help.missing.value).toEqual([]));
			},
			third
		);
	});
});

describe('somebody who has forgotten the new password too', () => {
	it('starts over after the release', async () => {
		await released();
		const third = 'a third password';
		await locked(ben, async (_, help) => {
			await runSync();
			await vi.waitFor(() => expect(help.way.value).toBe('released'));
			const { next } = await help.make(third);
			expect(next.record.keyId).toBe(3);
			expect(await help.send(next, [org.id])).toEqual(new Map());
			await vi.waitFor(() => expect(help.way.value).toBe('own'));
			expect(help.asked.value).toMatchObject([{ state: 'waiting' }]);
		});
		const [request] = await listed();
		await release(request);
		await opened(ben, async () => {}, third);
		await work(ben);
		expect(await shown(ben)).toEqual(inTeam);
	});

	it('is told if the server is behind this device, and does not go in circles', async () => {
		const { data } = ben.server.data;
		const backup = structuredClone(data.keys!);
		await released();
		await opened(ben, async () => {});
		data.keys = backup;
		org.desk.expire('ben');
		await locked(ben, async (_, help) => {
			await runSync();
			await vi.waitFor(() => expect(help.way.value).toBe('behind'));
		});
	});

	it('withdraws a request in an organisation which rests by now', async () => {
		await askAs(ben);
		org.members.get('ben')!.resting = true;
		org.touch();
		await locked(ben, (_, help) => help.withdraw());
		expect(org.desk.requests).toEqual([]);
	});
});

// Released by an admin of another organisation, so this one still has the old wrap
describe('a membership key which is still sealed to the old key', () => {
	beforeEach(async () => {
		const { wrap, keyId, publicKey } = org.members.get('ben')!.key!;
		await released();
		const old = { keyId, publicKey, wrap, userKeyId: 1, stale: false };
		org.members.get('ben')!.key = old;
		org.touch();
		await opened(ben, async () => {});
		await work(ben);
		expect((await warnings(ben)).map(({ reason }) => reason)).toEqual([
			'sealed',
		]);
		expect(await shown(ben)).toEqual([]);
	});

	it('opens with the old password, too', async () => {
		await opened(ben, async (_, help) =>
			expect(await help.restore(PASSWORD)).toBe('done')
		);
		await work(ben);
		expect(await warnings(ben)).toEqual([]);
		expect(await shown(ben)).toEqual(inTeam);
	});

	it('asks for the other old access where only the key of an organisation still needs it', async () => {
		const { wrap } = org.members.get('ann')!.key!;
		Object.assign(org.members.get('ben')!.key!, { userKeyId: 5, wrap });
		org.touch();
		await opened(ben, async (_, help) => {
			await runSync();
			expect(await help.restore(PASSWORD)).toBe('more');
		});
	});

	// Released once before, and the password of that time was lost as well
	const releasedBefore = async (isKnown: boolean) => {
		const orgKey = await ann.on(
			async () => (await openOrg(ann.opened, org.id)).keys.org!
		);
		const evil = await createMembershipKey('u', 'o', ann.opened.userKey);
		const by = isKnown ? orgKey : evil.key;
		const [old] = ben.server.data.data.keys!.sealed!;
		const member = org.members.get('ben')!;
		const pair = await openRecovery(
			...([org.id, org.orgKey!.keyId, member.id] as const),
			...([member.key!.keyId, member.recovery!.wrap] as const),
			...([orgKey, member.key!.publicKey] as const)
		);
		const wrap = await releaseMembershipKey(
			...(['user-ben', org.id, member.key!.keyId, pair, by] as const),
			old.record.publicKey
		);
		member.key = { ...member.key!, wrap, from: by.publicKey };
		org.touch();
	};

	it('opens without a question if the known org key has given back the known one', async () => {
		await releasedBefore(true);
		await opened(ben, async (_, help) => {
			await runSync();
			expect(await help.restore(PASSWORD)).toBe('done');
		});
		await work(ben);
		expect(await warnings(ben)).toEqual([]);
		expect(await shown(ben)).toEqual(inTeam);
	});

	it('waits for the comparison if another org key has given it back', async () => {
		await releasedBefore(false);
		await opened(ben, async (_, help) => {
			await runSync();
			expect(await help.restore(PASSWORD)).toBe('here');
		});
		await work(ben);
		const [warning] = await warnings(ben);
		expect(warning.reason).toBe('released');
		await opened(ben, async () => (await viewOf()).accept(warning));
		// The old key is still here, so nobody has to enter it again
		await opened(ben, async () =>
			vi.waitFor(async () =>
				expect(await oldKeysItem.getValue()).toBeNull()
			)
		);
		await work(ben);
		expect(await shown(ben)).toEqual(inTeam);
	});

	it('comes back from the admins of its own organisation, for the key in use', async () => {
		await opened(ben, async () => (await viewOf()).askAgain(org.id));
		const [request] = await listed();
		expect(request.publicKey).toBe(ben.opened.userKey.publicKey);
		await release(request);
		await work(ben);
		expect(await warnings(ben)).toEqual([]);
		expect(await shown(ben)).toEqual(inTeam);
	});

	it('is given up only by a click, and another one is made then', async () => {
		const before = org.members.get('ben')!.key!.publicKey;
		await work(ben);
		expect(org.members.get('ben')!.key!.publicKey).toBe(before);
		await opened(ben, async () => (await viewOf()).giveUpKey(org.id));
		await work(ben);
		const { key } = org.members.get('ben')!;
		expect(key!.publicKey).not.toBe(before);
		expect(key).not.toHaveProperty('userKeyId');
		// What was compared is forgotten, and recovery needs it again
		expect((await warnings(ben)).map(({ reason }) => reason)).toEqual([
			'confirm',
		]);
		expect(await shown(ben)).toEqual([]);
	});
});

describe('an admin', () => {
	it('sends nothing if this device knows another key of the member', async () => {
		await askAs(ben);
		const [request] = await listed();
		const { record } = await createMembershipKey(
			...(['user-ben', org.id, ann.opened.userKey] as const)
		);
		const shown = { ...request, membershipPublicKey: record.publicKey };
		await expect(release(shown)).rejects.toMatchObject({ code: 'changed' });
		expect(org.desk.requests).toHaveLength(1);
	});

	it('sends exactly what was shown: another key by now changes nothing', async () => {
		await askAs(ben);
		const [request] = await listed();
		await askAs(ben, 'a third password');
		await expect(release(request)).rejects.toMatchObject({ code: 'NF' });
		const [now] = await listed();
		await expect(
			release({ ...now, publicKey: request.publicKey })
		).rejects.toMatchObject({ code: 'RC-GONE' });
		expect(ben.server.data.data.keys!.record.keyId).toBe(1);
	});

	it('opens no other membership key than the one named', async () => {
		await askAs(ben);
		const [request] = await listed();
		const wrap = org.members.get('ann')!.recovery!.wrap;
		await expect(release({ ...request, wrap })).rejects.toThrow();
		expect(org.desk.requests).toHaveLength(1);
	});
});
