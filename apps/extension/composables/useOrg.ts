import { computed, ref, shallowRef } from 'vue';
import {
	ApiError,
	type MemberDto,
	type OrgDto,
	type StoredRecord,
} from '@wirelock/client';
import { fingerprint } from '@wirelock/core';
import {
	acceptOwn,
	acceptPin,
	acceptVaultKey,
	asking,
	changedOf,
	noteMembers,
	readKnown,
	readVaults,
	type OrgWarning,
} from '../utils/orgKeys';
import * as requests from '../utils/orgs';
import { ORG, checkPin, isConfirmed, trustedKey } from '../utils/pins';
import { VAULT, StorageError } from '../utils/records';
import { report } from '../utils/report';
import { currentLogin, ownerOf } from '../utils/server';
import { createReplicaStore, discardChanges } from '../utils/serverArea';
import {
	ORGS,
	ORG_KEYS,
	readOrgs,
	type Ask,
	type PublicKey,
} from '../utils/sharedKeys';
import { statusItem } from '../utils/syncRunner';
import { useAuth } from './useAuth';
import { LossError } from './useServer';
import { useSync } from './useSync';

const { userKey, accountId } = useAuth();
const { start: startSync, warnings, waitingOrgs, refresh } = useSync();

// Singletons per page
// The code which was typed at the sign-up. Never stored: a closed window has forgotten
// it. `isOfOrg` false: the server has asked for it, so it can be one of its own.
const _code = shallowRef<{ code: string; isOfOrg: boolean }>();
const _orgs = shallowRef<OrgDto[]>([]);
const _chosen = ref<string>();
let started: Promise<void> | undefined;

// The one whose view shows
const _org = computed(
	() => _orgs.value.find(({ id }) => id === _chosen.value) ?? _orgs.value[0]
);

async function load() {
	const read = async () => (_orgs.value = (await readOrgs()).orgs);
	browser.storage.onChanged.addListener((changes, area) => {
		if (area === 'local' && (ORGS in changes || ORG_KEYS in changes))
			void read().catch(report);
	});
	await startSync();
	await read();
}
const start = (): Promise<void> => (started ??= load());

function unlocked() {
	if (!userKey.value || !accountId.value) throw new StorageError('locked');
	return { userKey: userKey.value, accountId: accountId.value };
}

// With the login whose copy is here, else nothing: the organisations are of that one
const ask: Ask = async (...request) => {
	const opened = unlocked();
	const { owner } = await statusItem.getValue();
	return asking(
		opened,
		owner ?? ownerOf(await currentLogin()),
		() => userKey.value === opened.userKey
	)(...request);
};

// The server has done it already: without an answer now, the next sync tells the rest
const follow = () => refresh().catch(report);

// The one to go on with now that the page is open, only once
async function takeCode(): Promise<string | undefined> {
	const { code, isOfOrg } = _code.value ?? {};
	_code.value = undefined;
	if (!code || isOfOrg) return code;
	return requests.readOffer(ask, code).then(
		() => code,
		(error: unknown) => {
			if (error instanceof ApiError && error.code === 'I-IV')
				return undefined;
			throw error;
		}
	);
}

// Whether there is something which the user can let pass. An own key which is gone gets a
// successor.
export const canAccept = ({ reason, key, vault }: OrgWarning): boolean =>
	reason === 'vaultKey' || reason === 'vaultOlder'
		? !!vault
		: reason === 'own' ||
			(!!key && ['changed', 'confirm', 'pins'].includes(reason));

// Lets pass exactly what `shown` names. `StorageError('changed')`: the server names
// something else by now.
async function accept(shown: OrgWarning): Promise<void> {
	const opened = unlocked();
	const { org, reason, key, vault } = shown;
	if (!canAccept(shown)) throw new StorageError('changed');
	if (vault) await acceptVaultKey(opened, org, vault);
	else if (reason === 'own' || reason === 'pins')
		await acceptOwn(opened, shown, key);
	else await acceptPin(opened, shown, key!);
	await follow();
}

