import { computed, ref, shallowRef } from 'vue';
import {
	ApiError,
	ORG,
	checkPin,
	isConfirmed,
	trustedKey,
	type MemberDto,
	type OrgDto,
	type Right,
} from '@wirelock/client';
import { fingerprint } from '@wirelock/core';
import {
	acceptOwn,
	acceptPin,
	acceptReleased,
	acceptStranger,
	acceptVaultKey,
	asking,
	changedOf,
	noteGivenUp,
	noteMembers,
	noteOrgKey,
	noteShared,
	readKnown,
	readVaults,
	type OrgWarning,
} from '../utils/orgKeys';
import * as requests from '../utils/orgs';
import * as settings from '../utils/orgSettings';
import * as teams from '../utils/orgTeams';
import * as sharing from '../utils/orgVaults';
import { StorageError } from '../utils/records';
import {
	isOnlyService,
	readProvisioner,
	removeProvisioner,
	startProvisioner,
} from '../utils/provisioner';
import * as recovery from '../utils/recovery';
import { report } from '../utils/report';
import { currentLogin, loginItem, ownerOf } from '../utils/server';
import { may, rightsOf } from '../utils/rights';
import { discardChanges, syncedVaults, unsentIn } from '../utils/serverArea';
import {
	ORGS,
	ORG_KEYS,
	isLost,
	readOrgs,
	readWithdrawn,
	type Ask,
	type PublicKey,
} from '../utils/sharedKeys';
import { statusItem } from '../utils/syncRunner';
import { wasPrivate } from './itemStore';
import { useAuth } from './useAuth';
import { useItems } from './useItems';
import { LossError } from './useServer';
import { useSync } from './useSync';

const { userKey, accountId } = useAuth();
const {
	start: startSync,
	warnings,
	waitingOrgs,
	refresh,
	refreshKeys,
} = useSync();

// Singletons per page
// The code which was typed at the sign-up. Never stored: a closed window has forgotten
// it. `isOfOrg` false: the server has asked for it, so it can be one of its own.
// `origin`: of that server, and no other one gets it.
const _code = shallowRef<{ code: string; isOfOrg: boolean; origin: string }>();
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
const ask: Ask = async (...args) => {
	const opened = unlocked();
	const { owner } = await statusItem.getValue();
	return asking(
		opened,
		owner ?? ownerOf(await currentLogin()),
		() => userKey.value === opened.userKey
	)(...args);
};
// Not by its short name: the auto-imports of WXT would take every `ask` elsewhere for it
export { ask as askWithProof };

// The server has done it already: without an answer now, the next sync tells the rest
const follow = () => refresh().catch(report);

// The one to go on with now that the page is open, only once
async function takeCode(): Promise<string | undefined> {
	const typed = _code.value;
	_code.value = undefined;
	if (!typed || (await loginItem.getValue())?.origin !== typed.origin)
		return undefined;
	const { code, isOfOrg } = typed;
	if (isOfOrg) return code;
	return requests.readOffer(ask, code).then(
		() => code,
		(error: unknown) => {
			if (error instanceof ApiError && error.code === 'I-IV')
				return undefined;
			// For another try
			_code.value = typed;
			throw error;
		}
	);
}

// Whether there is something which the user can let pass. An own key which is gone gets a
// successor.
export const canAccept = ({ reason, key, vault, sent }: OrgWarning): boolean =>
	(reason === 'stranger' && !!sent) ||
	(reason === 'vaultKey' || reason === 'vaultOlder'
		? !!vault
		: reason === 'own' ||
			(!!key &&
				['changed', 'confirm', 'pins', 'released'].includes(reason)));

// Lets pass exactly what `shown` names. `StorageError('changed')`: the server names
// something else by now.
async function accept(shown: OrgWarning): Promise<void> {
	const opened = unlocked();
	const { org, reason, key, vault } = shown;
	if (!canAccept(shown)) throw new StorageError('changed');
	if (reason === 'stranger') await acceptStranger(opened, shown);
	else if (vault) await acceptVaultKey(opened, org, vault);
	else if (reason === 'own' || reason === 'pins')
		await acceptOwn(opened, shown, key);
	else if (reason === 'released') await acceptReleased(opened, shown, key!);
	else await acceptPin(opened, shown, key!);
	void follow();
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
		// Nothing is given either, and the warning says why
		if (found === 'unusable') return 'changed';
		if (found !== 'same') return found;
		return isConfirmed(pins, subject) ? 'compared' : 'seen';
	};
	const org = new Map(Object.entries(pins)).get(ORG);
	return {
		own: await fingerprint(own.publicKey),
		org: org && {
			print: await fingerprint(trustedKey(org)),
			isCompared: isConfirmed(pins, ORG),
		},
		stateOf,
	};
}

