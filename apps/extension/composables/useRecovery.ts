// The way back into the own account with the help of an admin, and what every other device
// of the person says to it: `utils/recovery.ts`
import { computed, ref, shallowRef, watch } from 'vue';
import type { KeysDto } from '@wirelock/client';
import { fingerprint } from '@wirelock/core';
import * as recovery from '../utils/recovery';
import { report } from '../utils/report';
import { StorageError } from '../utils/records';
import {
	nextItem,
	offeredItem,
	oldKeysItem,
	trustedItem,
	type NextAccess,
} from '../utils/serverArea';
import { useAuth } from './useAuth';
import { useItems } from './useItems';
import { askWithProof, useOrg } from './useOrg';
import { useServer } from './useServer';

const { userKey, accountId } = useAuth();
const { status, start: startServer } = useServer();
const { start: startOrgs, orgs } = useOrg();
const { lockedVaults } = useItems();

// docs/protocol.md: so long the server keeps a request
const DAYS_MS = 7 * 24 * 60 * 60_000;

// `denied`: the server does not name it any more. Nobody can tell whether an admin has
// denied it or another device has withdrawn it.
export type AskState = 'waiting' | 'denied' | 'expired' | 'off' | 'left';
export interface Asked {
	id: string;
	org: string;
	name: string;
	at: number;
	state: AskState;
}

// Singletons per page
const _next = shallowRef<NextAccess | null>(null);
const _offered = shallowRef<KeysDto | null>(null);
const _trusted = ref<string | null>(null);
// The `keyId` of the old keys which are here
const _held = shallowRef<number[]>([]);
// `missingVaults`
const _missing = shallowRef<string[]>([]);
let started: Promise<void> | undefined;

async function load() {
	nextItem.watch((value) => (_next.value = value));
	offeredItem.watch((value) => (_offered.value = value));
	trustedItem.watch((value) => (_trusted.value = value));
	const hold = (now: { keyId: number }[] | null) =>
		(_held.value = (now ?? []).map(({ keyId }) => keyId));
	oldKeysItem.watch(hold);
	_next.value = await nextItem.getValue();
	_offered.value = await offeredItem.getValue();
	_trusted.value = await trustedItem.getValue();
	hold(await oldKeysItem.getValue());
	await startServer();
	await startOrgs();
	const look = async () => (_missing.value = await recovery.missingVaults());
	watch([_held, lockedVaults, () => status.value.syncedAt], () =>
		look().catch(report)
	);
	await look();
}
const start = (): Promise<void> => (started ??= load());

const isOwn = (publicKey?: string) =>
	!!publicKey && _next.value?.record.publicKey === publicKey;

// What the server says about the account. `foreign`: another key waits there than the one
// of this device. `released`: the account has another key now, and only the new master
// password can tell whether it is the right one. `behind`: the server has an earlier account
// than this device, or another one, and takes no new access from here.
const _way = computed<'released' | 'foreign' | 'own' | 'behind' | undefined>(
	() => {
		const { keys, recovery } = status.value;
		if (keys === 'other') return 'behind';
		const publicKey = recovery?.next?.publicKey;
		// Also after a release whose password was lost again
		if (isOwn(publicKey)) return 'own';
		if (keys === 'recovered') return 'released';
		return publicKey ? 'foreign' : undefined;
	}
);
const _isOwnRelease = computed(() => isOwn(_offered.value?.record.publicKey));

const _asked = computed(() => {
	const { syncedAt = 0, recovery } = status.value;
	const open = new Set(recovery?.requests.map(({ id }) => id));
	const mine = _next.value?.requests ?? [];
	// The answer to a request can be lost, and it waits there all the same
	const others =
		_way.value === 'own'
			? recovery!.requests
					.filter(({ id }) => !mine.some((one) => one.id === id))
					.map(({ id, org, since }) => ({ id, org, at: since }))
			: [];
	const all = [
		...mine.filter(({ org }) => !others.some((one) => one.org === org)),
		...others,
	];
	return all.map((request): Asked => {
		const org = orgs.value.find(({ id }) => id === request.org);
		const stateOf = (): AskState => {
			// No sync since
			if (open.has(request.id) || syncedAt <= request.at)
				return 'waiting';
			if (Date.now() - request.at >= DAYS_MS) return 'expired';
			if (!org || org.resting) return 'left';
			return org.recovery ? 'denied' : 'off';
		};
		const name = org?.name ?? request.org.slice(0, 8);
		return { ...request, name, state: stateOf() };
	});
});

// Those which could help
const restoring = computed(() =>
	orgs.value.filter(({ recovery, resting, key }) =>
		Boolean(recovery && !resting && key)
	)
);
const _helpers = computed(() =>
	restoring.value.filter(({ recoverable }) => recoverable !== false)
);
// The own key was never stored for them, or an outdated one
const _unable = computed(() =>
	restoring.value.filter(({ recoverable }) => recoverable === false)
);

// Whether there is anything to say to somebody who has lost both secrets, but how to begin
// anew
const _hasWay = computed(
	() => restoring.value.length > 0 || !!_way.value || _asked.value.length > 0
);

// Whether this device has the old key for `keyId`, so nobody has to enter it again
const isHeld = (keyId: number) => _held.value.includes(keyId);

// What an open device says to a request: since when, and to whom. `isOwn`: this one has
// made it.
const _alarm = computed(() => {
	const { next, requests } = status.value.recovery ?? {};
	if (!next || status.value.keys === 'recovered') return undefined;
	return {
		...{ since: next.since, publicKey: next.publicKey },
		isOwn: isOwn(next.publicKey),
		orgs: (requests ?? []).map(
			(request) =>
				orgs.value.find(({ id }) => id === request.org)?.name ??
				request.org.slice(0, 8)
		),
	};
});

function unlocked() {
	if (!userKey.value || !accountId.value) throw new StorageError('locked');
	return { userKey: userKey.value, accountId: accountId.value };
}

export function useRecovery() {
	return {
		start: () => start().catch(report),
		way: _way,
		isOwnRelease: _isOwnRelease,
		asked: _asked,
		helpers: _helpers,
		unable: _unable,
		hasWay: _hasWay,
		alarm: _alarm,
		// This device has made a new access which is not in use yet
		isMade: computed(() => !!_next.value),
		// Whether the old access may be entered: this device has made the account which is
		// open, or its fingerprint was compared
		isTrusted: computed(
			() => !!userKey.value && _trusted.value === userKey.value.publicKey
		),
		// `publicKey`: of the fingerprint which the user has seen
		trust: async (publicKey: string) => {
			if (unlocked().userKey.publicKey !== publicKey)
				throw new StorageError('changed');
			await trustedItem.setValue(publicKey);
		},
		isHeld,
		// Also where the vaults can be read already
		missing: _missing,
		isOpenHere: computed(
			() => _held.value.length > 0 && _missing.value.length === 0
		),
		// Only of the key which this device has made
		print: async () =>
			_next.value && (await fingerprint(_next.value.record.publicKey)),
		make: recovery.makeNext,
		send: recovery.askForHelp,
		// With the key which this device has made already
		async again(org: string) {
			if (!_next.value) throw new StorageError('changed');
			const failed = await recovery.askForHelp(_next.value, [org]);
			if (failed.has(org)) throw failed.get(org);
		},
		withdraw: recovery.withdrawAll,
		stop: () => recovery.stopNext(askWithProof),
		// `answers`: to the questions which it has returned
		restore: (secret: string, answers?: recovery.OldAnswer[]) =>
			recovery.restoreAccess(unlocked(), askWithProof, secret, answers),
	};
}