// The fingerprints for a warning, made here from the keys: `known` is what counted until
// now, `others` what other devices of the person trust.
async function keysOf({ org: id, member, reason, key }: OrgWarning) {
	const opened = unlocked();
	const print = (publicKey?: string) =>
		publicKey ? fingerprint(publicKey) : undefined;
	const shown = await print(key?.publicKey);
	if (reason === 'own' || reason === 'pins') {
		const { own } = (await readOrgs()).states.get(id) ?? {};
		return { shown, known: await print(own?.publicKey), others: [] };
	}
	const known = await readKnown(opened, id);
	if (reason !== 'changed' || !known || typeof known === 'string')
		return { shown, known: undefined, others: [] };
	const subject = member ?? ORG;
	const pin = new Map(Object.entries(known.pins)).get(subject);
	const sides = new Map(Object.entries(known.sides)).get(subject) ?? [];
	return {
		shown,
		known: await print(pin && trustedKey(pin)),
		others: await Promise.all(
			sides
				.filter((side) => side !== key?.publicKey)
				.map((side) => fingerprint(side))
		),
	};
}

export type KeyState = 'compared' | 'seen' | 'new' | 'changed';

// What this device knows of the keys in an organisation. Undefined: nothing opens.
async function look(id: string) {
	const known = await readKnown(unlocked(), id);
	if (!known || typeof known === 'string') return undefined;
	const { own, pins } = known;
	const stateOf = (subject: string, key: PublicKey): KeyState => {
		const found = checkPin(pins, subject, key);
		if (found !== 'same') return found;
		return isConfirmed(pins, subject) ? 'compared' : 'seen';
	};
	const org = new Map(Object.entries(pins)).get(ORG);
	return {
		own: await fingerprint(own.publicKey),
		org:
			org && stateOf(ORG, org) !== 'changed'
				? {
						print: await fingerprint(trustedKey(org)),
						isCompared: isConfirmed(pins, ORG),
					}
				: undefined,
		stateOf,
	};
}

// One request, however many there are. If one has another key than before, a warning is
// there afterwards.
async function members(id: string): Promise<MemberDto[]> {
	const list = await requests.listMembers(ask, id);
	const hasChanged = async (all: MemberDto[]) => {
		const known = await readKnown(unlocked(), id);
		return (
			!!known &&
			typeof known !== 'string' &&
			changedOf(known, all).some(
				({ id: member, key }) =>
					!warnings.value.some(
						(w) =>
							w.org === id &&
							w.member === member &&
							w.key?.publicKey === key!.publicKey
					)
			)
		);
	};
	if (!(await hasChanged(list))) {
		await noteMembers(unlocked(), id, list);
		return list;
	}
	// Perhaps they have renewed it, and the pass learns that from them
	await follow();
	const now = await requests.listMembers(ask, id);
	await noteMembers(unlocked(), id, now);
	return now;
}

const vaultsHere = async (id: string): Promise<string[]> =>
	[...(await readVaults())].flatMap(([vault, { org }]) =>
		org === id ? [vault] : []
	);

// The vaults of the organisation on this device which the member reaches. `isAll`:
// the server has told it for each of them.
async function vaultsOf(
	id: string,
	{ id: member, role }: Pick<MemberDto, 'id' | 'role'>
): Promise<{ ids: string[]; isAll: boolean }> {
	const teams = _orgs.value.find((org) => org.id === id)?.teams ?? [];
	const isIn = (team: string) =>
		!!teams.find((one) => one.id === team)?.members.includes(member);
	const all = await vaultsHere(id);
	let isAll = true;
	const reaches = async (vault: string) => {
		const grants = await requests
			.listGrants(ask, vault)
			.catch((error: unknown) => {
				report(error);
				isAll = false;
				return [];
			});
		return grants.some(({ granteeType, granteeId }) =>
			granteeType === 'member'
				? granteeId === member
				: granteeType === 'team'
					? isIn(granteeId)
					: role !== 'member'
		);
	};
	// The first one alone: it may need a new proof, which is enough for the others
	const [first, ...others] = all;
	const found = first === undefined ? [] : [await reaches(first)];
	found.push(...(await Promise.all(others.map(reaches))));
	return {
		ids: all.filter((_, i) => found.at(i)),
		isAll,
	};
}