// What the views have read and the pins do not know yet, by organisation: the newest
// list of each
const _read = new Map<string, MemberDto[]>();
// By member: the keys for which a sync was made, as they may have renewed theirs. Only for
// the first few, or a server which names another one each time would keep it going.
const _asked = new Map<string, Set<string>>();
const MAX_ASKED = 3;
let noting: Promise<void> | undefined;

async function noteAll() {
	for (;;) {
		const [next] = _read;
		if (!next) return;
		const [id, list] = next;
		_read.delete(id);
		const known = await readKnown(unlocked(), id);
		if (!known || typeof known === 'string') continue;
		let isNew = false;
		for (const { id: member, key } of changedOf(known, list)) {
			const asked = _asked.get(member) ?? new Set();
			if (asked.has(key!.publicKey) || asked.size >= MAX_ASKED) continue;
			_asked.set(member, asked.add(key!.publicKey));
			isNew = true;
		}
		// The pass learns from them whether they have
		if (isNew) await refreshKeys().catch(report);
		await noteMembers(unlocked(), id, list, () =>
			requests.listMembers(ask, id)
		);
	}
}

// One request, however many there are. Whoever is new is remembered afterwards, and if
// one has another key than before, a warning comes: both can take as long as a pass.
async function everyone(id: string): Promise<MemberDto[]> {
	const list = await requests.listMembers(ask, id);
	_read.set(id, list);
	noting ??= noteAll()
		.catch(report)
		.finally(() => (noting = undefined));
	return list;
}
const orgOf = async (id?: string) =>
	(await readOrgs()).orgs.find((one) => one.id === id);
// Without the provisioner, which is no person
async function members(id: string): Promise<MemberDto[]> {
	const list = await everyone(id);
	const org = await orgOf(id);
	return list.filter((one) => !isOnlyService(org, one));
}

// Who has access to a vault, as the server says it
async function sharedWith(vault: string) {
	const id = (await readVaults()).get(vault)?.org;
	const org = await orgOf(id);
	if (!org) throw new StorageError('noVault');
	// One after the other: the first may need a new proof
	const grants = await requests.listGrants(ask, vault);
	const isNamed = (id: string) =>
		grants.some(
			(one) => one.granteeType === 'member' && one.granteeId === id
		);
	// The provisioner has no grant of its own
	const people = (await everyone(org.id)).filter(
		(one) => isNamed(one.id) || !isOnlyService(org, one)
	);
	return { org, grants, people };
}
export type SharedWith = Awaited<ReturnType<typeof sharedWith>>;

const vaultsHere = async (id: string): Promise<string[]> =>
	[...(await readVaults())].flatMap(([vault, { org }]) =>
		org === id ? [vault] : []
	);

// Those on this device, or only of one organisation, which do not open. `name`: as it was
// last read here, else the beginning of its id. Without `closed` it can still open by itself.
export interface ClosedVault {
	id: string;
	name: string;
	closed?: sharing.Closed;
}
async function closedVaults(only?: string): Promise<ClosedVault[]> {
	const open = new Set(useItems().vaults.value.map(({ id }) => id));
	const closed = [...(await readVaults())].filter(
		([id, { org }]) => org && (!only || org === only) && !open.has(id)
	);
	const found = new Map<
		string,
		Awaited<ReturnType<typeof sharing.readClosed>>
	>();
	for (const org of new Set(closed.map(([, vault]) => vault.org!)))
		found.set(org, await sharing.readClosed(unlocked(), org));
	return closed.map(([id, { org }]) => {
		const { closed, names } = found.get(org!)!;
		const why = closed.get(id);
		return {
			...{ id, name: names.get(id) ?? id.slice(0, 8) },
			...(why && { closed: why }),
		};
	});
}

