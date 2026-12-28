// The way back for somebody who has lost the master password and the recovery key:
// docs/protocol.md, "Recovery". What the server names is taken by `useAuth.ts` and only
// if a secret opens it.
import {
	ApiError,
	onServer,
	type OrgDto,
	type Replica,
	type ReplicaPatch,
	type SealedKeys,
	type StoredRecord,
	type Theirs,
} from '@wirelock/client';
import {
	CoreError,
	createAccount,
	openAccount,
	openPins,
	openRecovery,
	openVaultKey,
	openVaultName,
	releaseMembershipKey,
	wrapMembershipKey,
	wrapVaultKey,
	type KeyPair,
	type UserKey,
} from '@wirelock/core';
import type { Compared, Opened } from '../composables/useAuth';
import { titleOf } from './items';
import { keepOldKeys, readOldKeys, seenIn, type OldKey } from './oldKeys';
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
// compared: else the old password would make any key that of the person. So would an old key
// which was never in use here, `isAsked`: no other one than the known one hangs on that.
async function membershipKey(
	{ id, key }: OrgDto,
	state: OrgState | undefined,
	userId: string,
	old: UserKey,
	isAsked: boolean
): Promise<KeyPair | null> {
	const pair = await openOwn(id, key!, userId, old);
	const { from, publicKey } = key!;
	const known = state?.own?.publicKey ?? publicKey;
	if (pair && from === undefined && isAsked && known !== publicKey)
		throw new StorageError('notCompared');
	if (!pair || from === undefined || state?.released === from) return pair;
	const pins =
		state?.own?.publicKey === publicKey && state.pins
			? await openPins(userId, id, state.pins, pair).catch(() => null)
			: null;
	if (!pins || !cameFrom(pins, ORG, from))
		throw new StorageError('notCompared');
	return pair;
}

function unmarked(
	record: StoredRecord | null,
	keyId: number
): StoredRecord | null {
	if (record?.sealed !== keyId) return record;
	const next = { ...record };
	delete next.sealed;
	return next;
}

const needsOld = ({ resting, key }: OrgDto, keyId: number) =>
	!resting && key?.userKeyId === keyId;

// What the server has sealed to the old key `keyId`, as far as is known here, and what it has
// never heard of. `seal` changes with whatever could be sealed anew.
const hangingOn = (now: Replica, keyId: number) =>
	[...now.records].flatMap(([name, here]) => {
		if (!name.startsWith(VAULT)) return [];
		const id = vaultId(name);
		const isSent = now.vaults.has(id);
		const there = isSent ? onServer(now, name) : here;
		if (there?.sealed !== keyId) return [];
		const keys = [there.key, here?.key];
		return [
			{
				id,
				isSent,
				keys,
				name: there.name,
				seal: [id, ...keys].join(' '),
			},
		];
	});

// Of a key which was never in use here: whether anything was not shown to the user
const hasUnseen = (now: Replica, keyId: number, seen?: string[]) =>
	!!seen && hangingOn(now, keyId).some(({ seal }) => !seen.includes(seal));

