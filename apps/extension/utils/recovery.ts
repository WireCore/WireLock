// The way back for somebody who has lost the master password and the recovery key:
// docs/protocol.md, "Recovery". What the server names is taken by `useAuth.ts` and only
// if a secret opens it.
import {
	ApiError,
	oldKeysIn,
	onServer,
	type OrgDto,
	type Replica,
	type ReplicaPatch,
	type SealedKeys,
	type StoredRecord,
} from '@wirelock/client';
import {
	CoreError,
	createAccount,
	openAccount,
	openPins,
	openRecovery,
	openVault,
	openVaultKey,
	releaseMembershipKey,
	wrapMembershipKey,
	wrapVaultKey,
	type KeyPair,
	type UserKey,
} from '@wirelock/core';
import type { Compared, Opened } from '../composables/useAuth';
import { keepOldKeys, readOldKeys, type OldKey } from './oldKeys';
import { asking } from './orgKeys';
import { openItems, type OpenVaults } from './open';
import { openOrg } from './orgVaults';
import * as requests from './orgs';
import { ORG, cameFrom, checkPin } from './pins';
import { VAULT, StorageError, readAccount, readRecords } from './records';
import { currentLogin, ownerOf, prove, request } from './server';
import {
	copyAccountId,
	createReplicaStore,
	mineItem,
	nextItem,
	offeredItem,
	oldKeysItem,
	serverArea,
	trustedItem,
	type NextAccess,
} from './serverArea';
import { openOwn, readOrgs, type Ask, type OrgState } from './sharedKeys';
import { report } from './report';
import { statusItem, syncInUse } from './syncRunner';
import { withItemsLock } from './vault';

const NEXT = '/api/v1/keys/me/next';

// Nothing is stored yet, and nothing sent. The recovery key has to be written down before
// `askForHelp`, so the record does not hold it any more.
export async function makeNext(
	password: string
): Promise<{ next: NextAccess; recoveryKey: string }> {
	const accountId = await copyAccountId();
	const mine = accountId && (await readAccount(serverArea, accountId));
	if (!mine) throw new StorageError('locked');
	// That of an earlier recovery can be lost as well
	const offered = await offeredItem.getValue();
	const keyId = Math.max(mine.keyId, offered?.record.keyId ?? 0) + 1;
	const made = await createAccount(password, keyId, accountId);
	const record = { ...made.record };
	delete record.pending;
	const next = { accountId, record, requests: [] };
	return { next, recoveryKey: made.recoveryKey };
}

// Only as long as the copy is here: `removeCopy` must not be undone
const storeNext = (next: NextAccess): Promise<void> =>
	withItemsLock(async () => {
		if ((await copyAccountId()) !== next.accountId)
			throw new StorageError('locked');
		await nextItem.setValue(next);
	});

const isRequest = (value: unknown): value is { id: string } =>
	typeof value === 'object' &&
	value !== null &&
	typeof Reflect.get(value, 'id') === 'string';

// Stores the record there unless an earlier try has done that, and asks each of `orgs`.
// Returns by organisation why it did not work; anything else can be called again as it is.
export async function askForHelp(
	made: NextAccess,
	orgs: string[]
): Promise<Map<string, unknown>> {
	let next = made;
	// The answer may never come
	await storeNext(next);
	const { publicKey } = next.record;
	const found = await syncInUse();
	const failed = new Map<string, unknown>();
	if (found?.offered?.record.publicKey === publicKey) return failed;
	if (found?.recovery?.next?.publicKey !== publicKey) {
		const { accountId, record } = next;
		await request('PUT', NEXT, { accountId, record });
		// It ends all others
		next = { ...next, requests: [] };
		await storeNext(next);
	}
	for (const org of orgs)
		try {
			const path = `/api/v1/orgs/${encodeURIComponent(org)}/recovery-requests`;
			const { id } = await request('POST', path, undefined, isRequest);
			const others = next.requests.filter((one) => one.org !== org);
			const one = { id, org, at: Date.now() };
			next = { ...next, requests: [...others, one] };
			await storeNext(next);
		} catch (error) {
			// Nobody gets an answer without a session
			if (!(error instanceof ApiError) || error.code === 'A-UA')
				throw error;
			failed.set(org, error);
		}
	// Brings what the server says to it now
	await syncInUse().catch(report);
	return failed;
}

