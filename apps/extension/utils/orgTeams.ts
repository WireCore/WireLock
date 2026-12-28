// What a person does with the teams of an organisation. Who is in a team gets its key by
// itself, from any other holder: docs/format.md, "Pinned public keys".
import { ApiError, type MemberDto, type OrgDto } from '@wirelock/client';
import { createTeamKey, randomId, type KeyPair } from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import * as requests from './orgs';
import { sealNew } from './orgSettings';
import { checkMembers, openOrg } from './orgVaults';
import { isRefusal, type Ask, type PublicKey } from './sharedKeys';

interface Person {
	id: string;
	// As it was shown. Missing: they had none
	key?: PublicKey;
}
export interface TeamChange {
	name?: string;
	added: Person[];
	// Ids of members
	removed: string[];
}
export interface TeamDone {
	isRenamed: boolean;
	added: string[];
	removed: string[];
}
export const NOTHING: TeamDone = { isRenamed: false, added: [], removed: [] };

// Makes one team, however often it is called after a failure, as `startVault`. What the
// server has of it can be from an earlier try. `me`: the member who makes it.
export function startTeam(opened: Opened, ask: Ask, org: string) {
	let made:
		{ id: string; pair: KeyPair; name: string; isIn: boolean } | undefined;
	let isSent = false;
	return async (name: string, isIn: boolean) => {
		for (let isSecond = false; ; isSecond = true) {
			const open = await openOrg(opened, org);
			const { keyId, publicKey } = open.known.own;
			const me = { id: open.org.memberId, key: { keyId, publicKey } };
			// After a refusal the next try may ask for something else
			if (!made || !isSent)
				made = {
					...{ id: made?.id ?? randomId(), name, isIn },
					pair: made?.pair ?? (await createTeamKey()),
				};
			const { id, pair } = made;
			const key = await sealNew(open, id, 1, made.isIn, pair);
			try {
				await requests.createTeam(ask, org, {
					...{ id, name: made.name, key },
				});
				return { ...made, me };
			} catch (error) {
				if (error instanceof ApiError && error.code === 'EX') {
					if (isSent) return { ...made, me };
					made = undefined;
					// An id is never taken by chance twice
					if (isSecond) throw error;
					continue;
				}
				isSent ||= !isRefusal(error);
				throw error;
			}
		}
	};
}

// One request after the other, until one fails. `done`: what the server has taken. Who
// goes comes first.
export async function changeTeam(
	...[opened, ask, org, team, { name, added, removed }]: [
		...[opened: Opened, ask: Ask, org: string, team: string],
		change: TeamChange,
	]
): Promise<{ done: TeamDone; error?: unknown }> {
	const done = structuredClone(NOTHING);
	try {
		if (name !== undefined) {
			await requests.renameTeam(ask, team, name);
			done.isRenamed = true;
		}
		for (const id of removed) {
			await requests.removeFromTeam(ask, team, id);
			done.removed.push(id);
		}
		if (added.length > 0)
			await checkMembers(ask, await openOrg(opened, org), added);
		for (const { id } of added) {
			await requests.addToTeam(ask, team, id);
			done.added.push(id);
		}
		return { done };
	} catch (error) {
		return { done, error };
	}
}

// Whether an owner or admin can come to the key which `members` have, as far as this
// person sees it: only they give the team a new one
export function canRenew(
	{ adminsSeeAll, orgKey }: OrgDto,
	people: MemberDto[],
	team: NonNullable<OrgDto['teams']>[number] | undefined,
	members: string[]
): boolean {
	// Only who holds the key of the organisation is told of its access
	if (adminsSeeAll && orgKey && (!orgKey.own || team?.org)) return true;
	return people.some(
		({ id, role, key, resting }) =>
			members.includes(id) && role !== 'member' && !!key && !resting
	);
}