const AT_ONCE = 5;
// The vaults of the organisation on this device which the member reaches. `isAll`:
// the server has told it for each of them.
async function vaultsOf(
	id: string,
	{ id: member, role }: Pick<MemberDto, 'id' | 'role'>
): Promise<{ ids: string[]; isAll: boolean }> {
	const org = _orgs.value.find((one) => one.id === id);
	const isWay = sharing.wayOf(org, { id: member, role });
	return vaultsWith(await vaultsHere(id), (grants) => grants.some(isWay));
}

// Those of `all` with such grants. `isAll`: the server has told it for each of them.
async function vaultsWith(
	all: string[],
	isOne: (grants: requests.Grant[], vault: string) => boolean
): Promise<{ ids: string[]; isAll: boolean }> {
	let isAll = true;
	// The server wants no more requests for now
	let isOver = false;
	const look = async (vault: string) => {
		if (isOver) return false;
		return requests.listGrants(ask, vault).then(
			(grants) => isOne(grants, vault),
			(error: unknown) => {
				report(error);
				isAll = false;
				isOver ||= error instanceof ApiError && error.code === 'RL';
				return false;
			}
		);
	};
	// The first one alone: it may need a new proof, which is enough for the others
	const found: boolean[] = [];
	for (let n = 0; n < all.length;) {
		const some = all.slice(n, n + (n === 0 ? 1 : AT_ONCE));
		found.push(...(await Promise.all(some.map(look))));
		n += some.length;
	}
	return {
		ids: all.filter((_, i) => found.at(i)),
		isAll,
	};
}