// Withdraws every request of this person, whoever has made it. It needs no key. Without the
// old one the record stays on the server until its days are over: nobody can approve it
// without a request. So it stays here too, or this device would take it for another's.
export async function withdrawAll(): Promise<void> {
	const found = await syncInUse();
	// Signed out: nobody can tell what is there
	if (!found) throw new ApiError('A-UA', 401);
	for (const { id } of found.recovery?.requests ?? [])
		await request(
			'DELETE',
			`/api/v1/recovery-requests/${encodeURIComponent(id)}`
		).catch(requests.unlessGone);
	const next = await nextItem.getValue();
	if (next) await storeNext({ ...next, requests: [] });
	await syncInUse().catch(report);
}

// With the key of the open account: ends the new record and all requests for it
export async function stopNext(ask: Ask): Promise<void> {
	await ask('DELETE', 'keys/me/next').catch(requests.unlessGone);
	await nextItem.removeValue();
	await syncInUse().catch(report);
}

const vaultId = (key: string) => key.slice(VAULT.length);

// `null`: none of `keys` opens with the old one
async function rewrap(
	id: string,
	keys: (string | undefined)[],
	old: UserKey,
	own: UserKey
): Promise<string | null> {
	for (const key of keys) {
		if (!key) continue;
		const grant = { from: old.publicKey, key, version: 1 };
		const opened = await openVaultKey(id, grant, old).catch(() => null);
		if (opened) return wrapVaultKey(id, 1, opened.raw, own, own.publicKey);
	}
	return null;
}

// The own membership key, still sealed to the old key. If an org key has sealed it, only
// the one known here counts, from the org key which is known here, or which the user has
// compared: else the old password would make any key that of the person.
async function membershipKey(
	{ id, key }: OrgDto,
	state: OrgState | undefined,
	userId: string,
	old: UserKey
): Promise<KeyPair | null> {
	const pair = await openOwn(id, key!, userId, old);
	const { from, publicKey } = key!;
	if (!pair || from === undefined || state?.released === from) return pair;
	const pins =
		state?.own?.publicKey === publicKey && state.pins
			? await openPins(userId, id, state.pins, pair).catch(() => null)
			: null;
	if (!pins || !cameFrom(pins, ORG, from))
		throw new StorageError('notCompared');
	return pair;
}

const needsOld = ({ resting, key }: OrgDto, keyId: number) =>
	!resting && key?.userKeyId === keyId;

// Their wraps stay the same, so the next sync would take them for still sealed to the old
// key: but that one has not opened them
const withoutMark =
	(keyId: number, ids: Set<string>) =>
	({ records, orgs }: Replica): ReplicaPatch => ({
		records: new Map(
			[...records].flatMap(([name, record]) => {
				if (!name.startsWith(VAULT) || !ids.has(vaultId(name)))
					return [];
				if (record?.sealed !== keyId) return [];
				const next: StoredRecord = { ...record };
				delete next.sealed;
				return [[name, next] as const];
			})
		),
		orgs: orgs.map((org) => {
			if (!ids.has(org.id) || !needsOld(org, keyId)) return org;
			const key = { ...org.key! };
			delete key.userKeyId;
			return { ...org, key };
		}),
	});

// By old key: the last set which the server has taken from this page
const taken = new Map<number, string>();

