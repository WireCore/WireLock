// Somebody has lost the master password and the recovery key, and an admin gives the
// access back
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	createAccount,
	createMembershipKey,
	fingerprint,
	releaseMembershipKey,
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
import type { RecoveryRequest } from '../utils/orgs';
import { nextItem, readPending } from '../utils/serverArea';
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

// Unlocked with the new password, and everything has settled
const opened = <T>(
	person: Person,
	task: (page: Page, help: Help) => Promise<T>,
	password = NEW_PASSWORD
) =>
	locked(person, async (page, help) => {
		await runSync();
		expect(await page.auth.unlock(password)).toBe(true);
		await state(page, 'open');
		const { userKey, accountId } = page.auth;
		Object.assign(person, {
			opened: { userKey: userKey.value, accountId: accountId.value },
		});
		await page.store.load();
		return task(page, help);
	});
const inTeam = [['Team', 'In Team']];
const vaultOf = (person: Person) =>
	[...person.server.data.data.vaults.values()].find((v) => v.key !== null)!;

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
			expect(await help.restore(PASSWORD)).toBe('done');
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
			// Another window
			const again = await helpOf();
			const { nextItem } = await import('../utils/serverArea');
			const kept = await nextItem.getValue();
			expect(kept?.record).toEqual(next.record);
			expect(await again.send(kept!, [org.id])).toEqual(new Map());
			expect(page.app.state.value).toBe('locked');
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
			await expect(help.restore(PASSWORD)).rejects.toThrow();
			await runSync();
			await vi.waitFor(async () => {
				await page.store.load();
				expect(page.store.lockedVaults.value).toEqual([]);
			});
			// The old record is gone here too
			expect(await help.restore(PASSWORD)).toBe('missing');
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

	it('gives a membership key which comes from another org key: only a click takes it', async () => {
		await released();
		const { key } = org.members.get('ben')!;
		const evil = await createMembershipKey('u', 'o', ann.opened.userKey);
		const own = await createMembershipKey(
			...(['user-ben', org.id, ann.opened.userKey] as const)
		);
		const wrap = await releaseMembershipKey(
			...(['user-ben', org.id, key!.keyId, own.key, evil.key] as const),
			ben.server.data.data.keys!.record.publicKey
		);
		Object.assign(key!, {
			...{ wrap, from: evil.key.publicKey },
			publicKey: own.key.publicKey,
		});
		org.writes.length = 0;
		await opened(ben, async () => {});
		await work(ben);
		expect((await warnings(ben)).map(({ reason }) => reason)).toEqual([
			'own',
		]);
		expect(org.writes).toEqual([]);
	});

	it('swaps or leaves out the old record: nothing is lost', async () => {
		await released();
		const { data } = ben.server.data;
		const { record } = await createAccount(PASSWORD, 1);
		const real = data.keys!.sealed!;
		const twice: SealedKeys[] = [
			{ keyId: 1, record },
			{ keyId: 1, record },
		];
		const other = ben.otherDevice();
		for (const sealed of [twice, undefined]) {
			Object.assign(data.keys!, {
				sealed,
				revision: data.keys!.revision + 1,
			});
			await opened(other, async (page, help) => {
				expect(await help.restore(PASSWORD)).not.toBe('done');
				expect(page.store.lockedVaults.value).toHaveLength(1);
			});
		}
		// The device which has had it before still does
		data.keys!.sealed = real;
		await opened(ben, async (_, help) =>
			expect(await help.restore(PASSWORD)).toBe('done')
		);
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