// For a warning about a vault: its name as this device has last read it, with a key which
// it had accepted, and how many changes wait here for it
async function vaultOf({ org, vault, reason }: OrgWarning) {
	if (!vault) return undefined;
	const known = await readKnown(unlocked(), org);
	const anchors =
		known && typeof known !== 'string' ? known.anchors.now : undefined;
	return {
		name: anchors?.get(vault.id)?.name || undefined,
		// From whom this device does not know
		called:
			reason === 'stranger'
				? await sharing.nameByStranger(unlocked(), org, vault.id)
				: undefined,
		waiting: (await unsentIn({ vaults: [vault.id] })).length,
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

// Syncs first. `LossError`: something is here which the server does not have, and which
// is not in `accepted`; that is dropped with the vaults.
async function leave(id: string, accepted: string[] = []): Promise<void> {
	const memberId = _orgs.value.find((org) => org.id === id)?.memberId;
	if (!memberId) throw new ApiError('NF', 404);
	await refresh();
	const unsent = await unsentIn({ org: id });
	if (unsent.some((key) => !accepted.includes(key)))
		throw new LossError(new Map([['unsent', unsent]]));
	await requests.removeMember(ask, id, memberId);
	await follow();
	await discardChanges(unsent);
}

// Before the way `lost` to `vault`, or to all vaults, is closed or no longer lets anybody
// write. `LossError`: this person has something unsent there which is not in `accepted`,
// and the server would not take it from them afterwards. That is not dropped: it waits here
// until they have access again.
async function sendFirst(
	org: string | undefined,
	lost: { type: 'member' | 'team' | 'org'; id: string },
	{ vault: only, accepted = [] }: { vault?: string; accepted?: string[] }
): Promise<void> {
	const own = () => _orgs.value.find(({ id }) => id === org);
	const reached = async () =>
		[...(await readVaults())].flatMap(([id, vault]) =>
			vault.org === org &&
			(!only || id === only) &&
			vault.via === lost.type &&
			(lost.type === 'member'
				? own()?.memberId === lost.id
				: lost.type === 'org' || vault.team === lost.id)
				? [id]
				: []
		);
	if ((await unsentIn({ vaults: await reached() })).length === 0) return;
	await follow();
	const unsent: string[] = [];
	for (const id of await reached()) {
		const keys = await unsentIn({ vaults: [id] });
		if (keys.length === 0) continue;
		const rights: Right[] = ['write', 'manage'];
		// Not known: better a question too many
		const isLeft = await sharing
			.isLeft(...([ask, own()!, id, lost, rights] as const))
			.catch(report);
		if (!isLeft) unsent.push(...keys);
	}
	if (unsent.some((key) => !accepted.includes(key)))
		throw new LossError(new Map([['unsent', [...new Set(unsent)]]]));
}

// The others in an organisation, and those of them who have its key as far as this
// person can see it: only its holders are told who still waits for it
async function othersIn(org: OrgDto) {
	const { id, memberId, orgKey } = org;
	const others = (await requests.listMembers(ask, id)).filter(
		(member) =>
			member.id !== memberId &&
			!member.ending &&
			!isOnlyService(org, member)
	);
	const managers = others.filter(({ role, key }) => role !== 'member' && key);
	const waiting =
		orgKey?.own && managers.length > 0
			? await requests.withoutOrgKey(ask, id)
			: [];
	const holders = managers.filter((one) => !waiting.includes(one.id));
	return { others, holders };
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
		.map(async (org) => {
			const { name } = org;
			try {
				const { others, holders } = await othersIn(org);
				return others.length > 0 && holders.length === 0
					? [{ name, isSure: true }]
					: [];
			} catch (error) {
				report(error);
				return [{ name, isSure: false }];
			}
		});
	return (await Promise.all(found)).flat();
}

// The shared vaults which nobody but this person can manage: with their keys nobody can
// share or renew them any more
async function onlyMine(): Promise<{ ids: string[]; isAll: boolean }> {
	const { orgs } = await readOrgs();
	const all = [...(await readVaults())];
	const synced = await syncedVaults();
	const found = { ids: [] as string[], isAll: true };
	for (const org of orgs) {
		const mine = all.flatMap(([id, vault]) =>
			vault.org === org.id &&
			!wasPrivate(id) &&
			may(rightsOf(vault, synced.has(id)), 'manage')
				? [id]
				: []
		);
		if (mine.length === 0) continue;
		const people = await othersIn(org).catch((error: unknown) => {
			report(error);
			return undefined;
		});
		if (!people) {
			found.isAll = false;
			continue;
		}
		const { others, holders } = people;
		const isOther = (id: string) => others.some((one) => one.id === id);
		const { ids, isAll } = await vaultsWith(
			mine,
			(grants) =>
				!grants.some(
					({ right, granteeType, granteeId }) =>
						right === 'manage' &&
						(granteeType === 'member'
							? isOther(granteeId)
							: granteeType === 'org'
								? holders.length > 0
								: org.teams
										?.find(({ id }) => id === granteeId)
										?.members.some(isOther))
				)
		);
		found.ids.push(...ids);
		found.isAll &&= isAll;
	}
	return found;
}

// Whatever came of it: the next click needs what the server has now
const following = <T>(task: Promise<T>): Promise<T> => task.finally(follow);

// What was private when the page has shown it is no vault which the user shares: see
// `isTurned`
function checkShared(vault: string) {
	if (wasPrivate(vault)) throw new StorageError('right');
}

// For one form: called again after a failure, it goes on with the same vault. `name`: what
// it is called by now, which is that of the first try if it could not get another one.
function startVault(
	org: string
): (name: string) => Promise<{ id: string; name: string }> {
	const make = sharing.startVault(unlocked(), ask, org);
	let first: string | undefined;
	return async (name) => {
		first ??= name;
		const id = await following(make(name));
		// The one from before a lost answer
		if (name !== first)
			try {
				await useItems().renameVault(id, name);
				first = name;
			} catch (error) {
				report(error);
			}
		return { id, name: first };
	};
}

// `key`: exactly the one which was shown. `isCompared`: the user says that it is the one
// of this person.
async function share(
	vault: string,
	to: sharing.Grantee,
	right: Right,
	key: PublicKey,
	{
		isCompared = false,
		accepted,
	}: { isCompared?: boolean; accepted?: string[] } = {}
): Promise<void> {
	checkShared(vault);
	const opened = unlocked();
	const org = (await readVaults()).get(vault)?.org;
	if (right === 'read') await sendFirst(org, to, { vault, accepted });
	await following(sharing.share(opened, ask, vault, to, right, key));
	if (to.type === 'member')
		void noteShared(opened, org!, to.id, key, isCompared).catch(report);
}

async function changeRight(
	...[vault, to, right, accepted]: [
		...[vault: string, to: sharing.Grantee, right: Right],
		accepted?: string[],
	]
) {
	checkShared(vault);
	if (right === 'read') {
		const org = (await readVaults()).get(vault)?.org;
		await sendFirst(org, to, { vault, accepted });
	}
	await following(sharing.changeRight(unlocked(), ask, vault, to, right));
}

async function takeAway(
	vault: string,
	from: sharing.Grantee,
	accepted?: string[]
) {
	checkShared(vault);
	const org = (await readVaults()).get(vault)?.org;
	await sendFirst(org, from, { vault, accepted });
	return following(sharing.takeAway(unlocked(), ask, vault, from));
}

// See `WithdrawnTeams.vue`. The next pass goes on with the key of the team.
async function allowTeam(org: string, vault: string, team: string) {
	await sharing.allowTeam(unlocked(), org, vault, team);
	void refreshKeys().catch(report);
}

// The teams whose key this device can open: only with them it can share something
const openTeams = async (org: string): Promise<string[]> => {
	const { keys } = await sharing.openOrg(unlocked(), org);
	return [...new Set([...keys.teams.keys(), ...keys.forOrg.keys()])];
};

// From whom this device has taken the vault away: see `granteeName`
async function withdrawnOf(vault: string): Promise<string[]> {
	const opened = unlocked();
	const org = (await readVaults()).get(vault)?.org ?? '';
	const known = await readKnown(opened, org);
	return known && typeof known !== 'string'
		? (await readWithdrawn(opened, org, known))(vault)
		: [];
}

// What the server has of a change to a team by now, after an answer which was lost.
// Without `error` that is all of it.
async function settled(
	...[org, team, { done, error }, { name, added, removed }]: [
		...[org: string, team: string],
		result: Awaited<ReturnType<typeof teams.changeTeam>>,
		change: teams.TeamChange,
	]
) {
	const now = (await readOrgs()).orgs
		.find(({ id }) => id === org)
		?.teams?.find(({ id }) => id === team);
	if (!now) return { done, error };
	const isIn = (id: string) => now.members.includes(id);
	const all = {
		isRenamed: done.isRenamed || (name !== undefined && now.name === name),
		added: added
			.map(({ id }) => id)
			.filter((id) => done.added.includes(id) || isIn(id)),
		removed: removed.filter((id) => done.removed.includes(id) || !isIn(id)),
	};
	const isAll =
		(name === undefined || all.isRenamed) &&
		all.added.length === added.length &&
		all.removed.length === removed.length;
	return { done: all, error: isAll ? undefined : error };
}

// For one form: called again after a failure, it goes on with the same team. Without
// `team` it makes one. It never throws: some of it can be done already. `LossError` as
// `error`: see `sendFirst`.
function saveTeam(org: string, team?: string) {
	const opened = unlocked();
	const make = teams.startTeam(opened, ask, org);
	let id = team;
	async function run(
		{ isIn, ...change }: teams.TeamChange & { isIn: boolean },
		accepted?: string[]
	) {
		const next = { ...change };
		const { memberId = '' } =
			_orgs.value.find((one) => one.id === org) ?? {};
		if (id && change.removed.includes(memberId))
			await sendFirst(org, { type: 'team', id }, { accepted });
		if (!id) {
			const { name = '' } = change;
			const made = await make(name, isIn);
			id = made.id;
			// It can be that of an earlier try, whose answer was lost
			if (made.name === name) delete next.name;
			if (made.isIn && !isIn)
				next.removed = [...next.removed, made.me.id];
			if (!made.isIn && isIn) next.added = [...next.added, made.me];
		}
		const result = await teams.changeTeam(opened, ask, org, id, next);
		return { result, next };
	}
	return async (...change: Parameters<typeof run>) => {
		try {
			const { result, next } = await following(run(...change));
			return {
				id,
				...(isLost(result.error)
					? await settled(org, id!, result, next)
					: result),
			};
		} catch (error) {
			return { id, done: teams.NOTHING, error };
		}
	};
}

async function leaveTeam(
	org: string,
	team: string,
	accepted?: string[]
): Promise<void> {
	const { memberId } = _orgs.value.find(({ id }) => id === org) ?? {};
	if (!memberId) throw new ApiError('NF', 404);
	const change = { isIn: false, added: [], removed: [memberId] };
	const { error } = await saveTeam(org, team)(change, accepted);
	if (error) throw error as Error;
}

// Those of them on this device
const vaultsWithTeam = async (org: string, team: string) =>
	vaultsWith(await vaultsHere(org), (grants) =>
		grants.some(
			({ granteeType, granteeId }) =>
				granteeType === 'team' && granteeId === team
		)
	);

// The members of a team who still wait for its key, as far as this person sees it
const waitingFor = async (org: string, team: string): Promise<string[]> =>
	(await requests.listRequests(ask, org)).flatMap((one) =>
		one.kind === 'team_key' && one.teamId === team ? [one.memberId] : []
	);

// Of others in the organisation who have lost their access, for the holders of its key
const recoveries = (id: string) => requests.listRecoveries(ask, id);

// `shown`: exactly what the user has compared. `StorageError('changed')`: this device knows
// another key of the member, or has not remembered one yet.
async function release(id: string, shown: requests.RecoveryRequest) {
	await following(recovery.approve(unlocked(), ask, id, shown));
}

// Asks the admins for the own membership key again
const askAgain = (id: string) => following(requests.askRecovery(ask, id));

// Gives up the own membership key, which does not open any more. The next pass makes
// another one: whoever shares something has to do that anew.
async function giveUpKey(id: string): Promise<void> {
	const opened = unlocked();
	await requests.giveUpKey(ask, id);
	await noteGivenUp(opened, id);
	await follow();
}

const setRecovery = (id: string, on: boolean) =>
	following(requests.setPolicy(ask, id, { recovery: on }));

// Without the first rule there is nothing for the other one: both go together
async function setSeeAll(
	id: string,
	adminsSeeAll: boolean,
	accepted?: string[]
): Promise<unknown> {
	if (!adminsSeeAll) await sendFirst(id, { type: 'org', id }, { accepted });
	const org = _orgs.value.find((one) => one.id === id);
	return following(
		requests.setPolicy(ask, id, {
			adminsSeeAll,
			...(!adminsSeeAll && org?.recovery && { recovery: false }),
		})
	);
}

// The access is for the key which the organisation has now, so that comes first
async function makeProvisioner(id: string): Promise<string> {
	await refresh();
	return startProvisioner(unlocked(), ask, id);
}

async function replaceOrgKey(id: string): Promise<void> {
	const opened = unlocked();
	const key = await following(settings.replaceOrgKey(opened, ask, id));
	void noteOrgKey(opened, id, key).then(follow).catch(report);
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
		vaultOf,
		accept,
		look,
		members,
		everyone,
		vaultsHere,
		closedVaults,
		vaultsOf,
		changeRole,
		remove,
		leave,
		lonely,
		onlyMine,
		startVault,
		share,
		openTeams,
		withdrawnFrom: withdrawnOf,
		sharedWith,
		changeRight,
		takeAway,
		allowTeam,
		rename: (id: string, name: string) =>
			following(requests.renameOrg(ask, id, name)),
		removeOrg: (id: string) => following(requests.deleteOrg(ask, id)),
		setSeeAll,
		setRecovery,
		recoveries,
		release,
		deny: (id: string) => following(requests.denyRecovery(ask, id)),
		askAgain,
		giveUpKey,
		provisioner: (id: string) => readProvisioner(ask, id),
		makeProvisioner,
		removeProvisioner: (id: string) =>
			following(removeProvisioner(ask, id)),
		replaceOrgKey,
		saveTeam,
		leaveTeam,
		removeTeam: (team: string) => following(requests.deleteTeam(ask, team)),
		vaultsWithTeam,
		waitingFor,
		clearExposure: (vault: string, at: number) =>
			following(requests.clearExposure(ask, vault, at)),
		replaceTeamKey: (id: string, team: string) =>
			following(settings.replaceTeamKey(unlocked(), ask, id, team)),
		audit: (id: string, of?: Parameters<typeof requests.readAudit>[2]) =>
			requests.readAudit(ask, id, of),
		create,
		join,
		typedCode: _code,
		takeCode,
		readOffer: (code: string) => requests.readOffer(ask, code),
		invites: (id: string) => requests.listOrgInvites(ask, id),
		invite: (id: string, body: Parameters<typeof requests.invite>[2]) =>
			requests.invite(ask, id, body),
		withdraw: (id: string, inviteId: string) =>
			requests.withdraw(ask, id, inviteId),
	};
}
