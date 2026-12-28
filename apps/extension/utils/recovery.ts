// The way back for somebody who has lost the master password and the recovery key:
// docs/protocol.md, "Recovery". What the server names is taken by `useAuth.ts` and only
// if a secret opens it.
import { ApiError, onServer, type StoredRecord } from '@wirelock/client';
import {
	CoreError,
	createAccount,
	openAccount,
	openRecovery,
	openVaultKey,
	releaseMembershipKey,
	wrapMembershipKey,
	wrapVaultKey,
	type UserKey,
} from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import { openOrg } from './orgVaults';
import * as requests from './orgs';
import { checkPin } from './pins';
import { VAULT, StorageError, readAccount } from './records';
import { currentLogin, prove, request } from './server';
import {
	copyAccountId,
	createReplicaStore,
	nextItem,
	offeredItem,
	serverArea,
	type NextAccess,
} from './serverArea';
import { openOwn, readOrgs, type Ask } from './sharedKeys';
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

async function rewrap(id: string, key: string, old: UserKey, own: UserKey) {
	const grant = { from: old.publicKey, key, version: 1 };
	const { raw } = await openVaultKey(id, grant, old);
	return wrapVaultKey(id, 1, raw, own, own.publicKey);
}

// Seals what hangs on the old key `keyId` to the one of the open account: exactly all that
// the server has of it, or nothing. What it has then comes with the next sync, also after
// a lost answer: `unsealVault`.
async function restore(
	opened: Opened,
	ask: Ask,
	keyId: number,
	old: UserKey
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
		const next: StoredRecord = {
			...record,
			key: await rewrap(id, record.key!, old, userKey),
		};
		delete next.sealed;
		await store.apply((now) =>
			JSON.stringify(now.records.get(key)) === JSON.stringify(record)
				? { records: new Map([[key, next]]) }
				: {}
		);
	}
	if (stopped) return;
	for (let attempt = 1; ; attempt++) {
		await syncInUse();
		const now = await store.read();
		const sealed = [...now.vaults.keys()].flatMap((id) => {
			const record = onServer(now, VAULT + id);
			return record?.sealed === keyId ? [{ id, key: record.key! }] : [];
		});
		const orgs = now.orgs.filter(
			({ resting, key }) => !resting && key?.userKeyId === keyId
		);
		if (sealed.length + orgs.length === 0) return;
		const { states } = await readOrgs();
		const body = {
			keyId,
			vaults: await Promise.all(
				sealed.map(async ({ id, key }) => ({
					id,
					key: await rewrap(id, key, old, userKey),
				}))
			),
			memberships: await Promise.all(
				orgs.map(async (org) => {
					const userId =
						states.get(org.id)?.userId ??
						(await requests.listMembers(ask, org.id)).find(
							({ id }) => id === org.memberId
						)!.userId;
					const key = await openOwn(org.id, org.key!, userId, old);
					if (!key) throw new CoreError('decrypt');
					const { keyId, wrap } = await wrapMembershipKey(
						...([userId, org.id, org.key!.keyId] as const),
						...([key, userKey] as const)
					);
					return { orgId: org.id, keyId, wrap };
				})
			),
		};
		try {
			await prove(old, await currentLogin(), keyId);
			await ask('POST', 'keys/me/restore', body);
		} catch (error) {
			// The set is another one by now, or an earlier try has arrived
			const isBehind =
				error instanceof ApiError &&
				['R-SET', 'NF'].includes(error.code);
			if (!isBehind || attempt === 3) throw error;
			continue;
		}
		await syncInUse();
		return;
	}
}

// Opens what was sealed before a recovery with the master password or the recovery key of
// that time. `wrong`: it opens none of the old records. `missing`: there are none.
export async function restoreAccess(
	opened: Opened,
	ask: Ask,
	secret: string
): Promise<'done' | 'wrong' | 'missing'> {
	const { sealed } = await createReplicaStore().read();
	if (sealed.length === 0) return 'missing';
	const found = new Map<number, UserKey>();
	for (const { keyId, record } of sealed)
		for (const kind of ['password', 'recovery'] as const) {
			if (found.has(keyId)) continue;
			const key = await openAccount(
				...([opened.accountId, record, kind, secret, keyId] as const)
			).catch((error: unknown) => {
				if (error instanceof CoreError && error.code === 'memory')
					throw error;
				// A damaged one, or not the one it should be
				return null;
			});
			if (key) found.set(keyId, key);
		}
	for (const [keyId, key] of found) await restore(opened, ask, keyId, key);
	return found.size > 0 ? 'done' : 'wrong';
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