async function changeRole(id: string, member: string, role: requests.Role) {
	await requests.changeRole(ask, id, member, role);
	await follow();
}

async function remove(id: string, member: string) {
	await requests.removeMember(ask, id, member);
	await follow();
}

// `wl1:` keys of what waits here in the vaults of the organisation
async function unsentIn(id: string): Promise<string[]> {
	const { records, marks } = await createReplicaStore().read();
	const isInside = (record?: StoredRecord | null) =>
		!!record && (record.org ?? records.get(VAULT + record.v)?.org) === id;
	return [...marks].flatMap(([key, { base, sent, theirs }]) =>
		[records.get(key), base, sent, theirs?.record].some(isInside)
			? [key]
			: []
	);
}

// Syncs first. `LossError`: something is here which the server does not have, and which
// is not in `accepted`; that is dropped with the vaults.
async function leave(id: string, accepted: string[] = []): Promise<void> {
	const memberId = _orgs.value.find((org) => org.id === id)?.memberId;
	if (!memberId) throw new ApiError('NF', 404);
	await refresh();
	const unsent = await unsentIn(id);
	if (unsent.some((key) => !accepted.includes(key)))
		throw new LossError(new Map([['unsent', unsent]]));
	await requests.removeMember(ask, id, memberId);
	await follow();
	await discardChanges(unsent);
}

// The organisations whose org key nobody but this person holds, although others are in
// them. `isSure` false: it could not be found out.
// `only`: of this one.
async function lonely(
	only?: string
): Promise<{ name: string; isSure: boolean }[]> {
	const { orgs } = await readOrgs();
	const found = orgs
		.filter(({ id, orgKey }) => orgKey?.own && (!only || id === only))
		.map(async ({ id, name, memberId }) => {
			try {
				const others = (await requests.listMembers(ask, id)).filter(
					(member) => member.id !== memberId && !member.ending
				);
				if (others.length === 0) return [];
				const managers = others.filter(
					({ role, key }) => role !== 'member' && key
				);
				const waiting =
					managers.length > 0
						? await requests.withoutOrgKey(ask, id)
						: [];
				return managers.every((one) => waiting.includes(one.id))
					? [{ name, isSure: true }]
					: [];
			} catch (error) {
				report(error);
				return [{ name, isSure: false }];
			}
		});
	return (await Promise.all(found)).flat();
}

async function create(name: string): Promise<void> {
	const { id } = await requests.createOrg(ask, name);
	await follow();
	_chosen.value = id;
}

async function join(code: string): Promise<string> {
	const { id } = await requests.join(ask, code);
	await follow();
	_chosen.value = id;
	return id;
}

export function useOrg() {
	return {
		start,
		orgs: _orgs as Readonly<typeof _orgs>,
		org: _org,
		// Its id
		chosen: _chosen,
		warnings,
		waitingOrgs,
		keysOf,
		accept,
		look,
		members,
		vaultsHere,
		vaultsOf,
		changeRole,
		remove,
		leave,
		lonely,
		create,
		join,
		typedCode: _code,
		takeCode,
		readOffer: (code: string) => requests.readOffer(ask, code),
		invites: (id: string) => requests.listInvites(ask, id),
		invite: (id: string, body: Parameters<typeof requests.invite>[2]) =>
			requests.invite(ask, id, body),
		withdraw: (id: string, invite: string) =>
			requests.withdraw(ask, id, invite),
	};
}
