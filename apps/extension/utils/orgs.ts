// What people do in an organisation, at the server: docs/protocol.md, "Organisations"
import {
	ApiError,
	isKeyRequests,
	isKnownRequest,
	isMembers,
	type KeyRequest,
	type MemberDto,
	type OrgDto,
	type Right,
} from '@wirelock/client';
import type { Ask } from './sharedKeys';

export type Role = OrgDto['role'];

export interface OrgInvite {
	id: string;
	code: string;
	email: string;
	role: Role;
	teamId?: string;
	expiresAt: string;
	usedAt: string | null;
}

// What a code leads into
export interface Offer {
	orgName: string;
	role: Role;
	teamName?: string;
	// Its admins can restore the access of members
	recovery?: true;
}

interface Joined {
	id: string;
	name: string;
	memberId: string;
}

export interface Grant {
	granteeType: 'member' | 'team' | 'org';
	granteeId: string;
	right: Right;
}

export interface LogEvent {
	id: number;
	at: string;
	actorId: string | null;
	action: string;
	data: object;
}
const isLog = (value: unknown): value is LogEvent[] =>
	Array.isArray(value) &&
	value.every((one: Partial<LogEvent> | null) => {
		const { id, at, actorId, action, data } = one ?? {};
		return (
			Number.isSafeInteger(id) &&
			typeof at === 'string' &&
			(actorId === null || typeof actorId === 'string') &&
			typeof action === 'string' &&
			typeof data === 'object' &&
			data !== null
		);
	});

// Whether the fields named are texts, and those of `more` too if they are there
const has =
	<T>(names: string[], more: string[] = []) =>
	(value: unknown): value is T =>
		typeof value === 'object' &&
		value !== null &&
		names.every((name) => typeof Reflect.get(value, name) === 'string') &&
		more.every((name) =>
			['string', 'undefined'].includes(typeof Reflect.get(value, name))
		);
const listOf =
	<T>(check: (value: unknown) => value is T) =>
	(value: unknown): value is T[] =>
		Array.isArray(value) && value.every(check);

const isJoined = has<Joined>(['id', 'name', 'memberId']);
const withRole =
	<T extends { role: Role }>(check: (value: unknown) => value is T) =>
	(value: unknown): value is T =>
		check(value) && ['owner', 'admin', 'member'].includes(value.role);
const isOffer = withRole(has<Offer>(['orgName', 'role'], ['teamName']));
const isInvite = withRole(
	has<OrgInvite>(['id', 'code', 'email', 'role', 'expiresAt'], ['teamId'])
);
const isGrant = has<Grant>(['granteeType', 'granteeId', 'right']);

const inUrl = encodeURIComponent;
const memberPath = (org: string, member: string) =>
	`orgs/${inUrl(org)}/members/${inUrl(member)}`;
const codePath = (code: string) => `org-invites/${inUrl(code.trim())}`;

export const createOrg = (ask: Ask, name: string) =>
	ask('POST', 'orgs', { name }, isJoined);

export const renameOrg = (ask: Ask, org: string, name: string) =>
	ask('PATCH', `orgs/${inUrl(org)}`, { name });

export const deleteOrg = (ask: Ask, org: string) =>
	ask('DELETE', `orgs/${inUrl(org)}`);

export const setPolicy = (
	ask: Ask,
	org: string,
	policy: { adminsSeeAll?: boolean; recovery?: boolean }
) => ask('PATCH', `orgs/${inUrl(org)}/policy`, policy);

// The newest events, or those before the one with the id `before`. `actor`: a `userId`
export const readAudit = (
	ask: Ask,
	org: string,
	{ before, actor }: { before?: number; actor?: string } = {}
) => {
	const query = new URLSearchParams({
		...(before !== undefined && { before: String(before) }),
		...(actor && { actor }),
	}).toString();
	const path = `orgs/${inUrl(org)}/audit${query && `?${query}`}`;
	return ask('GET', path, undefined, isLog);
};

export const listMembers = (ask: Ask, org: string): Promise<MemberDto[]> =>
	ask('GET', `orgs/${inUrl(org)}/members`, undefined, isMembers);

export const changeRole = (ask: Ask, org: string, member: string, role: Role) =>
	ask('PATCH', memberPath(org, member), { role });

export const removeMember = (ask: Ask, org: string, member: string) =>
	ask('DELETE', memberPath(org, member));

export const listOrgInvites = (ask: Ask, org: string) =>
	ask('GET', `orgs/${inUrl(org)}/invites`, undefined, listOf(isInvite));

export const invite = (
	ask: Ask,
	org: string,
	body: { email: string; role: Role; teamId?: string }
) => ask('POST', `orgs/${inUrl(org)}/invites`, body, isInvite);

export const withdraw = (ask: Ask, org: string, id: string) =>
	ask('DELETE', `orgs/${inUrl(org)}/invites/${inUrl(id)}`);

export const readOffer = (ask: Ask, code: string) =>
	ask('GET', codePath(code), undefined, isOffer);

export const join = (ask: Ask, code: string) =>
	ask('POST', `${codePath(code)}/accept`, undefined, isJoined);

export const listGrants = (ask: Ask, vault: string) =>
	ask('GET', `vaults/${inUrl(vault)}/grants`, undefined, listOf(isGrant));

