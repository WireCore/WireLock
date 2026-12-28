// What an owner or admin does for the whole organisation: other keys for those which
// nobody holds any more, and its log
import type { OrgDto } from '@wirelock/client';
import {
	createOrgKey,
	createTeamKey,
	wrapOrgKey,
	wrapTeamKey,
	type Grantee,
	type KeyPair,
} from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import type { OrgWarning } from './orgKeys';
import type { LogEvent } from './orgs';
import { openOrg, orgToSeal } from './orgVaults';
import type { StaleKey } from './renew';
import type { Ask, PublicKey } from './sharedKeys';

const DAY = 24 * 60 * 60_000;

// The keys which nobody seems to hold: nobody has renewed them for a day although they
// should be, or the server has none though there was one. This cannot be known for sure,
// so only the user replaces one, and the server refuses if somebody has it.
export function abandoned(
	{ id, role, orgKey, teams = [] }: OrgDto,
	stale: StaleKey[],
	warnings: OrgWarning[],
	now = Date.now()
): { org: boolean; teams: string[] } {
	if (role === 'member') return { org: false, teams: [] };
	const isWithout = ({ kind, id }: StaleKey) =>
		kind === 'team' && teams.some((team) => team.id === id && !team.key);
	const left = stale.filter(
		(one) =>
			one.org === id &&
			one.reason === 'right' &&
			(now - one.since >= DAY || isWithout(one))
	);
	const isGone =
		orgKey === null &&
		warnings.some(
			(w) => w.org === id && w.reason === 'changed' && !w.member && !w.key
		);
	return {
		org: isGone || left.some(({ kind }) => kind === 'org'),
		// Not while the server says that this person or the organisation has it
		teams: left.flatMap(({ kind, id }) =>
			kind === 'team' &&
			!teams.some((team) => team.id === id && (team.own || team.org))
				? [id]
				: []
		),
	};
}

// Returns the new one. Nobody can vouch for it, so the others have to accept it.
export async function replaceOrgKey(
	opened: Opened,
	ask: Ask,
	id: string
): Promise<PublicKey> {
	const { org, known } = await openOrg(opened, id);
	const me = known.key;
	const keyId = (org.orgKey?.keyId ?? 0) + 1;
	const pair = await createOrgKey();
	const { publicKey } = pair;
	const wrap = await wrapOrgKey(
		...([id, keyId, org.memberId, pair, me, me.publicKey] as const)
	);
	await ask('PUT', `orgs/${encodeURIComponent(id)}/keys`, {
		...{ keyId, publicKey, from: me.publicKey, wrap },
	});
	return { keyId, publicKey };
}

// The vaults have to be shared with the team again. Whoever else is in it gets the key
// from whoever has it.
export async function replaceTeamKey(
	opened: Opened,
	ask: Ask,
	id: string,
	teamId: string
): Promise<void> {
	const { org, known } = await openOrg(opened, id);
	const team = org.teams?.find((one) => one.id === teamId);
	const keyId = (team?.key?.keyId ?? 0) + 1;
	const isIn = !!team?.members.includes(org.memberId);
	await ask('PUT', `teams/${encodeURIComponent(teamId)}/keys`, {
		...{ keyId },
		...(await sealNew({ org, known }, teamId, keyId, isIn)),
	});
}

// A new key of a team, for this person if they are in it, and for the organisation if
// its key may be used. Whoever else is in it gets it from them.
export async function sealNew(
	{ org, known }: Pick<Awaited<ReturnType<typeof openOrg>>, 'org' | 'known'>,
	teamId: string,
	keyId: number,
	isIn: boolean,
	pair?: KeyPair
): Promise<{ publicKey: string; grants: object[] }> {
	const { id } = org;
	const me = known.key;
	const team = pair ?? (await createTeamKey());
	const orgKey = orgToSeal(org, known.pins);
	const recipients: (Grantee & PublicKey)[] = [
		...(isIn
			? [{ type: 'member' as const, id: org.memberId, ...known.own }]
			: []),
		...(orgKey ? [{ type: 'org' as const, id, ...orgKey }] : []),
	];
	const grants = await Promise.all(
		recipients.map(async ({ type, id: to, keyId: of, publicKey }) => ({
			...{ granteeType: type, granteeId: to, keyId: of },
			from: me.publicKey,
			wrap: await wrapTeamKey(
				...([teamId, keyId, { type, id: to }, team, me] as const),
				publicKey
			),
		}))
	);
	return { publicKey: team.publicKey, grants };
}

const FULL = 100;
const ENOUGH = 50;
// Of the server, for one click
const MAX_PAGES = 10;
// Reads on until there is something to show. `from`: of the oldest one, as a time.
// `next`: for `before`, missing at the end.
export async function readLog(
	read: (before?: number) => Promise<LogEvent[]>,
	{
		matches,
		from = 0,
		before,
	}: {
		matches: (event: LogEvent) => boolean;
		from?: number;
		before?: number;
	}
): Promise<{ events: LogEvent[]; next: number | undefined }> {
	const events: LogEvent[] = [];
	let next = before;
	for (let n = 0; n < MAX_PAGES && events.length < ENOUGH; n++) {
		const page = await read(next);
		const isNew = ({ id }: LogEvent) => next === undefined || id < next;
		const fitting = page.filter(
			(event) => isNew(event) && !(new Date(event.at).getTime() < from)
		);
		events.push(...fitting.filter(matches));
		const last = page.at(-1);
		if (!last || page.length < FULL || fitting.length < page.length)
			return { events, next: undefined };
		next = last.id;
	}
	return { events, next };
}
