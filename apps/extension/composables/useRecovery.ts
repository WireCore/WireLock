// The way back into the own account with the help of an admin, and what every other device
// of the person says to it: `utils/recovery.ts`
import { computed, shallowRef } from 'vue';
import type { KeysDto } from '@wirelock/client';
import { fingerprint } from '@wirelock/core';
import * as recovery from '../utils/recovery';
import { report } from '../utils/report';
import { StorageError } from '../utils/records';
import { nextItem, offeredItem, type NextAccess } from '../utils/serverArea';
import { useAuth } from './useAuth';
import { askWithProof, useOrg } from './useOrg';
import { useServer } from './useServer';

const { userKey, accountId } = useAuth();
const { status, start: startServer } = useServer();
const { start: startOrgs, orgs } = useOrg();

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
let started: Promise<void> | undefined;

async function load() {
	nextItem.watch((value) => (_next.value = value));
	offeredItem.watch((value) => (_offered.value = value));
	_next.value = await nextItem.getValue();
	_offered.value = await offeredItem.getValue();
	await startServer();
	await startOrgs();
}
const start = (): Promise<void> => (started ??= load());

const isOwn = (publicKey?: string) =>
	!!publicKey && _next.value?.record.publicKey === publicKey;

// What the server says about the account. `foreign`: another key waits there than the one
// of this device. `released`: the account has another key now, and only the new master
// password can tell whether it is the right one.
const _way = computed<'released' | 'foreign' | 'own' | undefined>(() => {
	const { keys, recovery } = status.value;
	if (keys === 'recovered') return 'released';
	const publicKey = recovery?.next?.publicKey;
	if (!publicKey) return undefined;
	return isOwn(publicKey) ? 'own' : 'foreign';
});
const _isOwnRelease = computed(() => isOwn(_offered.value?.record.publicKey));

const _asked = computed(() => {
	const { syncedAt = 0, recovery } = status.value;
	const open = new Set(recovery?.requests.map(({ id }) => id));
	return (_next.value?.requests ?? []).map((request): Asked => {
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

// Those which can help
const _helpers = computed(() =>
	orgs.value.filter(({ recovery, resting, key }) =>
		Boolean(recovery && !resting && key)
	)
);

// Whether there is anything to say to somebody who has lost both secrets, but how to begin
// anew
const _hasWay = computed(
	() =>
		_helpers.value.length > 0 ||
		!!_way.value ||
		(_next.value?.requests.length ?? 0) > 0
);

// What an open device says to a request: since when, and to whom. `isOwn`: this one has
// made it.
const _alarm = computed(() => {
	const { next, requests } = status.value.recovery ?? {};
	if (!next || status.value.keys === 'recovered') return undefined;
	return {
		since: next.since,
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
		hasWay: _hasWay,
		alarm: _alarm,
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
		restore: (secret: string) =>
			recovery.restoreAccess(unlocked(), askWithProof, secret),
	};
}
