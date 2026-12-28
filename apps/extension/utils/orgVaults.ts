// What a person does with the vaults of an organisation: make one, and say who gets
// access. Each is one request and never waits for the pass over the keys, which can
// take minutes. The rules are in docs/format.md, "Pinned public keys" and what follows.
import {
	ApiError,
	ORG,
	checkPin,
	isConfirmed,
	type MemberDto,
	type OrgDto,
	type Right,
} from '@wirelock/client';
import {
	createSharedVault,
	hashVaultKey,
	proveGrant,
	wrapVaultKey,
	type KeyPair,
} from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import { moveAnchor } from './anchors';
import { orgReportItem, readKnown, readVaults } from './orgKeys';
import * as requests from './orgs';
import { StorageError } from './records';
import { report } from './report';
import { may, rightsOf } from './rights';
import { syncedVaults } from './serverArea';
import {
	isRefusal,
	openAll,
	openKeys,
	openShared,
	readOrgs,
	saveAnchors,
	type Ask,
	type Keys,
	type Known,
	type PublicKey,
} from './sharedKeys';
import { isOffline } from './syncRunner';

export interface Grantee {
	type: 'member' | 'team';
	id: string;
}
export const granteeName = ({ type, id }: Grantee) => `${type}:${id}`;

// Whether a grant is a way to the vault for this member
export const wayOf =
	(org: OrgDto | undefined, { id, role }: Pick<MemberDto, 'id' | 'role'>) =>
	({ granteeType, granteeId }: requests.Grant): boolean =>
		granteeType === 'member'
			? granteeId === id
			: granteeType === 'team'
				? !!org?.teams
						?.find((team) => team.id === granteeId)
						?.members.includes(id)
				: role !== 'member';

interface OpenOrg {
	org: OrgDto;
	known: Known;
	keys: Keys;
}

export async function openOrg(opened: Opened, id: string): Promise<OpenOrg> {
	const org = (await readOrgs()).orgs.find((other) => other.id === id);
	if (!org) throw new ApiError('NF', 404);
	const known = await readKnown(opened, id);
	if (!known || typeof known === 'string' || org.resting)
		throw new StorageError('closed');
	return { org, known, keys: await openKeys(org, known) };
}

// The organisation of a vault which this person manages
async function openManaged(opened: Opened, id: string) {
	const vault = (await readVaults()).get(id);
	if (!vault?.org) throw new StorageError('noVault');
	const rights = rightsOf(vault, (await syncedVaults()).has(id));
	if (!may(rights, 'manage')) throw new StorageError('right');
	return { vault, ...(await openOrg(opened, vault.org)) };
}

// The key of a team as this device has opened it, which it has to for sharing with it
export const teamKey = (
	{ teams, forOrg }: Keys,
	id: string
): KeyPair | undefined => teams.get(id) ?? forOrg.get(id);

// The key of the organisation, if something may be sealed to it right now
export const orgToSeal = (
	{ adminsSeeAll, orgKey }: OrgDto,
	pins: Known['pins']
): PublicKey | undefined =>
	adminsSeeAll &&
	orgKey &&
	!orgKey.stale &&
	checkPin(pins, ORG, orgKey) === 'same' &&
	isConfirmed(pins, ORG)
		? orgKey
		: undefined;