// Their wraps stay the same, so the next sync would take them for still sealed to the old
// key: but that one has not opened them. Deletes nothing: `dropOldKeys`.
const withoutMark =
	(keyId: number, ids: Set<string>) =>
	({ records, marks, orgs }: Replica): ReplicaPatch => ({
		records: new Map(
			[...records].flatMap(([name, record]) =>
				name.startsWith(VAULT) && ids.has(vaultId(name))
					? [[name, unmarked(record, keyId)] as const]
					: []
			)
		),
		marks: new Map(
			[...marks].flatMap(([name, mark]) =>
				name.startsWith(VAULT) && ids.has(vaultId(name))
					? [
							[
								name,
								{ ...mark, base: unmarked(mark.base, keyId) },
							] as const,
						]
					: []
			)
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
	{ keyId, key: old, seen }: OldKey,
	isLater = false
): Promise<void> {
	const store = createReplicaStore();
	const { userKey } = opened;
	const before = await store.read();
	const { records, vaults } = before;
	// `restoreAccess` asks
	const check = (now: Replica) => {
		if (hasUnseen(now, keyId, seen)) throw new StorageError('notCompared');
	};
	check(before);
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
		check(now);
		const sealed = hangingOn(now, keyId).filter(({ isSent }) => isSent);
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
				const key = await membershipKey(
					...([org, state, userId, old, !!seen] as const)
				);
				isOpen ||= !!key;
				if (!key) damaged.add(org.id);
				if (!key) return { orgId: org.id, keyId, wrap: before };
				const { wrap } = await wrapMembershipKey(
					...([userId, org.id, keyId, key, userKey] as const)
				);
				return { orgId: org.id, keyId, wrap };
			})
		);
		// Nothing here is for the server. Only what is damaged is left: the answer to an
		// earlier try was lost.
		if (!isOpen) return store.apply(withoutMark(keyId, damaged));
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

// What an old key could still be needed for: also as the server has it, and the membership
// keys which changes that wait were sealed over
const partsOf = ({ records, marks, orgs, kept, sealed }: Replica) => ({
	vaults: [...records].flatMap(([name, record]) => {
		const { base, theirs } = marks.get(name) ?? {};
		return name.startsWith(VAULT)
			? [record ?? base, theirs?.record, theirs?.server?.record].flatMap(
					(vault) =>
						vault && vault.org === undefined
							? [{ id: vaultId(name), vault }]
							: []
				)
			: [];
	}),
	members: [
		...orgs.map(({ id, key }) => ({ id, key, isKept: false })),
		...[...kept.values()].flatMap(({ grants }) =>
			grants.map(({ org: id, member: key }) => ({
				...{ id, key, isKept: true },
			}))
		),
	].flatMap(({ key, ...one }) => (key ? [{ ...one, key }] : [])),
	sealed,
});

// The old keys and the own records of them go only once the key in use has opened every
// private vault and every membership key here. A mark says nothing, whether it is there or
// not: it comes from the server. The records which that has named go when it does not name
// them any more.
async function dropOldKeys({ accountId, userKey }: Opened): Promise<void> {
	const store = createReplicaStore();
	const now = await store.read();
	const stored = await oldKeysItem.getValue();
	if (!stored && !now.sealed.some(({ own }) => own)) return;
	const { vaults, members } = partsOf(now);
	const { states } = await readOrgs();
	const areOpen = await Promise.all([
		...vaults.map(
			async ({ id, vault: { account, key } }) =>
				account !== accountId ||
				!!(await rewrap(id, [key], userKey, userKey))
		),
		...members.map(async ({ id, key, isKept }) => {
			const { own, userId } = states.get(id) ?? {};
			const isOwn = own?.publicKey === key.publicKey;
			if (!userId || (!isKept && !isOwn)) return false;
			// `openKept` takes the one of today
			if (isKept && isOwn) return true;
			return !!(await openOwn(id, key, userId, userKey));
		}),
	]);
	if (areOpen.includes(false)) return;
	let isSame = false;
	await store.apply((later) => {
		isSame =
			JSON.stringify(partsOf(later)) === JSON.stringify(partsOf(now));
		const sealed = later.sealed.filter(({ own }) => !own);
		return isSame && sealed.length < later.sealed.length ? { sealed } : {};
	});
	// Else after the next sync
	if (!isSame || !stored) return;
	await withItemsLock(() => oldKeysItem.removeValue());
}

