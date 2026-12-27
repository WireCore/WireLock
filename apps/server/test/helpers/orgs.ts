import { randomBytes } from 'node:crypto';
import { importUserKey, proofTag } from '@wirelock/core';
import { expect } from 'vitest';
import vectors from '../../../../packages/core/test/vectors/vectors.json' with { type: 'json' };
import prisma from '../../src/database.js';
import { list } from '../../src/services/AuditService.js';
import { inject } from './http.js';
import { id, newUser, sealed, type User } from './sync.js';

type Headers = Record<string, string>;
export type Right = 'read' | 'write' | 'manage';

/// Everyone in the tests has the user key of the test vector.
export const userKey = await importUserKey(
	vectors.account.privateKey,
	vectors.account.record.publicKey
);

export const base64 = (length: number) =>
	randomBytes(length).toString('base64url');
/// The form of a wrap, with `length` bytes of ciphertext: for a private key 64,
/// for the key of a vault 48.
export const wrap = (length = 64) =>
	`wl1.x25519a-hkdf-a256gcm.${base64(32)}.${base64(12)}.${base64(length)}`;

/// The form of a proof, for a member or a team
export const proof = (type: 'member' | 'team' = 'member') =>
	proofWith(type === 'member' ? 48 : 16);
/// With so many bytes of ciphertext
export const proofWith = (length: number) =>
	`wl1.a256gcm.${base64(12)}.${base64(length)}`;

export const call = (
	method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
	path: string,
	headers: Headers = {},
	payload?: object
) => inject({ method, url: `/api/v1/${path}`, headers, payload });

/// Status and code of an answer, only the status without one.
export async function result(answer: ReturnType<typeof call>) {
	const res = await answer;
	const { statusCode } = res;
	if (statusCode < 400) return statusCode;
	return `${statusCode} ${res.json<{ code: string }>().code}`;
}

/// Proves that the session has this user key; `keyId`: of one that is not active.
export async function prove(headers: Headers, key = userKey, keyId?: number) {
	const path = 'keys/me/proof';
	const which = keyId === undefined ? undefined : { keyId };
	const res = await call('POST', `${path}/challenge`, headers, which);
	const { id, serverPublicKey, nonce } = res.json<Record<string, string>>();
	const tag = await proofTag(key, serverPublicKey!, nonce!);
	expect(await result(call('POST', path, headers, { id, tag }))).toBe(204);
}

/// For `beside`: what somebody changes who is just proving a key.
export async function changeProofs(
	tx: Pick<typeof prisma, 'keyChallenge' | 'sessionKeyProof'>,
	userId: string
): Promise<void> {
	const where = { session: { userId } };
	const { sessionId } = await tx.sessionKeyProof.findFirstOrThrow({ where });
	const of = { where: { sessionId } };
	await tx.keyChallenge.create({
		data: {
			...{ sessionId, keyId: 1, tagHash: new Uint8Array(32) },
			expiresAt: new Date(),
		},
	});
	await tx.sessionKeyProof.updateMany({ ...of, data: { keyId: 7 } });
}

/// Somebody in one organisation, with a membership key that nobody can open.
export interface Member extends User {
	name: string;
	org: string;
	/// Of the membership, and its public key
	id: string;
	key: string;
}

export const newOrg = async (name = 'Acme') =>
	(await prisma.organization.create({ data: { name } })).id;

/// Another membership of a person.
export async function join(
	who: User & { name: string },
	org: string,
	role = 'member'
): Promise<Member> {
	const key = base64(32);
	const { id } = await prisma.member.create({
		data: {
			organizationId: org,
			userId: who.userId,
			role,
			lastKeyId: 1,
			membershipKey: { create: { keyId: 1, publicKey: key, wrap: '' } },
		},
	});
	return { ...who, org, id, key };
}

/// A new person with keys, a proof and one private vault, both called `name`.
export async function newMember(name: string, org: string, role = 'member') {
	const user = await newUser(`${name}@example.com`, name);
	await prove(user.headers);
	return join({ ...user, name }, org, role);
}

/// Gives the organisation an org key, held by these managers.
export async function addOrgKey(...holders: Member[]) {
	const [first, ...others] = holders;
	const { org, key: from, headers } = first!;
	const body = { publicKey: base64(32), from, wrap: wrap() };
	expect(await result(call('PUT', `orgs/${org}/keys`, headers, body))).toBe(
		204
	);
	for (const { id } of others) await giveOrgKey(first!, id);
}

export async function giveOrgKey(by: Member, memberId: string) {
	const { id, keyId } = await prisma.keyRequest.findFirstOrThrow({
		where: { memberId },
		select: { id: true, keyId: true },
	});
	const body = { keyId, from: by.key, wrap: wrap() };
	const path = `key-requests/${id}/fulfill`;
	expect(await result(call('POST', path, by.headers, body))).toBe(204);
}

export const memberGrant = (by: Member, to: Member, right: Right) => ({
	granteeType: 'member',
	granteeId: to.id,
	right,
	keyId: 1,
	keyVersion: 1,
	from: by.key,
	wrap: wrap(48),
	proof: proof(),
});
export const orgGrant = (by: Member) => ({
	granteeType: 'org',
	granteeId: by.org,
	keyId: 1,
	keyVersion: 1,
	from: by.key,
	wrap: wrap(48),
});