// Makes one vault, however often it is called after a failure. Its key and name are
// remembered before anything is sent: a server which answers with another key is
// noticed. Of a vault which never came about that stays, and shows nowhere.
export function startVault(
	opened: Opened,
	ask: Ask,
	id: string
): (name: string) => Promise<string> {
	let made: Awaited<ReturnType<typeof createSharedVault>> | undefined;
	let isSent = false;
	return async (name) => {
		let isSecond = false;
		for (;;) {
			const { org, known } = await openOrg(opened, id);
			const { key: me, anchors, pins } = known;
			made ??= await createSharedVault(name);
			const { id: vault, key, raw, name: sealed } = made;
			moveAnchor(anchors, vault, {
				...{ version: 1, hash: await hashVaultKey(vault, 1, raw) },
				...{ lineage: {}, name },
			});
			if (!(await saveAnchors(opened, id, known))) continue;
			const wrapFor = (to: string) => wrapVaultKey(vault, 1, raw, me, to);
			const { publicKey } = me;
			const own = { type: 'member' as const, id: org.memberId };
			const grants: object[] = [
				{
					...{ granteeType: 'member', granteeId: org.memberId },
					...{
						keyId: known.own.keyId,
						keyVersion: 1,
						from: publicKey,
					},
					right: 'manage',
					wrap: await wrapFor(publicKey),
					proof: await proveGrant(vault, 1, key, {
						...{ ...own, publicKey },
					}),
				},
			];
			// Else the server asks for it, and a pass passes it on once the user has
			// compared the key
			const orgKey = orgToSeal(org, pins);
			if (orgKey)
				grants.push({
					...{ granteeType: 'org', granteeId: id },
					...{ keyId: orgKey.keyId, keyVersion: 1, from: publicKey },
					wrap: await wrapFor(orgKey.publicKey),
				});
			try {
				await requests.createVault(ask, id, {
					...{ id: vault, name: sealed, grants },
				});
				return vault;
			} catch (error) {
				if (error instanceof ApiError && error.code === 'EX') {
					// The answer to an earlier try was lost
					if (isSent) return vault;
					made = undefined;
					// An id is never taken by chance twice
					if (isSecond) throw error;
					isSecond = true;
					continue;
				}
				isSent ||= !isRefusal(error);
				throw error;
			}
		}
	};
}

// Whether the server names exactly the key which was shown, and nothing speaks
// against it
async function checkShown(
	ask: Ask,
	{ org, known, keys }: OpenOrg,
	{ type, id }: Grantee,
	shown: PublicKey
): Promise<void> {
	const isShown = (key?: PublicKey | null) =>
		key?.keyId === shown.keyId && key.publicKey === shown.publicKey;
	if (type === 'team') {
		const pair = teamKey(keys, id);
		if (!pair) throw new StorageError('closed');
		const team = org.teams?.find((one) => one.id === id);
		if (!isShown(team?.key) || pair.publicKey !== shown.publicKey)
			throw new StorageError('changed');
		return;
	}
	await checkMembers(ask, { org, known }, [{ id, key: shown }]);
}

// The same for members. Without a key: they had none.
export async function checkMembers(
	ask: Ask,
	{ org, known }: Pick<OpenOrg, 'org' | 'known'>,
	shown: { id: string; key?: PublicKey }[]
): Promise<void> {
	const { warnings = [] } = (await orgReportItem.getValue()) ?? {};
	const list = await requests.listMembers(ask, org.id);
	for (const { id, key } of shown) {
		const isAsked = warnings.some(
			(w) => w.org === org.id && w.member === id && w.reason === 'changed'
		);
		const member = list.find((one) => one.id === id);
		// The provisioner gets nothing like a person
		if (!member || member.service) throw new ApiError('NF', 404);
		if (
			isAsked ||
			member.key?.keyId !== key?.keyId ||
			member.key?.publicKey !== key?.publicKey ||
			(key && !['same', 'new'].includes(checkPin(known.pins, id, key)))
		)
			throw new StorageError('changed');
	}
}

// Remembers beside the anchor from whom the vault was taken away. False: this device has
// accepted no key of the vault, so there is no anchor.
// shortcut: other devices of the person do not know it, until the server has a place for
// it which it cannot read
async function remember(
	opened: Opened,
	{ org, known }: OpenOrg,
	vault: string,
	change: (withdrawn: string[]) => string[]
): Promise<boolean> {
	const { anchors } = known;
	do {
		const anchor = anchors.now.get(vault);
		if (!anchor) return false;
		const { withdrawn = [], ...rest } = anchor;
		const next = change(withdrawn);
		moveAnchor(anchors, vault, {
			...{ ...rest, ...(next.length > 0 && { withdrawn: next }) },
		});
	} while (!(await saveAnchors(opened, org.id, known)));
	return true;
}