// Seals what hangs on the old key `keyId` to the one of the open account: exactly all that
// the server has of it, or nothing. What it has then comes with the next sync, also after
// a lost answer: `unsealVault`. `isLater`: right after a sync, and only once.
async function restore(
	opened: Opened,
	ask: Ask,
	{ keyId, key: old }: OldKey,
	isLater = false
): Promise<void> {
	const store = createReplicaStore();
	const { userKey } = opened;
	const { records, vaults } = await store.read();
	// With everything deleted there, only what is here counts
	const { stopped } = await statusItem.getValue();
	// The server has never heard of these
	for (const [key, record] of records) {
		if (!key.startsWith(VAULT) || record?.sealed !== keyId) continue;
		const id = vaultId(key);
		if (vaults.has(id) && !stopped) continue;
		const wrap = await rewrap(id, [record.key], old, userKey);
		if (!wrap) continue;
		const next: StoredRecord = { ...record, key: wrap };
		delete next.sealed;
		await store.apply((now) =>
			JSON.stringify(now.records.get(key)) === JSON.stringify(record)
				? { records: new Map([[key, next]]) }
				: {}
		);
	}
	if (stopped) return;
	for (let attempt = isLater ? 3 : 1; ; attempt++) {
		if (!isLater) await syncInUse();
		const now = await store.read();
		const sealed = [...now.vaults.keys()].flatMap((id) => {
			const there = onServer(now, VAULT + id);
			const here = now.records.get(VAULT + id)?.key;
			return there?.sealed === keyId
				? [{ id, keys: [there.key, here] }]
				: [];
		});
		const orgs = now.orgs.filter((org) => needsOld(org, keyId));
		if (sealed.length + orgs.length === 0) return;
		const set = JSON.stringify([
			sealed,
			orgs.map(({ id, key }) => [id, key!.keyId]),
		]);
		// It has taken them already and still says otherwise
		if (isLater && taken.get(keyId) === set) return;
		const { states } = await readOrgs();
		let isOpen = false;
		// One which is damaged goes as it is: it opens with no key, and must not keep the
		// others closed
		const damaged = new Set<string>();
		const vaultKeys = await Promise.all(
			sealed.map(async ({ id, keys }) => {
				const wrap = await rewrap(id, keys, old, userKey);
				isOpen ||= !!wrap;
				if (!wrap) damaged.add(id);
				return { id, key: wrap ?? keys[0]! };
			})
		);
		const memberships = await Promise.all(
			orgs.map(async (org) => {
				const state = states.get(org.id);
				const userId =
					state?.userId ??
					(await requests.listMembers(ask, org.id)).find(
						({ id }) => id === org.memberId
					)!.userId;
				const { keyId, wrap: before } = org.key!;
				const key = await membershipKey(org, state, userId, old);
				isOpen ||= !!key;
				if (!key) damaged.add(org.id);
				if (!key) return { orgId: org.id, keyId, wrap: before };
				const { wrap } = await wrapMembershipKey(
					...([userId, org.id, keyId, key, userKey] as const)
				);
				return { orgId: org.id, keyId, wrap };
			})
		);
		// Then it is rather the key which is wrong
		if (!isOpen) throw new CoreError('decrypt');
		try {
			await prove(old, await currentLogin(), keyId);
			await ask('POST', 'keys/me/restore', {
				...{ keyId, vaults: vaultKeys, memberships },
			});
			taken.set(keyId, set);
			if (damaged.size > 0)
				await store.apply(withoutMark(keyId, damaged));
		} catch (error) {
			// The set is another one by now, or an earlier try has arrived
			const isBehind =
				error instanceof ApiError &&
				['R-SET', 'NF'].includes(error.code);
			if (!isBehind || attempt >= 3) throw error;
			continue;
		}
		await syncInUse();
		return;
	}
}

// With each old key which is here. False: the server does not have everything yet. One at a
// time, in whatever window: the second then finds nothing left. Taken before all other locks.
const restoreAll = (
	opened: Opened,
	ask: Ask,
	isLater?: boolean
): Promise<boolean> =>
	navigator.locks.request('wirelock-restore', async () => {
		let isDone = true;
		for (const old of await readOldKeys(opened))
			await restore(opened, ask, old, isLater).catch((error: unknown) => {
				report(error);
				isDone = false;
			});
		await dropOldKeys(opened);
		return isDone;
	});

// What an old key could still be needed for
const partsOf = ({ records, marks, orgs, kept, sealed }: Replica) => ({
	vaults: [...records].flatMap(([name, record]) => {
		const vault = record ?? marks.get(name)?.base;
		return name.startsWith(VAULT) && vault && vault.org === undefined
			? [{ id: vaultId(name), vault }]
			: [];
	}),
	members: orgs.flatMap(({ id, key }) => (key ? [{ id, key }] : [])),
	kept: [...kept.keys()],
	sealed,
});