export const postVault = (
	by: Member,
	name: string,
	grants: object[] = [memberGrant(by, by, 'manage')],
	over: object = {}
) =>
	call('POST', `orgs/${by.org}/vaults`, by.headers, {
		id: id(name),
		name: sealed(name),
		grants,
		...over,
	});

/// A new vault of the organisation, `withOrg` with a grant for it.
export async function newVault(by: Member, name: string, withOrg = false) {
	const own = memberGrant(by, by, 'manage');
	const res = await postVault(
		by,
		name,
		withOrg ? [own, orgGrant(by)] : [own]
	);
	expect([res.statusCode, res.body]).toEqual([201, expect.any(String)]);
	by.epochs[id(name)] = res.json<{ epoch: string }>().epoch;
}

export const share = (
	by: Member,
	vault: string,
	to: Member,
	right: Right,
	over: object = {}
) =>
	result(
		call('POST', `vaults/${id(vault)}/grants`, by.headers, {
			...memberGrant(by, to, right),
			...over,
		})
	);

/// Shares and tells `to` the epoch.
export async function give(
	by: Member,
	vault: string,
	to: Member,
	right: Right
) {
	expect(await share(by, vault, to, right)).toBe(204);
	to.epochs[id(vault)] = by.epochs[id(vault)]!;
}

export const setRight = (by: Member, vault: string, of: Member, right: Right) =>
	result(
		call('PATCH', `vaults/${id(vault)}/grants/${of.id}`, by.headers, {
			right,
		})
	);

export const withdraw = (by: Member, vault: string, of: Member) =>
	result(call('DELETE', `vaults/${id(vault)}/grants/${of.id}`, by.headers));

export const setRole = (by: Member, who: Member, role: string) =>
	result(
		call('PATCH', `orgs/${by.org}/members/${who.id}`, by.headers, { role })
	);

export const removeMember = (by: Member, who: Member) =>
	result(call('DELETE', `orgs/${by.org}/members/${who.id}`, by.headers));

export const setPolicy = (by: Member, adminsSeeAll: boolean) =>
	result(
		call('PATCH', `orgs/${by.org}/policy`, by.headers, { adminsSeeAll })
	);

export const vaultOf = (name: string) =>
	prisma.vault.findUniqueOrThrow({ where: { id: id(name) } });

/// The events of these kinds, the oldest first. `vault.`: all that begin so.
export const logOf = async (org: string, ...actions: string[]) =>
	(await list(org, {}))
		.filter(({ action }) => actions.some((a) => action.startsWith(a)))
		.map(({ actorId, action, data }) => ({ actorId, action, data }))
		.reverse();

/// The wrap of a new team key, for a member or, without `to`, for the org.
export const teamGrant = (by: Member, to?: Member) => ({
	granteeType: to ? 'member' : 'org',
	granteeId: to ? to.id : by.org,
	keyId: 1,
	from: by.key,
	wrap: wrap(),
});

export const postTeam = (
	by: Member,
	name: string,
	grants: object[] = [teamGrant(by, by)],
	over: object = {}
) =>
	result(
		call('POST', `orgs/${by.org}/teams`, by.headers, {
			id: id(name),
			name,
			key: { publicKey: base64(32), grants },
			...over,
		})
	);

export const addToTeam = (by: Member, team: string, who: Member) =>
	result(call('POST', `teams/${id(team)}/members/${who.id}`, by.headers));

export const removeFromTeam = (by: Member, team: string, who: Member) =>
	result(call('DELETE', `teams/${id(team)}/members/${who.id}`, by.headers));

/// Gives a member the key of a team they wait for.
export async function giveTeamKey(by: Member, team: string, to: Member) {
	const { id: request } = await prisma.keyRequest.findFirstOrThrow({
		where: { kind: 'team_key', teamId: id(team), memberId: to.id },
	});
	return result(
		call('POST', `key-requests/${request}/fulfill`, by.headers, {
			keyId: 1,
			teamKeyId: 1,
			from: by.key,
			wrap: wrap(),
		})
	);
}

/// A new team of `by` and these members, who all have its key; `withOrg` with a wrap
/// for the org.
export async function newTeam(
	by: Member,
	name: string,
	others: Member[] = [],
	withOrg = false
) {
	const own = teamGrant(by, by);
	const grants = withOrg ? [own, teamGrant(by)] : [own];
	expect(await postTeam(by, name, grants)).toBe(204);
	for (const who of others) {
		expect(await addToTeam(by, name, who)).toBe(204);
		expect(await giveTeamKey(by, name, who)).toBe(204);
	}
}

export const shareTeam = (
	by: Member,
	vault: string,
	team: string,
	right: Right,
	over: object = {}
) =>
	result(
		call('POST', `vaults/${id(vault)}/grants`, by.headers, {
			granteeType: 'team',
			granteeId: id(team),
			right,
			keyId: 1,
			keyVersion: 1,
			from: by.key,
			wrap: wrap(48),
			proof: proof('team'),
			...over,
		})
	);

const teamGrantOf = (vault: string, team: string) =>
	`vaults/${id(vault)}/grants/teams/${id(team)}`;
export const setTeamRight = (
	by: Member,
	vault: string,
	team: string,
	right: Right
) => result(call('PATCH', teamGrantOf(vault, team), by.headers, { right }));
export const withdrawTeam = (by: Member, vault: string, team: string) =>
	result(call('DELETE', teamGrantOf(vault, team), by.headers));