// Whether this person still has one of `rights` in the vault without the way `lost`
export async function isLeft(
	...[ask, org, vault, lost, rights]: [
		...[ask: Ask, org: OrgDto, vault: string],
		...[lost: { type: string; id: string }, rights: Right[]],
	]
): Promise<boolean> {
	const { memberId: id, role, orgKey, teams } = org;
	const isWay = wayOf(org, { id, role });
	// Also with the key for it
	const isOpen = ({ granteeType, granteeId }: requests.Grant) =>
		granteeType === 'member' ||
		(granteeType === 'org'
			? !!orgKey?.own
			: !!teams?.find((team) => team.id === granteeId)?.own);
	return (await requests.listGrants(ask, vault)).some(
		(grant) =>
			rights.includes(grant.right) &&
			!(grant.granteeType === lost.type && grant.granteeId === lost.id) &&
			isWay(grant) &&
			isOpen(grant)
	);
}

// Whoever has access already gets it anew only after the server has taken it away. Not if
// this person manages the vault only by it: they could not give it again.
async function giveAnew(
	ask: Ask,
	{ org }: OpenOrg,
	vault: string,
	to: Grantee,
	send: () => Promise<unknown>
): Promise<void> {
	if (!(await isLeft(ask, org, vault, to, ['manage'])))
		throw new StorageError('onlyWay');
	await requests.removeGrant(ask, vault, to).catch((error: unknown) => {
		if (!isOffline(error)) throw error;
		report(error);
		throw new StorageError('maybeGone');
	});
	await send().catch((error: unknown) => {
		report(error);
		throw new StorageError('notGiven');
	});
}

// `shown`: the key which the user has seen, and no other one gets the vault. Whoever has
// access already gets it anew. `StorageError`: `notGiven` if they have none now,
// `maybeGone` if that is not known.
export async function share(
	opened: Opened,
	ask: Ask,
	id: string,
	to: Grantee,
	right: Right,
	shown: PublicKey
): Promise<void> {
	const { vault, ...open } = await openManaged(opened, id);
	const { org, known, keys } = open;
	const found = await openAll(org.id, [[id, vault]], known, keys, opened);
	const own = found.get(id);
	if (!own) throw new StorageError('closed');
	await checkShown(ask, open, to, shown);
	const { version: keyVersion, key, raw } = own;
	const { keyId, publicKey } = shown;
	const me = known.key;
	const grant = {
		...{ granteeType: to.type, granteeId: to.id, right },
		...{ keyId, keyVersion, from: me.publicKey },
		wrap: await wrapVaultKey(id, keyVersion, raw, me, publicKey),
		proof: await proveGrant(id, keyVersion, key, { ...to, publicKey }),
	};
	const send = () => requests.addGrant(ask, id, grant);
	const name = granteeName(to);
	await send().catch(async (error: unknown) => {
		// A stale key gets nothing, and that of a team can wait for exactly this click: see
		// `renewTeam`. The server names the old grant, which stays.
		if (
			error instanceof ApiError &&
			error.code === 'R-ORD' &&
			known.anchors.now.get(id)?.withdrawn?.includes(name)
		) {
			const named = (await requests.listGrants(ask, id)).find(
				(one) => one.granteeType === to.type && one.granteeId === to.id
			);
			if (!named) throw error;
			if (named.right !== right)
				await requests.changeGrant(ask, id, to, right);
			return;
		}
		if (!(error instanceof ApiError && error.code === 'G-EX')) throw error;
		await giveAnew(ask, open, id, to, send);
	});
	await remember(opened, open, id, (list) =>
		list.filter((one) => one !== name)
	);
}

// The user lets a team have the vault again which the server names. For whoever cannot
// share it again: only the withdrawal is forgotten here, and nothing is sent.
export async function allowTeam(
	opened: Opened,
	org: string,
	vault: string,
	team: string
): Promise<void> {
	const name = granteeName({ type: 'team', id: team });
	await remember(opened, await openOrg(opened, org), vault, (list) =>
		list.filter((one) => one !== name)
	);
}