// What the server says is sealed to an old key, and yet opens with the one in use, which has
// also sealed it: only whoever has that key can have done so. One false answer would else
// close it for good, since a mark stays with its wrap. Sends nothing.
async function dropFalseMarks({ userKey }: Opened): Promise<void> {
	const store = createReplicaStore();
	const now = await store.read();
	const { states } = await readOrgs();
	const own = new Set<string>();
	for (const { id, vault } of partsOf(now).vaults)
		if (
			vault.sealed !== undefined &&
			(await rewrap(id, [vault.key], userKey, userKey))
		)
			own.add(vault.key!);
	for (const { id, key } of now.orgs) {
		const userId = states.get(id)?.userId;
		if (key?.userKeyId === undefined || key.from || !userId) continue;
		if (await openOwn(id, key, userId, userKey)) own.add(key.wrap);
	}
	if (own.size === 0) return;
	const isFalse = (record?: StoredRecord | null) =>
		record?.sealed !== undefined && own.has(record.key ?? '');
	const clean = (record: StoredRecord | null) => {
		if (!record || !isFalse(record)) return record;
		const next = { ...record };
		delete next.sealed;
		return next;
	};
	const cleanSide = ({ server, ...side }: Theirs): Theirs => ({
		...{ ...side, record: clean(side.record) },
		...(server && { server: cleanSide(server) }),
	});
	await store.apply(({ records, marks, orgs }) => ({
		records: new Map(
			[...records].flatMap(([name, record]) =>
				isFalse(record) ? [[name, clean(record)] as const] : []
			)
		),
		marks: new Map(
			[...marks].flatMap(([name, mark]) =>
				[
					mark.base,
					mark.theirs?.record,
					mark.theirs?.server?.record,
				].some(isFalse)
					? [
							[
								name,
								{
									...{ ...mark, base: clean(mark.base) },
									...(mark.theirs && {
										theirs: cleanSide(mark.theirs),
									}),
								},
							] as const,
						]
					: []
			)
		),
		orgs: orgs.map((org) => {
			if (!org.key || !own.has(org.key.wrap)) return org;
			const key = { ...org.key };
			delete key.userKeyId;
			return { ...org, key };
		}),
	}));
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
	await navigator.locks.request('wirelock-restore', () =>
		dropFalseMarks(opened)
	);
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
	// `titles`: of some entries. Nothing of it is stored or logged.
	vaults: { name: string; size: number; titles: string[] }[];
	// What the answer counts for: `hangingOn`
	seen: string[];
}
export type OldAnswer = Compared & Pick<OldQuestion, 'seen'>;
const MAX_TITLES = 5;

// Those of `now` which the key opens, one without a readable name as well: it would be sealed
// anew all the same. Reseals nothing.
async function vaultsOf(
	now: Replica,
	{ keyId, key }: OldKey,
	opened: Opened
): Promise<OldQuestion['vaults']> {
	const records = await readRecords(serverArea);
	const open: OpenVaults = new Map();
	for (const { id, keys, name } of hangingOn(now, keyId))
		for (const wrap of keys) {
			if (!wrap || open.has(id)) continue;
			const grant = { from: key.publicKey, key: wrap, version: 1 };
			const found = await openVaultKey(id, grant, key).catch(() => null);
			if (!found) continue;
			const { key: own } = found;
			const label = openVaultName(id, 1, own, name!).catch(() => '');
			open.set(id, { key: own, name: await label });
		}
	const { items } = await openItems(records, open, opened);
	return [...open].map(([id, { name }]) => {
		const own = items.flatMap((item) =>
			item.vaultId === id && item.type !== 'unreadable' ? [item] : []
		);
		const titles = own.map(titleOf).filter(Boolean).slice(0, MAX_TITLES);
		return { name, size: own.length, titles };
	});
}

// Without vaults there is nothing to ask: `old.seen` has all which it opens
async function questionOf(old: OldKey, opened: Opened): Promise<OldQuestion> {
	const { keyId, key, seen } = old;
	const now = await createReplicaStore().read();
	return {
		publicKey: key.publicKey,
		vaults: hasUnseen(now, keyId, seen)
			? await vaultsOf(now, old, opened)
			: [],
		seen: hangingOn(now, keyId).map(({ seal }) => seal),
	};
}