// The old keys and the own records of them go only once the key in use has opened every
// private vault and every membership key here: a mark which is missing says nothing, as it
// comes from the server.
async function dropOldKeys({ accountId, userKey }: Opened): Promise<void> {
	const store = createReplicaStore();
	const now = await store.read();
	const stored = await oldKeysItem.getValue();
	if (!stored && !now.sealed.some(({ own }) => own)) return;
	const { vaults, members } = partsOf(now);
	const { states } = await readOrgs();
	const areOpen = await Promise.all([
		...vaults.map(
			async ({ id, vault: { account, key, sealed } }) =>
				account !== accountId ||
				sealed !== undefined ||
				!!(await rewrap(id, [key], userKey, userKey))
		),
		...members.map(async ({ id, key }) => {
			if (key.userKeyId !== undefined) return true;
			const { own, userId } = states.get(id) ?? {};
			return (
				!!userId &&
				own?.publicKey === key.publicKey &&
				!!(await openOwn(id, key, userId, userKey))
			);
		}),
	]);
	if (areOpen.includes(false)) return;
	const needed = oldKeysIn(now);
	const isNeeded = ({ keyId }: { keyId: number }) => needed.has(keyId);
	let isSame = false;
	await store.apply((later) => {
		isSame =
			JSON.stringify(partsOf(later)) === JSON.stringify(partsOf(now));
		const sealed = later.sealed.filter(isNeeded);
		return isSame && sealed.length < later.sealed.length ? { sealed } : {};
	});
	// Else after the next sync
	if (!isSame || !stored) return;
	await withItemsLock(async () => {
		const left = ((await oldKeysItem.getValue()) ?? []).filter(isNeeded);
		if (left.length === 0) await oldKeysItem.removeValue();
		else if (left.length < stored.length) await oldKeysItem.setValue(left);
	});
}

let triedAt: number | undefined;
// After a sync, as long as an old key or a record of one is here. Only once for each: what
// changes here in between does not change the answer.
export async function restoreLater(
	opened: Opened,
	isOpen: () => boolean
): Promise<void> {
	const { syncedAt, owner, keys } = await statusItem.getValue();
	if (syncedAt === undefined || syncedAt === triedAt || keys) return;
	triedAt = syncedAt;
	if (!(await oldKeysItem.getValue()))
		return navigator.locks.request('wirelock-restore', () =>
			dropOldKeys(opened)
		);
	const ask = asking(opened, owner ?? ownerOf(await currentLogin()), isOpen);
	await restoreAll(opened, ask, true);
}

// What an old key opens that this device has never had. The server can have made one itself
// which the login password opens, but it does not know what is in the vaults of the person.
export interface OldQuestion {
	publicKey: string;
	vaults: { name: string; size: number }[];
}

// Reseals nothing
async function vaultsOf(
	{ keyId, key }: OldKey,
	opened: Opened
): Promise<OldQuestion['vaults']> {
	const records = await readRecords(serverArea);
	const open: OpenVaults = new Map();
	for (const [id, vault] of records.vaults)
		if (vault.account === opened.accountId && vault.sealed === keyId)
			await openVault(id, vault, key).then(
				(one) => open.set(id, one),
				() => {}
			);
	const { items } = await openItems(records, open, opened);
	return [...open].map(([id, { name }]) => ({
		name,
		size: items.filter(
			({ vaultId: v, type }) => v === id && type !== 'unreadable'
		).length,
	}));
}

// Whether what hangs on an old key besides vaults speaks for it: only membership keys which
// are known here, or which an org key has sealed that the user has compared
async function isVouchedFor({ keyId, key }: OldKey): Promise<boolean> {
	const { orgs } = await createReplicaStore().read();
	const { states } = await readOrgs();
	const waiting = orgs.filter((org) => needsOld(org, keyId));
	const found = await Promise.all(
		waiting.map(async (org) => {
			const state = states.get(org.id);
			const { from, publicKey } = org.key!;
			if (!state?.userId) return false;
			if (from === undefined && state.own?.publicKey !== publicKey)
				return false;
			return membershipKey(org, state, state.userId, key).then(
				(pair) => !!pair,
				() => false
			);
		})
	);
	return found.length > 0 && !found.includes(false);
}