export async function changeRight(
	opened: Opened,
	ask: Ask,
	id: string,
	to: Grantee,
	right: Right
): Promise<void> {
	await openManaged(opened, id);
	await requests.changeGrant(ask, id, to, right);
}

// Remembered before it is sent: whatever comes of it, no renewal gives them the next key.
// False: this device cannot remember it.
export async function takeAway(
	opened: Opened,
	ask: Ask,
	id: string,
	from: Grantee
): Promise<boolean> {
	const { vault, ...open } = await openManaged(opened, id);
	const { org, known, keys } = open;
	// Its key may not have been accepted yet
	await openAll(org.id, [[id, vault]], known, keys, opened);
	const name = granteeName(from);
	const before = open.known.anchors.now.get(id)?.withdrawn ?? [];
	const isRemembered = await remember(opened, open, id, (list) => [
		...list.filter((one) => one !== name),
		name,
	]);
	try {
		await requests.removeGrant(ask, id, from);
	} catch (error) {
		// Nothing has changed there
		if (isRefusal(error) && !before.includes(name))
			await remember(opened, open, id, (list) =>
				list.filter((one) => one !== name)
			);
		throw error;
	}
	return isRemembered;
}

// Why a vault does not open here, if this person can delete it because of that, or
// nobody can open it. `shut`: no key of theirs opens it. `stranger`: its key is from
// somebody whom this device does not know, and the user is asked about it. `wrong`: its key opens, but not the vault.
export interface Closed {
	state: 'shut' | 'stranger' | 'wrong';
	mayDelete: boolean;
	// What this was found with. Of another one the user has seen nothing.
	stamp: string;
}

// How the unknown sender of its key has called a vault. Not stored anywhere.
export async function nameByStranger(
	opened: Opened,
	id: string,
	vault: string
): Promise<string | undefined> {
	const org = (await readOrgs()).orgs.find((one) => one.id === id);
	const known = await readKnown(opened, id);
	const record = (await readVaults()).get(vault);
	if (!org || !known || typeof known === 'string' || !record)
		return undefined;
	await openShared(vault, record, known, await openKeys(org, known));
	return known.strangers.vaults.get(vault)?.name;
}

// Those of an organisation, by id. Any other one can still open by itself: with a sync, a
// renewal, or an answer under "Check keys". With `names`: how all of them were called last.
export async function readClosed(
	opened: Opened,
	id: string
): Promise<{ closed: Map<string, Closed>; names: Map<string, string> }> {
	const closed = new Map<string, Closed>();
	const { warnings = [] } = (await orgReportItem.getValue()) ?? {};
	const isAsked = (vault: string, wrap: string) =>
		warnings.some(
			(w) =>
				w.reason === 'stranger' &&
				w.vault?.id === vault &&
				w.sent?.wrap === wrap
		);
	const names = new Map<string, string>();
	const org = (await readOrgs()).orgs.find((one) => one.id === id);
	const known = await readKnown(opened, id);
	const isKnown = !!org && !!known && typeof known !== 'string';
	const keys = isKnown && (await openKeys(org, known));
	for (const [vault, record] of await readVaults()) {
		if (record.org !== id) continue;
		const { key, from, version, name, right } = record;
		const mayDelete = right === 'manage';
		let state: Closed['state'] | undefined;
		if (key === '') state = 'shut';
		else if (keys && mayDelete) {
			await openShared(vault, record, known, keys);
			const { strangers, wrong } = known;
			if (strangers.vaults.has(vault) && isAsked(vault, key))
				state = 'stranger';
			else if (wrong.has(vault)) state = 'wrong';
		}
		const stamp = JSON.stringify([state, key, from, version, name]);
		if (state) closed.set(vault, { state, mayDelete, stamp });
	}
	if (isKnown)
		for (const [vault, anchor] of known.anchors.now)
			if (anchor?.name) names.set(vault, anchor.name);
	return { closed, names };
}