// Whether a membership key waits for an old key which is not here
async function isKeyMissing(): Promise<boolean> {
	const held = (await oldKeysItem.getValue()) ?? [];
	return (await createReplicaStore().read()).orgs.some(
		(org) =>
			!org.resting &&
			org.key?.userKeyId !== undefined &&
			!held.some(({ keyId }) => needsOld(org, keyId))
	);
}

// What an old secret has still to be entered for, because no key here can hand it over: the
// private vaults which the server has for one of another recovery, or which were not shown
// yet. The device may be able to read them all the same.
export async function missingVaults(): Promise<string[]> {
	const { stopped } = await statusItem.getValue();
	if (stopped) return [];
	const now = await createReplicaStore().read();
	const held = (await oldKeysItem.getValue()) ?? [];
	const mine = await mineItem.getValue();
	const isUsable = (keyId: number) =>
		held.some(
			({ keyId: one, publicKey }) =>
				one === keyId && !hasUnseen(now, keyId, seenIn(mine, publicKey))
		);
	return [...now.vaults.keys()].filter((id) => {
		const keyId = onServer(now, VAULT + id)?.sealed;
		return keyId !== undefined && !isUsable(keyId);
	});
}

// Whether something is still to be handed over: also a vault whose new wrap does not open
async function isLeft({ userKey }: Opened): Promise<boolean> {
	const { stopped } = await statusItem.getValue();
	if (stopped) return false;
	const now = await createReplicaStore().read();
	const areLeft = await Promise.all(
		[...now.vaults.keys()].map(async (id) => {
			const there = onServer(now, VAULT + id);
			if (there?.sealed !== undefined) return true;
			return (
				now.records.get(VAULT + id)?.sealed !== undefined &&
				!(await rewrap(id, [there?.key], userKey, userKey))
			);
		})
	);
	return (
		areLeft.includes(true) ||
		now.orgs.some(({ resting, key }) => !resting && key?.userKeyId)
	);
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
			return membershipKey(
				...([org, state, state.userId, key, true] as const)
			).then(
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
// none of the old records. `missing`: there are none. With an `OldQuestion` nothing in it was
// sealed yet: call it again with one more of `answers`. `refused`: they are not the vaults of
// the user. `nothing`: only a record which nothing speaks for. `more`: another old secret is
// needed too.
export async function restoreAccess(
	opened: Opened,
	ask: Ask,
	secret: string,
	answers: OldAnswer[] = []
): Promise<
	| ('done' | 'here' | 'more' | 'wrong' | 'missing' | 'refused' | 'nothing')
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
		const { keyId, key } = old;
		const { publicKey } = key;
		const known = ownOf(keyId).find((one) => one.publicKey === publicKey);
		// In use here once: nobody else can have sealed anything to it
		if (known && !known.seen) {
			taken.push(old);
			continue;
		}
		const said = answers.filter((one) => one.publicKey === publicKey);
		if (said.some(({ isMine }) => !isMine)) {
			isRefused = true;
			continue;
		}
		const before = [known, ...said].flatMap((one) => one?.seen ?? []);
		const isNew = !known && said.length === 0;
		const question = await questionOf({ ...old, seen: before }, opened);
		if (question.vaults.length > 0) return question;
		if (isNew && !(await isVouchedFor(old))) continue;
		// Only what is damaged can be new in it
		taken.push({ ...old, seen: question.seen });
	}
	if (taken.length === 0) return isRefused ? 'refused' : 'nothing';
	await keepOldKeys(opened, taken);
	const isDone = await restoreAll(opened, ask);
	// Its sync can have brought more
	for (const old of taken) {
		const question = await questionOf(old, opened);
		if (question.vaults.length > 0) return question;
	}
	if ((await missingVaults()).length > 0 || (await isKeyMissing()))
		return 'more';
	return isDone && !(await isLeft(opened)) ? 'done' : 'here';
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