const grantPath = (
	vault: string,
	{ type, id }: { type: 'member' | 'team'; id: string }
) =>
	`vaults/${inUrl(vault)}/grants/${type === 'team' ? 'teams/' : ''}${inUrl(id)}`;

export const createVault = (ask: Ask, org: string, vault: object) =>
	ask('POST', `orgs/${inUrl(org)}/vaults`, vault);

export const addGrant = (ask: Ask, vault: string, grant: object) =>
	ask('POST', `vaults/${inUrl(vault)}/grants`, grant);

export const changeGrant = (
	ask: Ask,
	vault: string,
	to: Parameters<typeof grantPath>[1],
	right: Right
) => ask('PATCH', grantPath(vault, to), { right });

// One which is gone already is what was wanted
export function unlessGone(error: unknown) {
	if (!(error instanceof ApiError && error.code === 'NF')) throw error;
}
export const removeGrant = (
	ask: Ask,
	vault: string,
	from: Parameters<typeof grantPath>[1]
) => ask('DELETE', grantPath(vault, from)).catch(unlessGone);

// Everything is done which somebody's exit asks for. `exposedAt`: as the user has seen it
export const clearExposure = (ask: Ask, vault: string, exposedAt: number) =>
	ask('DELETE', `vaults/${inUrl(vault)}/exposure`, { exposedAt });

const teamPath = (team: string, member?: string) =>
	`teams/${inUrl(team)}${member ? `/members/${inUrl(member)}` : ''}`;

export const createTeam = (ask: Ask, org: string, team: object) =>
	ask('POST', `orgs/${inUrl(org)}/teams`, team);

export const renameTeam = (ask: Ask, team: string, name: string) =>
	ask('PATCH', teamPath(team), { name });

export const deleteTeam = (ask: Ask, team: string) =>
	ask('DELETE', teamPath(team));

export const addToTeam = (ask: Ask, team: string, member: string) =>
	ask('POST', teamPath(team, member));

export const removeFromTeam = (ask: Ask, team: string, member: string) =>
	ask('DELETE', teamPath(team, member)).catch(unlessGone);

const PAGE = 50;
// Who waits for a key of the organisation. Only the holders of that key see it.
export async function listRequests(
	ask: Ask,
	org: string
): Promise<KeyRequest[]> {
	const found: KeyRequest[] = [];
	for (let after = ''; ;) {
		const page = await ask(
			'GET',
			`orgs/${inUrl(org)}/key-requests${after && `?after=${inUrl(after)}`}`,
			undefined,
			isKeyRequests
		);
		found.push(...page.filter(isKnownRequest));
		const last = page.at(-1)?.id;
		// An answer which repeats itself must not go on for ever
		if (page.length < PAGE || !last || last === after) return found;
		after = last;
	}
}

// Somebody who has lost their access asks for the membership key. `publicKey`: of the user
// key to seal it to, which the person has to confirm; `membershipPublicKey`: of the key in
// `wrap`.
export interface RecoveryRequest {
	id: string;
	memberId: string;
	userKeyId: number;
	publicKey: string;
	membershipKeyId: number;
	membershipPublicKey: string;
	orgKeyId: number;
	wrap: string;
	since: number;
}
const isRecovery = (value: unknown): value is RecoveryRequest =>
	has(['id', 'memberId', 'publicKey', 'membershipPublicKey', 'wrap'])(
		value
	) &&
	['userKeyId', 'membershipKeyId', 'orgKeyId', 'since'].every((name) =>
		Number.isSafeInteger(Reflect.get(value as object, name))
	);

// Those of others, for the holders of the org key
export const listRecoveries = (ask: Ask, org: string) =>
	ask(
		'GET',
		`orgs/${inUrl(org)}/recovery-requests`,
		undefined,
		listOf(isRecovery)
	);

const recoveryPath = (id: string) => `recovery-requests/${inUrl(id)}`;

// With what was shown: if anything is another one by now, the server refuses
export const approveRecovery = (
	ask: Ask,
	shown: RecoveryRequest,
	wrap: string
) => {
	const { id, userKeyId, publicKey, membershipKeyId, orgKeyId } = shown;
	return ask('POST', `${recoveryPath(id)}/approve`, {
		...{ userKeyId, publicKey, membershipKeyId, orgKeyId, wrap },
	});
};

export const denyRecovery = (ask: Ask, id: string) =>
	ask('DELETE', recoveryPath(id));

// The own membership key: from an open account, for the user key it has now
export const askRecovery = (ask: Ask, org: string) =>
	ask('POST', `orgs/${inUrl(org)}/recovery-requests`);

export const giveUpKey = (ask: Ask, org: string) =>
	ask('DELETE', `orgs/${inUrl(org)}/membership-key`);

// The members to whom somebody still has to pass on the org key
export const withoutOrgKey = async (ask: Ask, org: string): Promise<string[]> =>
	(await listRequests(ask, org)).flatMap((request) =>
		request.kind === 'org_key' ? [request.memberId] : []
	);

// As the server says it, which proves nothing. Undefined: nobody is known.
export const memberName = (
	member: Pick<MemberDto, 'name' | 'email'> | undefined
): string | undefined => member && (member.name || member.email);

// A manager without the org key. Whoever else waits needs that of a team.
export const waitsForOrgKey = ({ role, orgKey }: OrgDto): boolean =>
	role !== 'member' && !!orgKey && !orgKey.own;