// Opens what was sealed before a recovery with the master password or the recovery key of
// that time. The private vaults are open on this device at once, and the server gets them
// with it. `here`: that has not worked yet, and `restoreLater` goes on. `wrong`: it opens
// none of the old records. `missing`: there are none. With an `OldQuestion` nothing has
// happened yet: call it again with one more of `answers`. `refused`: they are not the
// vaults of the user. `nothing`: only a record which nothing speaks for.
export async function restoreAccess(
	opened: Opened,
	ask: Ask,
	secret: string,
	answers: Compared[] = []
): Promise<
	| ('done' | 'here' | 'wrong' | 'missing' | 'refused' | 'nothing')
	| OldQuestion
> {
	// It hands the private vaults to the account which is open
	if ((await trustedItem.getValue()) !== opened.userKey.publicKey)
		throw new StorageError('notCompared');
	const { sealed } = await createReplicaStore().read();
	if (sealed.length === 0) return 'missing';
	const active = await readAccount(serverArea, opened.accountId);
	const mine = await mineItem.getValue();
	const ownOf = (keyId: number) => mine.filter((one) => one.keyId === keyId);
	// The server names the others: one with the number of a key which was in use here has
	// to be that, and none is later than the one of today
	const isOld = ({ keyId, record: { publicKey } }: SealedKeys) =>
		keyId < (active?.keyId ?? 0) &&
		(ownOf(keyId).length === 0 ||
			ownOf(keyId).some((one) => one.publicKey === publicKey));
	const found: OldKey[] = [];
	for (const { keyId, record } of sealed.filter(isOld))
		for (const kind of ['password', 'recovery'] as const) {
			if (found.some(({ key }) => key.publicKey === record.publicKey))
				continue;
			const key = await openAccount(
				...([opened.accountId, record, kind, secret, keyId] as const)
			).catch((error: unknown) => {
				if (error instanceof CoreError && error.code === 'memory')
					throw error;
				// A damaged one, or not the one it should be
				return null;
			});
			if (key) found.push({ keyId, key });
		}
	if (found.length === 0) return 'wrong';
	const taken: OldKey[] = [];
	let isRefused = false;
	for (const old of found) {
		const { publicKey } = old.key;
		const answer = answers.find((one) => one.publicKey === publicKey);
		if (answer && !answer.isMine) {
			isRefused = true;
			continue;
		}
		if (!answer && ownOf(old.keyId).length === 0) {
			const vaults = await vaultsOf(old, opened);
			if (vaults.length > 0) return { publicKey, vaults };
			if (!(await isVouchedFor(old))) continue;
		}
		taken.push(old);
	}
	if (taken.length === 0) return isRefused ? 'refused' : 'nothing';
	await keepOldKeys(opened, taken);
	return (await restoreAll(opened, ask)) ? 'done' : 'here';
}

// Gives a member the membership key again, for exactly the user key which was compared.
// `StorageError('changed')`: their membership key is not the one which this device knows.
export async function approve(
	opened: Opened,
	ask: Ask,
	id: string,
	shown: requests.RecoveryRequest
): Promise<void> {
	const { memberId, membershipKeyId, membershipPublicKey } = shown;
	const { org: now, known, keys } = await openOrg(opened, id);
	const key = { keyId: membershipKeyId, publicKey: membershipPublicKey };
	if (checkPin(known.pins, memberId, key) !== 'same')
		throw new StorageError('changed');
	if (now.orgKey?.keyId !== shown.orgKeyId)
		throw new ApiError('RC-GONE', 409);
	if (!keys.org) throw new StorageError('closed');
	const people = await requests.listMembers(ask, id);
	const userId = people.find((one) => one.id === memberId)?.userId;
	if (!userId) throw new ApiError('NF', 404);
	const pair = await openRecovery(
		...([id, shown.orgKeyId, memberId, membershipKeyId] as const),
		...([shown.wrap, keys.org, membershipPublicKey] as const)
	);
	const wrap = await releaseMembershipKey(
		...([userId, id, membershipKeyId, pair, keys.org] as const),
		shown.publicKey
	);
	await requests.approveRecovery(ask, shown, wrap);
}
