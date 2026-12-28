// An organisation of several people, each with a login and a device of their own.
// By the rules of docs/protocol.md, as far as the keys need them; the envelopes are
// real ones. The browser tests have the real server.
import { vi } from 'vitest';
import {
	createAccount,
	createOrgKey,
	createVault,
	provisionerTag,
	readAccess,
	toBase64Url,
	type AccountRecord,
	type KeyPair,
	type VaultRecord,
} from '@wirelock/core';
import type {
	GranteeKey,
	KeyRequest,
	OrgDto,
	ProvisionerDto,
	Right,
	Shared,
} from '@wirelock/client';
import type {
	FakeOrg,
	StoredItem,
} from '../../../packages/client/test/fakeOrg.ts';
import type { Opened } from '../composables/useAuth';
import { withAnchorsLock, withItemsLock } from '../utils/vault';
import { RecoveryDesk } from './recoveryServer';
import { TestServer, signIn } from './server';

type Role = OrgDto['role'];
interface Sent {
	from: string;
	wrap: string;
}
interface PublicPart {
	keyId: number;
	publicKey: string;
	stale: boolean;
}
interface Member {
	id: string;
	role: Role;
	resting: boolean;
	key:
		| (PublicPart & { wrap: string; userKeyId?: number; from?: string })
		| null;
	lastKeyId: number;
	pins?: string;
	pinsRevision: number;
	recovery?: { orgKeyId: number; keyId: number; wrap: string };
	// The holders of the org key can have opened it
	escrowed?: boolean;
	service?: true;
	vouches: (Sent & { id: string; subject: string; keyId: number })[];
}
interface Team {
	id: string;
	// Missing: as the id
	name?: string;
	members: Set<string>;
	key: PublicPart | null;
	// By person, and `org`
	wraps: Map<string, Sent>;
}
// `proof`: with those of members and teams
type Grant = Sent & { right: Right; proof?: string };
interface Vault {
	id: string;
	org: string;
	name: string | null;
	revision: number;
	seq: number;
	epoch: string;
	version: number;
	lineage?: string;
	stale: boolean;
	// When somebody has lost it who has to stay out
	exposedAt?: number;
	// By `member:<person>`, `team:<id>` or `org`
	grants: Map<string, Grant>;
}

// The name of the provisioner among the members
export const ROBOT = 'robot';
export const idOf = (name: string) => name.replaceAll(' ', '_').padEnd(22, 'A');
const RIGHTS: Right[] = ['read', 'write', 'manage'];
type Rewrapped = Omit<Sent, 'wrap'> & { wrap: string | null };
type Body = Record<string, never> & {
	keyId: number;
	publicKey: string;
	from: string;
	wrap: string;
	revision: number;
	pins: string;
	keyVersion: number;
	orgKeyId: number;
	teamKeyId: number;
	version: number;
	epoch: string;
	seq: number;
	id: string;
	name: string;
	lineage: string;
	proof: string;
	right: Right;
	granteeType: string;
	granteeId: string;
	pinsRevision: number;
	// `wrap` null: the old one did not open
	org?: Rewrapped & { keyId: number };
	grants: (Sent & GranteeKey & { memberId: string })[];
	teams: (Rewrapped & { teamId: string; keyId: number })[];
	vaults: (Rewrapped & {
		vaultId: string;
		keyVersion: number;
		proof?: string;
	})[];
	vouches: { memberId: string; keyId: number; wrap: string }[];
	recoveries?: { memberId: string; keyId: number; wrap: string | null }[];
	items: { id: string; k: string }[];
};

class Refusal extends Error {
	constructor(
		readonly code: string,
		readonly status = 409
	) {
		super(code);
	}
}

// The server takes nothing else, and nothing less
const isFields = (sent: object, names: string[]): boolean =>
	JSON.stringify(Object.keys(sent).sort()) ===
	JSON.stringify([...names].sort());
function requireFields(sent: object, names: string[]): void {
	if (!isFields(sent, names)) throw new Refusal('V-IP', 400);
}
const MAX_TEAMS = 200;
const GRANT = ['granteeType', 'granteeId', 'keyId', 'from', 'wrap'];
interface NewTeam {
	id: string;
	name: string;
	key: { publicKey: string; grants: Body['grants'] };
}

// Exactly those of `current`, by the fields `names`, and with the fields `more`
function requireSet(
	sent: object[],
	current: object[],
	names: string[],
	more: string[]
): void {
	sent.forEach((one) => requireFields(one, [...names, ...more]));
	const nameOf = (one: object) =>
		JSON.stringify(names.map((name) => Reflect.get(one, name) as unknown));
	const [a, b] = [sent, current].map((list) => list.map(nameOf).sort());
	if (JSON.stringify(a) !== JSON.stringify(b)) throw new Refusal('R-SET');
}

export class OrgServer {
	readonly id = 'org-1';
	name = 'Org';
	readonly isGone = false;
	readonly maxItems = Infinity;
	readonly items = new Map<string, StoredItem>();
	readonly members = new Map<string, Member>();
	readonly teams = new Map<string, Team>();
	readonly vaults = new Map<string, Vault>();
	orgKey: (PublicPart & { wraps: Map<string, Sent> }) | null = null;
	recovery = false;
	readonly desk = new RecoveryDesk(this);
	// Before the others in the list
	readonly more: KeyRequest[] = [];
	adminsSeeAll = true;
	provisioner: (Omit<ProvisionerDto, 'hasKey'> & { token: string }) | null =
		null;
	readonly log: object[] = [];
	// Every request which carries an envelope or a public key, by person
	readonly writes: { person: string; path: string; body: Body }[] = [];
	// Changes an answer, as a server could which lies
	lie: (path: string, answer: unknown) => unknown = (_, answer) => answer;
	private proven = new Set<string>();
	private vouchCount = 0;

	join(person: string, role: Role = 'member'): void {
		this.members.set(person, {
			...{ id: idOf(`m-${person}`), role, resting: false, key: null },
			...{ lastKeyId: 0, pinsRevision: 0, vouches: [] },
		});
	}

	// As `wirelock provision init` does it with an access. `publicKey`: which the server
	// names instead of the real one
	async setUp(access: string, publicKey?: string): Promise<KeyPair> {
		const { orgId, memberId, token, secret } = await readAccess(access);
		const own = this.provisioner;
		if (own?.token !== token || !own.expiresAt) throw new Refusal('PV-IV');
		const pair = await createOrgKey();
		const key = {
			...{ keyId: 1, publicKey: publicKey ?? pair.publicKey },
			...{ wrap: '', stale: false },
		};
		const tag = await provisionerTag(
			...([secret, orgId, memberId, pair.publicKey] as const)
		);
		Object.assign(own, { expiresAt: null, tag, seenAt: Date.now() });
		this.join(ROBOT);
		Object.assign(this.members.get(ROBOT)!, {
			...{ id: memberId, key, lastKeyId: 1, service: true },
		});
		return pair;
	}

	memberId = (person: string) => this.members.get(person)!.id;
	private personOf = (id: string) =>
		[...this.members].find(([, member]) => member.id === id)?.[0];
	private isManager = (person: string) =>
		this.members.get(person)!.role !== 'member';

	private isManaged = (grants: Vault['grants']) =>
		[...grants].some(
			([name, { right, wrap }]) =>
				right === 'manage' &&
				wrap !== '' &&
				(!name.startsWith('team:') ||
					[...this.teams.get(name.slice(5))!.wraps.keys()].some(
						(to) => to !== 'org'
					))
		);
	private reachedBy = (grantee: string) =>
		grantee.startsWith('team:')
			? [...this.teams.get(grantee.slice(5))!.members]
			: [grantee.slice(7)];

	way(person: string, vault: Vault) {
		const member = this.members.get(person);
		if (!member || member.resting) return undefined;
		const ways = [...vault.grants].flatMap(([grantee, grant]) => {
			const [kind, id] = grantee.split(':');
			const team = kind === 'team' ? this.teams.get(id) : undefined;
			const reaches =
				kind === 'member'
					? id === person
					: kind === 'team'
						? team!.members.has(person) && team!.wraps.has(person)
						: this.isManager(person) &&
							!!this.orgKey?.wraps.has(person);
			const via = kind as Shared['via'];
			return reaches ? [{ grant, via, ...(team && { team: id }) }] : [];
		});
		const byRight = ways.sort(
			(a, b) =>
				RIGHTS.indexOf(b.grant.right) - RIGHTS.indexOf(a.grant.right)
		);
		// One which opens, with the highest right of all
		const best = byRight.find(({ grant }) => grant.wrap) ?? byRight[0];
		return best && { ...best, right: byRight[0].grant.right };
	}

	wrap(person: string, vault: Vault): { key: string; shared: Shared } {
		const { grant, via, team, right } = this.way(person, vault)!;
		const { version, lineage, stale, exposedAt } = vault;
		return {
			key: grant.wrap,
			shared: {
				...{ org: this.id, right, via, ...(team && { team }) },
				...{ from: grant.from, version, stale },
				...(exposedAt !== undefined && { exposedAt }),
				...(lineage && { lineage }),
			},
		};
	}

	// Whoever reaches a vault another way gets it again
	touch = () => {
		for (const vault of this.vaults.values()) {
			vault.revision++;
			vault.seq++;
		}
	};

	orgFor(person: string): OrgDto | undefined {
		const member = this.members.get(person);
		if (!member) return undefined;
		const { id: memberId, role, resting } = member;
		const basis = { id: this.id, name: this.name, role, memberId, resting };
		if (resting) return basis;
		const holdsOrg = !!this.orgKey?.wraps.has(person);
		const requests = this.requestsOf(person).length;
		const recoveryRequests = this.desk.list(person).length;
		const teams = [...this.teams.values()].map((team) => ({
			...{ id: team.id, name: team.name ?? team.id, key: team.key },
			members: [...team.members].map(this.memberId),
			own: team.wraps.get(person) ?? null,
			org: (holdsOrg && team.wraps.get('org')) || null,
		}));
		return {
			...basis,
			key: member.key,
			nextKeyId: member.lastKeyId + 1,
			pinsRevision: member.pinsRevision,
			...(member.pins && { pins: member.pins }),
			orgKey: this.orgKey && {
				keyId: this.orgKey.keyId,
				publicKey: this.orgKey.publicKey,
				stale: this.orgKey.stale,
				own: this.orgKey.wraps.get(person) ?? null,
			},
			adminsSeeAll: this.adminsSeeAll,
			...(this.recovery && {
				recovery: true,
				recoverable:
					!!this.orgKey &&
					member.recovery?.orgKeyId === this.orgKey.keyId &&
					member.recovery.keyId === member.key?.keyId,
			}),
			requests,
			...(recoveryRequests > 0 && { recoveryRequests }),
			...(member.vouches.length > 0 && {
				vouches: member.vouches.length,
			}),
			...(teams.length > 0 && {
				teamsRevision: JSON.stringify(teams),
				teams,
			}),
		};
	}

	requestsOf(person: string): KeyRequest[] {
		const list: KeyRequest[] = [...this.more];
		const { orgKey } = this;
		const holdsOrg = !!orgKey?.wraps.has(person);
		const forOrg = orgKey &&
			!orgKey.stale && {
				keyId: orgKey.keyId,
				publicKey: orgKey.publicKey,
			};
		const forMember = (name: string) => {
			const { id: memberId, key } = this.members.get(name)!;
			return (
				key && {
					memberId,
					keyId: key.keyId,
					publicKey: key.publicKey,
				}
			);
		};
		for (const [name] of this.members) {
			const to = forMember(name);
			const mayHold =
				this.isManager(name) || this.members.get(name)!.service;
			if (!to || !mayHold || !holdsOrg) continue;
			if (!orgKey!.wraps.has(name))
				list.push({
					...{ id: `org_key-${name}`, kind: 'org_key', ...to },
					orgKeyId: orgKey!.keyId,
				});
		}
		for (const vault of this.vaults.values()) {
			const { id: vaultId, version, grants } = vault;
			const way = this.way(person, vault);
			if (
				forOrg &&
				this.adminsSeeAll &&
				!grants.get('org')?.wrap &&
				way?.right === 'manage' &&
				way.grant.wrap
			)
				list.push({
					...{ id: `vault_org-${vaultId}`, kind: 'vault_org' },
					...{ vaultId, keyVersion: version, ...forOrg },
				});
		}
		for (const { id: teamId, members, key, wraps } of this.teams.values()) {
			if (!key) continue;
			const teamKeyId = key.keyId;
			for (const name of members) {
				const to = forMember(name);
				const mayGive =
					wraps.has(person) || (holdsOrg && wraps.has('org'));
				if (to && !wraps.has(name) && mayGive)
					list.push({
						...{ id: `team_key-${teamId}-${name}`, teamId, ...to },
						...{ kind: 'team_key', teamKeyId },
					});
			}
			if (
				forOrg &&
				this.adminsSeeAll &&
				!wraps.has('org') &&
				wraps.has(person)
			)
				list.push({
					...{ id: `team_org-${teamId}`, kind: 'team_org', teamId },
					...{ ...forOrg, teamKeyId },
				});
		}
		return list;
	}

	// The routes of the keys; undefined: another one
	answer(
		person: string,
		call: Parameters<TestServer['intercept']>[0]
	): Response | undefined {
		const own = this.desk.answer(person, call);
		if (own) return own;
		const { method, path, body, headers } = call;
		const token = headers.get('authorization') ?? '';
		if (path.endsWith('/keys/me/proof')) this.proven.add(token);
		const parts = path.slice('/api/v1/'.length).split('/');
		const [kind, id, ...rest] = parts;
		const route = `${method} ${kind} ${rest.join('/')}`;
		const say = (status: number, data?: unknown) =>
			new Response(
				data === undefined
					? null
					: JSON.stringify(
							status === 200 ? this.lie(path, data) : data
						),
				{ status }
			);
		const no = (code: string, status = 409) => say(status, { code });
		if (!['orgs', 'teams', 'vaults', 'key-requests'].includes(kind))
			return undefined;
		const member = this.members.get(person);
		if (!member || member.resting) return no('NF', 404);
		if (route === 'GET orgs members')
			return say(
				200,
				[...this.members].map(([name, one]) => ({
					...(one.service
						? { userId: one.id, name: '', email: '', service: true }
						: { userId: `user-${name}`, name, email: `${name}@x` }),
					...{ id: one.id, role: one.role, resting: one.resting },
					ending: false,
					key: one.key && {
						keyId: one.key.keyId,
						publicKey: one.key.publicKey,
					},
				}))
			);
		if (route.endsWith(' orgs provisioner')) {
			if (!this.isManager(person)) return no('A-NATR', 403);
			const found = this.provisioner;
			const hasKey = !!this.orgKey?.wraps.has(ROBOT);
			if (method === 'GET') {
				if (!found) return say(200, null);
				const { memberId, expiresAt, tag, seenAt } = found;
				return say(200, { memberId, expiresAt, tag, seenAt, hasKey });
			}
			if (method === 'DELETE') {
				if (!found) return no('NF', 404);
				if (!found.expiresAt) this.leave(ROBOT);
				this.provisioner = null;
				return say(204);
			}
			if (!this.orgKey) return no('O-NK');
			if (!this.adminsSeeAll) return no('PV-D36');
			if (found && !found.expiresAt) return no('PV-EX');
			const { memberId } = body as { memberId: string };
			const bytes = crypto.getRandomValues(new Uint8Array(32));
			const token = toBase64Url(bytes);
			this.provisioner = {
				...{ memberId, token, tag: null, seenAt: null },
				expiresAt: Date.now() + 24 * 60 * 60_000,
			};
			return say(201, { token });
		}
		if (route.startsWith('PATCH orgs members/')) {
			if (!this.isManager(person)) return no('A-NATR', 403);
			const { role } = body as { role: Role };
			this.members.get(this.personOf(rest[1])!)!.role = role;
			return say(204);
		}
		if (route.startsWith('DELETE orgs members/')) {
			this.leave(this.personOf(rest[1])!);
			return say(204);
		}
		if (route === 'PATCH orgs ') {
			({ name: this.name } = body as { name: string });
			this.touch();
			return say(204);
		}
		if (route === 'DELETE orgs ') {
			if (this.vaults.size > 0) return no('O-VE');
			this.members.clear();
			return say(204);
		}
		if (route === 'GET orgs audit') return say(200, this.log);
		if (route === 'PATCH orgs policy') {
			const {
				adminsSeeAll = this.adminsSeeAll,
				recovery = this.recovery,
			} = body as { adminsSeeAll?: boolean; recovery?: boolean };
			if (!this.orgKey) return no('O-NK');
			if (recovery && !adminsSeeAll) return no('RC-D36');
			if (this.recovery && !recovery) {
				this.desk.requests = [];
				for (const other of this.members.values())
					delete other.recovery;
			}
			this.recovery = recovery;
			const vaults = [...this.vaults.values()];
			const vaultIds = vaults
				.filter(({ grants }) => {
					const others = [...grants].filter(([to]) => to !== 'org');
					return !this.isManaged(new Map(others));
				})
				.map((vault) => vault.id);
			if (!adminsSeeAll && vaultIds.length > 0)
				return say(409, { code: 'O-LM', vaultIds });
			const teams = [...this.teams.values()].filter(
				({ wraps }) => !adminsSeeAll && wraps.has('org')
			);
			const alone = teams.filter(({ wraps }) => wraps.size === 1);
			if (alone.length > 0)
				return say(409, {
					code: 'T-LK',
					teamIds: alone.map((team) => team.id),
				});
			this.adminsSeeAll = adminsSeeAll;
			if (!adminsSeeAll && this.provisioner) {
				if (!this.provisioner.expiresAt) this.leave(ROBOT);
				this.provisioner = null;
			}
			if (!adminsSeeAll)
				for (const { grants } of vaults) grants.delete('org');
			for (const { key, wraps } of teams) {
				wraps.delete('org');
				key!.stale = true;
			}
			this.touch();
			return say(204);
		}
		if (kind === 'teams' && !this.teams.has(id)) return no('NF', 404);
		const isTeamRoute = /^(PATCH|DELETE) teams $|^\w+ teams members\//;
		if (isTeamRoute.test(route)) {
			const team = this.teams.get(id)!;
			const who = rest[1] && this.personOf(rest[1]);
			const isOwn = method === 'DELETE' && who === person;
			if (!this.isManager(person) && !isOwn) return no('A-NATR', 403);
			if (rest.length > 0) {
				if (!who || (method === 'DELETE' && !team.members.has(who)))
					return no('NF', 404);
				if (method === 'POST') team.members.add(who);
				else {
					const refusal = this.leaveTeam(team, who);
					if (refusal) return say(409, refusal);
				}
			} else if (method === 'DELETE') {
				const vaultIds = [...this.vaults.values()]
					.filter(({ grants }) => grants.has(`team:${id}`))
					.map((vault) => vault.id);
				if (vaultIds.length > 0)
					return say(409, { code: 'T-VG', vaultIds });
				this.teams.delete(id);
			} else {
				if (!isFields(body as object, ['name'])) return no('V-IP', 400);
				team.name = (body as { name: string }).name;
			}
			this.touch();
			return say(204);
		}
		if (!this.proven.has(token)) return no('K-PR', 403);
		// Whoever has no access hears nothing of a vault
		const reachable = this.vaults.get(id);
		if (
			kind === 'vaults' &&
			rest[0] === 'grants' &&
			(!reachable || !this.way(person, reachable))
		)
			return no('NF', 404);
		if (route === 'GET vaults grants')
			return say(
				200,
				[...this.vaults.get(id)!.grants].map(([grantee, { right }]) => {
					const [type, to] = grantee.split(':');
					const granteeId =
						type === 'member'
							? this.memberId(to)
							: type === 'team'
								? to
								: this.id;
					return { granteeType: type, granteeId, right };
				})
			);
		const sent = body as Body;
		if (method === 'PUT' || method === 'POST')
			this.writes.push({ person, path, body: sent });
		if (/^(PATCH|DELETE) vaults grants\/./.test(route)) {
			const { grants } = this.vaults.get(id)!;
			const name =
				rest[1] === 'teams'
					? `team:${rest[2]}`
					: `member:${this.personOf(rest[1])}`;
			const isGivenUp =
				method === 'DELETE' && name === `member:${person}`;
			const { right } = this.way(person, this.vaults.get(id)!)!;
			if (method === 'PATCH' && !isFields(sent, ['right']))
				return no('V-IP', 400);
			if (right !== 'manage' && !isGivenUp) return no('A-NATR', 403);
			const grant = grants.get(name);
			if (!grant) return no('NF', 404);
			const reached = this.reachedBy(name);
			if (method === 'DELETE') grants.delete(name);
			else grants.set(name, { ...grant, right: sent.right });
			if (!this.isManaged(grants)) {
				grants.set(name, grant);
				return say(409, { code: 'O-LM', vaultIds: [id] });
			}
			// Whoever has another way to it loses nothing
			const vault = this.vaults.get(id)!;
			if (reached.some((one) => !this.way(one, vault)))
				this.expose([vault]);
			this.touch();
			return say(204);
		}
		if (route === 'DELETE vaults exposure') {
			const vault = this.vaults.get(id);
			const right = vault && this.way(person, vault)?.right;
			if (!right) return no('NF', 404);
			if (!isFields(sent, ['exposedAt'])) return no('V-IP', 400);
			if (right !== 'manage') return no('A-NATR', 403);
			if (vault.exposedAt !== (sent as object as Vault).exposedAt)
				return no('S-CF');
			delete vault.exposedAt;
			this.mark([vault], false);
			return say(204);
		}
		if (route === 'GET orgs vouches') return say(200, member.vouches);
		if (route.startsWith('DELETE orgs vouches/')) {
			const left = member.vouches.filter((v) => v.id !== rest[1]);
			if (left.length === member.vouches.length) return no('NF', 404);
			member.vouches = left;
			return say(204);
		}
		if (route === 'GET orgs key-requests') {
			// `path` is without the query
			return say(200, this.page(person));
		}
		if (route === 'PUT orgs membership-key') {
			if (member.key) return no('M-KE');
			if (sent.keyId !== member.lastKeyId + 1) return no('M-VER');
			const { keyId, publicKey, wrap } = sent;
			member.key = { keyId, publicKey, wrap, stale: false };
			member.lastKeyId = keyId;
			return say(204);
		}
		if (!member.key) return no('M-NF', 404);
		if (route === 'DELETE orgs membership-key') {
			const { userKeyId, from, publicKey } = member.key;
			if (userKeyId === undefined && !from) return no('M-KE');
			this.orgKey?.wraps.delete(person);
			for (const { wraps } of this.teams.values()) wraps.delete(person);
			for (const { grants } of this.vaults.values())
				grants.delete(`member:${person}`);
			this.markSentBy(publicKey);
			member.key = null;
			delete member.recovery;
			// They are stored with the key
			delete member.pins;
			member.pinsRevision = 0;
			return say(204);
		}
		if (member.key.userKeyId !== undefined) return no('M-SL');
		if (route === 'PUT orgs membership-key/mine') {
			const { keyId, publicKey, wrap } = sent;
			if (!isFields(sent, ['keyId', 'publicKey', 'wrap']))
				return no('V-IP', 400);
			if (typeof wrap !== 'string') return no('V-IP', 400);
			const own = member.key;
			if (own.keyId !== keyId || own.publicKey !== publicKey)
				return no('M-VER');
			member.key = { ...own, wrap };
			delete member.key.from;
			this.desk.requests = this.desk.requests.filter(
				(one) => one.person !== person
			);
			return say(204);
		}
		if (route === 'PUT orgs membership-key/pins') {
			if (sent.revision !== member.pinsRevision) return no('S-CF');
			member.pins = sent.pins;
			return say(200, { revision: ++member.pinsRevision });
		}
		if (route === 'PUT orgs membership-key/recovery') {
			if (sent.orgKeyId !== this.orgKey?.keyId) return no('O-VER');
			member.recovery = sent;
			member.escrowed = true;
			return say(204);
		}
		if (rest.at(-1) === 'renew')
			try {
				const isOwn = rest[0] === 'membership-key';
				const found = this.renewal(person, kind, id, isOwn);
				if (method === 'GET') return say(200, found.set);
				found.store(sent);
				return say(204);
			} catch (error) {
				if (!(error instanceof Refusal)) throw error;
				return no(error.code, error.status);
			}
		if (route === 'PUT teams keys') {
			const found = this.teams.get(id)!;
			if (!isFields(sent, ['keyId', 'publicKey', 'grants']))
				return no('V-IP', 400);
			if (!this.isManager(person)) return no('A-NATR', 403);
			if (found.key && found.wraps.size > 0) return no('T-KE');
			const { keyId, publicKey, grants } = sent;
			if (keyId !== (found.key?.keyId ?? 0) + 1) return no('T-VER');
			const refusal = this.refusalOf(person, found.members, grants);
			if (refusal) return no(refusal, refusal === 'V-IP' ? 400 : 409);
			found.key = { keyId, publicKey, stale: false };
			found.wraps = this.wrapsOf(grants);
			for (const vault of this.vaults.values())
				vault.grants.delete(`team:${id}`);
			this.touch();
			return say(204);
		}
		if (route === 'POST orgs teams') {
			const { id: teamId, name, key } = sent as unknown as NewTeam;
			if (
				!isFields(sent, ['id', 'name', 'key']) ||
				!isFields(key, ['publicKey', 'grants'])
			)
				return no('V-IP', 400);
			if (!this.isManager(person)) return no('A-NATR', 403);
			if (this.teams.size >= MAX_TEAMS) return no('T-FL');
			if (this.teams.has(teamId)) return no('EX');
			const { publicKey, grants } = key;
			// Whoever makes it is in it exactly if they send a wrap for themselves
			const isIn = grants.some((one) => one.granteeType === 'member');
			const members = new Set(isIn ? [person] : []);
			const refusal = this.refusalOf(person, members, grants);
			if (refusal) return no(refusal, refusal === 'V-IP' ? 400 : 409);
			this.teams.set(teamId, {
				...{ id: teamId, name, members, wraps: this.wrapsOf(grants) },
				key: { keyId: 1, publicKey, stale: false },
			});
			return say(204);
		}
		if (route === 'POST orgs vaults') {
			const [own, forOrg] = sent.grants as unknown as Grant[];
			if (this.vaults.has(sent.id)) return no('EX');
			const isExact = (one: object, more: string[]) =>
				isFields(one, [...GRANT, 'keyVersion', ...more]);
			if (
				own.from !== member.key.publicKey ||
				!isExact(own, ['proof', 'right']) ||
				(forOrg && !isExact(forOrg, []))
			)
				return no('V-IP', 400);
			const grantOf = ({ from, wrap, proof }: Grant): Grant => ({
				...{ from, wrap, right: 'manage', ...(proof && { proof }) },
			});
			const epoch = idOf(`epoch-${this.vaults.size}`);
			this.vaults.set(sent.id, {
				...{ id: sent.id, org: this.id, name: sent.name, revision: 1 },
				...{ seq: 1, epoch, version: 1, stale: false },
				grants: new Map([
					[`member:${person}`, grantOf(own)],
					...(forOrg ? [['org', grantOf(forOrg)] as const] : []),
				]),
			});
			return say(200, { revision: 1, epoch });
		}
		if (sent.from !== member.key.publicKey) return no('V-IP', 400);
		const { from, wrap } = sent;
		if (route === 'PUT orgs keys') {
			if (!this.isManager(person)) return no('A-NATR', 403);
			if (this.orgKey?.wraps.size) return no('O-KE');
			const keyId = (this.orgKey?.keyId ?? 0) + 1;
			if ((sent.keyId ?? 1) !== keyId) return no('O-VER');
			this.orgKey = {
				...{ keyId, publicKey: sent.publicKey, stale: false },
				wraps: new Map([[person, { from, wrap }]]),
			};
			for (const { grants } of this.vaults.values())
				if (grants.get('org')?.wrap) grants.delete('org');
			return say(204);
		}
		if (route === 'POST vaults grants') {
			const vault = this.vaults.get(id)!;
			if (!isFields(sent, [...GRANT, 'keyVersion', 'proof', 'right']))
				return no('V-IP', 400);
			if (this.way(person, vault)?.right !== 'manage')
				return no('A-NATR', 403);
			if (vault.version !== sent.keyVersion) return no('V-VER');
			const { granteeType, granteeId, keyId, right, proof } = sent;
			const isMember = granteeType === 'member';
			const who = isMember ? this.personOf(granteeId) : granteeId;
			const to = isMember ? this.members.get(who!) : this.teams.get(who!);
			if (!to) return no('NF', 404);
			if (to.key?.keyId !== keyId)
				return no(isMember ? 'M-VER' : 'T-VER');
			if (!isMember && to.key.stale) return no('R-ORD');
			const name = `${granteeType}:${who}`;
			if (vault.grants.has(name)) return no('G-EX');
			vault.grants.set(name, { from, wrap, right, proof });
			this.touch();
			return say(204);
		}
		if (route === 'PUT orgs keys/mine') {
			if (sent.keyId !== this.orgKey?.keyId) return no('O-VER');
			this.orgKey.wraps.set(person, { from, wrap });
			return say(204);
		}
		if (route === 'PUT teams keys/mine') {
			this.teams.get(id)!.wraps.set(person, { from, wrap });
			return say(204);
		}
		if (route === 'PUT vaults grants/mine') {
			const vault = this.vaults.get(id)!;
			const grant = vault.grants.get(`member:${person}`);
			if (!isFields(sent, ['keyVersion', 'from', 'wrap', 'proof']))
				return no('V-IP', 400);
			if (vault.version !== sent.keyVersion) return no('V-VER');
			if (!grant) return no('NF', 404);
			Object.assign(grant, { from, wrap, proof: sent.proof });
			this.touch();
			return say(204);
		}
		if (route === 'POST key-requests fulfill') {
			const found = this.requestsOf(person).find((r) => r.id === id);
			if (!found) return no('NF', 404);
			if (sent.keyId !== found.keyId) return no('M-VER');
			if (this.more.includes(found)) return no('NF', 404);
			const to = { from, wrap };
			if (found.kind === 'org_key')
				this.orgKey!.wraps.set(this.personOf(found.memberId)!, to);
			else if (found.kind === 'vault_org')
				this.vaults
					.get(found.vaultId)!
					.grants.set('org', { ...to, right: 'manage' });
			else
				this.teams
					.get(found.teamId)!
					.wraps.set(
						found.kind === 'team_key'
							? this.personOf(found.memberId)!
							: 'org',
						to
					);
			this.touch();
			return say(204);
		}
		throw new Error(`No route: ${route}`);
	}

	// What the server says to the wraps of a new team key
	private refusalOf(
		person: string,
		members: Set<string>,
		grants: Body['grants']
	): string | undefined {
		const { id, key } = this.members.get(person)!;
		const { orgKey } = this;
		const types = grants.map(({ granteeType }) => granteeType);
		if (
			new Set(types).size < types.length ||
			grants.some(
				(one) => !isFields(one, GRANT) || one.from !== key!.publicKey
			)
		)
			return 'V-IP';
		for (const { granteeType: type, granteeId, keyId } of grants) {
			const isOwn = type === 'member';
			if (granteeId !== (isOwn ? id : this.id)) return 'V-IP';
			if (isOwn && !members.has(person)) return 'V-IP';
			if (isOwn && keyId !== key!.keyId) return 'M-VER';
			const isWanted = this.adminsSeeAll && orgKey && !orgKey.stale;
			if (!isOwn && (!isWanted || keyId !== orgKey.keyId)) return 'O-VER';
		}
		return grants.length === 0 ? 'T-LK' : undefined;
	}

	private wrapsOf = (grants: Body['grants']): Map<string, Sent> =>
		new Map(
			grants.map(({ granteeType, granteeId, from, wrap }) => [
				granteeType === 'org' ? 'org' : this.personOf(granteeId)!,
				{ from, wrap },
			])
		);

	// The refusal, if others would lose its key or a manager by it
	private leaveTeam(team: Team, person: string): object | undefined {
		const { members, wraps, key } = team;
		// The wrap for the org counts only while somebody holds the org key
		const isLast =
			wraps.has(person) &&
			![...wraps.keys()].some(
				(to) =>
					to !== person && (to !== 'org' || !!this.orgKey?.wraps.size)
			);
		if (isLast && members.size > 1)
			return { code: 'T-LK', teamIds: [team.id] };
		const reached = this.vaultsOf(person);
		const managed = reached.filter(({ grants }) => this.isManaged(grants));
		const own = wraps.get(person);
		members.delete(person);
		wraps.delete(person);
		const vaultIds = managed
			.filter(({ grants }) => !this.isManaged(grants))
			.map(({ id }) => id);
		if (vaultIds.length > 0) {
			members.add(person);
			wraps.set(person, own!);
			return { code: 'O-LM', vaultIds };
		}
		if (own) key!.stale = true;
		this.expose(reached.filter((vault) => !this.way(person, vault)));
		return undefined;
	}

	// Somebody has lost them who has to stay out
	private expose(vaults: Vault[]): void {
		this.mark(vaults);
		for (const vault of vaults) vault.exposedAt = Date.now();
	}

	private mark(vaults: Iterable<Vault>, isStale = true): void {
		for (const vault of vaults) {
			vault.stale ||= isStale;
			vault.revision++;
			vault.seq++;
		}
	}

	private vaultsOf = (person: string) =>
		[...this.vaults.values()].filter((vault) => this.way(person, vault));

	// Whatever still names a key which is gone as its sender
	private markSentBy(publicKey: string): void {
		const isFrom = ({ from }: Sent) => from === publicKey;
		if (this.orgKey && [...this.orgKey.wraps.values()].some(isFrom))
			this.orgKey.stale = true;
		for (const { key, wraps } of this.teams.values())
			if (key && [...wraps.values()].some(isFrom)) key.stale = true;
		this.mark(
			[...this.vaults.values()].filter(({ grants }) =>
				[...grants.values()].some(isFrom)
			)
		);
	}

	// Somebody goes, or is taken from it
	leave(person: string): void {
		const reached = this.vaultsOf(person);
		const { key } = this.members.get(person)!;
		if (this.orgKey?.wraps.delete(person)) {
			this.orgKey.stale = true;
			for (const { key: team, wraps } of this.teams.values())
				if (team && wraps.has('org')) team.stale = true;
			for (const other of this.members.values())
				if (other.key && other.escrowed) other.key.stale = true;
		}
		for (const team of this.teams.values()) {
			team.members.delete(person);
			if (team.wraps.delete(person)) team.key!.stale = true;
		}
		for (const { grants } of this.vaults.values())
			grants.delete(`member:${person}`);
		this.expose(reached);
		this.members.delete(person);
		if (key) this.markSentBy(key.publicKey);
	}

	// What a renewal takes now, and what it does: docs/protocol.md, "Renewing keys"
	private renewal(
		person: string,
		kind: string,
		id: string,
		isOwn: boolean
	): { set: object; store: (sent: Body) => void } {
		const member = this.members.get(person)!;
		const me = member.key!;
		const { orgKey } = this;
		const holdsOrg = !!orgKey?.wraps.has(person);
		const keyOf = ([name, { id: memberId, key }]: [string, Member]) =>
			key
				? [
						{
							...{ name, memberId, keyId: key.keyId },
							publicKey: key.publicKey,
						},
					]
				: [];
		const all = [...this.members].flatMap(keyOf);
		const others = all.filter(({ name }) => name !== person);
		const teamsOf = (grantee: string) =>
			[...this.teams.values()].flatMap(({ id: teamId, key, wraps }) => {
				const sent = wraps.get(grantee);
				if (!sent || !key) return [];
				const { keyId, publicKey } = key;
				return [{ teamId, keyId, publicKey, ...sent }];
			});
		const vaultsOf = (grantee: string) =>
			[...this.vaults.values()].flatMap(
				({ id: vaultId, version: keyVersion, lineage, grants }) => {
					const sent = grants.get(grantee);
					if (!sent?.wrap) return [];
					const { proof, ...rest } = sent;
					const isTeam = grantee.startsWith('team:');
					return [
						{
							...{ vaultId, keyVersion, ...rest },
							...(lineage && { lineage }),
							...(isTeam && proof && { proof }),
						},
					];
				}
			);
		const nameless = (list: typeof all) =>
			list.map(({ memberId, keyId, publicKey }) => ({
				...{ memberId, keyId, publicKey },
			}));
		const opened = [...this.teams.values()].filter(
			({ wraps }) => wraps.has(person) || (holdsOrg && wraps.has('org'))
		);

		const rewrap = (sent: Body, grantee: string, vaults: string) => {
			for (const { teamId, from, wrap } of sent.teams ?? []) {
				const { key, wraps } = this.teams.get(teamId)!;
				if (wrap === null) {
					wraps.delete(grantee);
					key!.stale = true;
				} else wraps.set(grantee, { from, wrap });
			}
			for (const { vaultId, from, wrap, proof } of sent.vaults) {
				const { grants } = this.vaults.get(vaultId)!;
				Object.assign(grants.get(vaults)!, {
					...{ from, wrap: wrap ?? '', ...(proof && { proof }) },
				});
				// Else it stays closed, for who has to hear of it
				if (wrap === null && this.isManaged(grants))
					grants.delete(vaults);
			}
		};
		const tell = (sent: Body, subject: string, from: string) => {
			for (const { memberId, wrap } of sent.vouches)
				this.members.get(this.personOf(memberId)!)!.vouches.push({
					...{ id: `vouch-${++this.vouchCount}`, subject },
					...{ keyId: sent.keyId, from, wrap },
				});
		};
		const requireFrom = (
			publicKey: string,
			...lists: Pick<Sent, 'from'>[][]
		) => {
			if (lists.flat().some(({ from }) => from !== publicKey))
				throw new Refusal('V-IP', 400);
		};
		const requireNext = (sent: unknown, next: number) => {
			if (sent !== next) throw new Refusal('R-VER');
		};
		const requireOther = (sent: Body, old: string) => {
			if (sent.publicKey === old) throw new Refusal('V-IP', 400);
		};
		const byGrantee = ['granteeType', 'granteeId', 'keyId'];
		const byMember = ['memberId', 'keyId'];
		const byTeam = ['teamId', 'keyId'];
		const byVault = ['vaultId', 'keyVersion'];
		const sealed = ['from', 'wrap'];

		if (kind === 'orgs' && isOwn) {
			if (member.vouches.length > 0) throw new Refusal('R-ORD');
			const own = orgKey?.wraps.get(person);
			const set = {
				keyId: member.lastKeyId + 1,
				org: own
					? {
							...{ keyId: orgKey!.keyId, ...own },
							publicKey: orgKey!.publicKey,
						}
					: null,
				teams: teamsOf(person),
				vaults: vaultsOf(`member:${person}`),
				vouches: nameless(others),
			};
			const store = (sent: Body) => {
				requireFields(sent, [
					...['keyId', 'publicKey', 'wrap', 'pinsRevision', 'pins'],
					...['teams', 'vaults', 'vouches', ...(own ? ['org'] : [])],
				]);
				requireNext(sent.keyId, set.keyId);
				if (sent.pinsRevision !== member.pinsRevision)
					throw new Refusal('S-CF');
				const { keyId, publicKey, wrap } = sent;
				requireOther(sent, me.publicKey);
				const lists = [sent.org ? [sent.org] : []];
				requireFrom(publicKey, ...lists, sent.teams, sent.vaults);
				requireSet(sent.teams, set.teams, byTeam, sealed);
				const proven = [...sealed, 'proof'];
				for (const one of sent.vaults)
					requireFields(one, [
						...[...byVault, ...(one.wrap ? proven : sealed)],
					]);
				const bare = sent.vaults.map((one) => ({
					...{ vaultId: one.vaultId, keyVersion: one.keyVersion },
					...{ from: one.from, wrap: one.wrap },
				}));
				requireSet(bare, set.vaults, byVault, sealed);
				requireSet(sent.vouches, set.vouches, byMember, ['wrap']);
				const reached = this.vaultsOf(person);
				member.key = { keyId, publicKey, wrap, stale: false };
				member.lastKeyId = keyId;
				member.pins = sent.pins;
				member.pinsRevision++;
				delete member.recovery;
				delete member.escrowed;
				if (sent.org) {
					const { from, wrap } = sent.org;
					if (wrap === null) orgKey!.wraps.delete(person);
					else orgKey!.wraps.set(person, { from, wrap });
					orgKey!.stale = true;
				}
				rewrap(sent, person, `member:${person}`);
				tell(sent, member.id, me.publicKey);
				for (const team of opened) team.key!.stale = true;
				this.mark(reached);
				this.markSentBy(me.publicKey);
			};
			return { set, store };
		}

		if (kind === 'orgs') {
			if (!this.isManager(person) || !orgKey || !holdsOrg)
				throw new Refusal('A-NATR', 403);
			if (!orgKey.stale) throw new Refusal('R-NS');
			if (me.stale) throw new Refusal('R-ORD');
			const managers = all.filter(
				({ name }) =>
					this.isManager(name) ||
					(this.members.get(name)!.service && orgKey.wraps.has(name))
			);
			const recoveries = [...this.members.values()].flatMap(
				({ id: memberId, key, recovery }) =>
					key && recovery
						? [
								{
									...{ memberId, keyId: key.keyId },
									publicKey: key.publicKey,
									wrap: recovery.wrap,
								},
							]
						: []
			);
			const set = {
				...{ keyId: orgKey.keyId + 1, grants: nameless(managers) },
				...{ teams: teamsOf('org'), vaults: vaultsOf('org') },
				...{ vouches: nameless(others), recoveries },
			};
			const store = (sent: Body) => {
				requireFields(sent, [
					...['keyId', 'publicKey', 'grants', 'teams', 'vaults'],
					...['vouches', 'recoveries'],
				]);
				requireNext(sent.keyId, set.keyId);
				requireOther(sent, orgKey.publicKey);
				const { keyId, publicKey, grants, teams, vaults } = sent;
				requireFrom(me.publicKey, grants, teams, vaults);
				requireSet(grants, set.grants, byMember, sealed);
				requireSet(teams, set.teams, byTeam, sealed);
				requireSet(vaults, set.vaults, byVault, sealed);
				requireSet(sent.vouches, set.vouches, byMember, ['wrap']);
				const sentBack = sent.recoveries ?? [];
				requireSet(sentBack, recoveries, byMember, ['wrap']);
				this.orgKey = {
					...{ keyId, publicKey, stale: false },
					wraps: new Map(
						grants.map(({ memberId, from, wrap }) => [
							this.personOf(memberId)!,
							{ from, wrap },
						])
					),
				};
				rewrap(sent, 'org', 'org');
				const got = vaults.map(({ vaultId }) => vaultId);
				this.mark(
					got.map((vaultId) => this.vaults.get(vaultId)!),
					false
				);
				tell(sent, 'org', orgKey.publicKey);
				for (const { memberId, keyId: of, wrap } of sentBack) {
					const to = this.members.get(this.personOf(memberId)!)!;
					if (wrap)
						to.recovery = { orgKeyId: keyId, keyId: of, wrap };
					else delete to.recovery;
				}
			};
			return { set, store };
		}

		const orgGrantee = this.adminsSeeAll
			? orgKey && {
					...{ granteeType: 'org' as const, granteeId: this.id },
					...{ keyId: orgKey.keyId, publicKey: orgKey.publicKey },
				}
			: undefined;
		const asGrantee = ({
			memberId,
			keyId,
			publicKey,
		}: (typeof all)[0]) => ({
			...{ granteeType: 'member' as const, granteeId: memberId },
			...{ keyId, publicKey },
		});
		const nameOf = ({
			granteeType,
			granteeId,
		}: Omit<GranteeKey, 'keyId'>) =>
			granteeType === 'member' ? this.personOf(granteeId)! : granteeId;
		if (kind === 'teams') {
			const team = this.teams.get(id);
			if (!team?.key) throw new Refusal('NF', 404);
			if (!this.isManager(person) || !opened.includes(team))
				throw new Refusal('A-NATR', 403);
			if (me.stale || orgKey?.stale) throw new Refusal('R-ORD');
			const old = team.key;
			const set = {
				keyId: old.keyId + 1,
				grants: [
					...all
						.filter(({ name }) => team.members.has(name))
						.map(asGrantee),
					...(orgGrantee ? [orgGrantee] : []),
				],
				vaults: vaultsOf(`team:${id}`),
			};
			const store = (sent: Body) => {
				requireFields(sent, [
					...['keyId', 'publicKey', 'grants', 'vaults'],
				]);
				requireNext(sent.keyId, set.keyId);
				requireOther(sent, old.publicKey);
				const { keyId, publicKey, grants, vaults } = sent;
				requireFrom(me.publicKey, grants, vaults);
				requireSet(grants, set.grants, byGrantee, sealed);
				requireSet(vaults, set.vaults, byVault, sealed);
				team.key = { keyId, publicKey, stale: false };
				team.wraps = new Map(
					grants.map((one) => [
						one.granteeType === 'org' ? 'org' : nameOf(one),
						{ from: one.from, wrap: one.wrap },
					])
				);
				rewrap(sent, id, `team:${id}`);
				this.mark(
					vaults.map(({ vaultId }) => this.vaults.get(vaultId)!),
					false
				);
			};
			return { set, store };
		}

		const vault = this.vaults.get(id);
		const way = vault && this.way(person, vault);
		if (!way) throw new Refusal('NF', 404);
		if (way.right !== 'manage') throw new Refusal('A-NATR', 403);
		const grants = [...vault.grants].flatMap(([grantee, grant]) => {
			const { right, proof } = grant;
			const [type, to] = grantee.split(':');
			const team = type === 'team' ? this.teams.get(to)!.key : null;
			const found =
				type === 'member'
					? all.filter(({ name }) => name === to).map(asGrantee)
					: type === 'org'
						? [orgGrantee!]
						: team
							? [
									{
										granteeType: 'team' as const,
										...{ granteeId: to, keyId: team.keyId },
										publicKey: team.publicKey,
									},
								]
							: [];
			if (team?.stale) throw new Refusal('R-ORD');
			return found.map((one) => ({
				...{ ...one, right, ...(proof && { proof }) },
			}));
		});
		if (me.stale || (vault.grants.has('org') && orgKey!.stale))
			throw new Refusal('R-ORD');
		const set = { version: vault.version + 1, grants };
		const store = (sent: Body) => {
			requireFields(sent, [
				...['epoch', 'seq', 'version', 'name', 'lineage'],
				...['grants', 'items'],
			]);
			if (sent.epoch !== vault.epoch) throw new Refusal('S-EP');
			if (sent.seq !== vault.seq) throw new Refusal('S-CF');
			requireNext(sent.version, set.version);
			requireFrom(me.publicKey, sent.grants);
			for (const one of sent.grants)
				if (!one.proof !== (one.granteeType === 'org'))
					throw new Refusal('V-IP', 400);
			const bare = sent.grants.map((one) => {
				const { proof, ...rest } = one;
				return proof ? rest : one;
			});
			requireSet(bare, grants, byGrantee, sealed);
			const living = [...this.items.values()].filter(
				({ v, k }) => v === id && k !== null
			);
			requireSet(sent.items, living, ['id'], ['k']);
			const shut = vault.grants.get('org');
			vault.grants = new Map(
				sent.grants.map((one) => [
					one.granteeType === 'org'
						? 'org'
						: `${one.granteeType}:${nameOf(one)}`,
					{
						...{ from: one.from, wrap: one.wrap },
						...(one.proof && { proof: one.proof }),
						right: grants.find(
							({ granteeType: type, granteeId: to }) =>
								type === one.granteeType && to === one.granteeId
						)!.right,
					},
				])
			);
			if (shut?.wrap === '' && !vault.grants.has('org'))
				vault.grants.set('org', shut);
			for (const { id: item, k } of sent.items)
				Object.assign(this.items.get(item)!, {
					...{ k, kv: sent.version, seq: ++vault.seq },
				});
			vault.name = sent.name;
			vault.lineage = sent.lineage;
			vault.version = sent.version;
			vault.stale = false;
			vault.revision++;
			vault.seq++;
		};
		return { set, store };
	}

	after = '';
	private page(person: string): KeyRequest[] {
		const all = this.requestsOf(person);
		const from = all.findIndex((r) => r.id === this.after) + 1;
		return all.slice(from, from + 50);
	}
}

// Somebody with an account at the server, and one device
export class Person {
	readonly server: TestServer;
	private stored: Record<string, unknown> = {};

	private constructor(
		readonly name: string,
		readonly org: OrgServer,
		readonly opened: Opened
	) {
		this.server = new TestServer();
		this.server.data.org = org as unknown as FakeOrg;
		this.server.data.person = name;
		org.desk.servers.set(name, this.server);
		this.server.recovery = () => org.desk.of(name);
		const fetch = this.server.fetch;
		this.server.fetch = (url, init) => {
			org.after = new URL(url).searchParams.get('after') ?? '';
			return fetch(url, init);
		};
		this.server.intercept = (call) => org.answer(name, call);
	}

	static async create(
		name: string,
		org: OrgServer,
		password = 'password'
	): Promise<Person> {
		const { id, record, userKey } = await createAccount(password);
		const person = new Person(name, org, { accountId: id, userKey });
		const vault = await createVault(id, userKey, `Of ${name}`);
		// The recovery key has been written down
		delete record.pending;
		person.setKeys(record);
		person.server.data.handle('changes', {
			epochs: {},
			changes: [
				{
					...{ kind: 'vault', id: vault.id, revision: 0 },
					...(vault.record as Pick<VaultRecord, 'key' | 'name'>),
				},
			],
		});
		return person;
	}

	private setKeys(record: AccountRecord): void {
		const { accountId } = this.opened;
		this.server.data.data.keys = { accountId, record, revision: 1 };
	}

	// The same person at another one, which has nothing yet
	otherDevice(): Person {
		const other = Object.create(this) as Person;
		other.stored = {};
		return other;
	}

	// The storage is that of the device of this person from now on
	async begin(): Promise<void> {
		const { local } = browser.storage;
		await local.clear();
		vi.stubGlobal('fetch', this.server.fetch);
		if (Object.keys(this.stored).length === 0) await signIn(this.server);
		else await local.set(this.stored);
		await local.set({ savingMethod: 'server' });
	}

	// On the device of this person
	async on<T>(task: () => Promise<T>): Promise<T> {
		const { local } = browser.storage;
		await this.begin();
		try {
			return await task();
		} finally {
			// As `removeCopy`: a page which has just closed may still end a write, which
			// would else land in the storage of the next person
			await withItemsLock(() =>
				withAnchorsLock(async () => {
					this.stored = await local.get(null);
					await local.clear();
				})
			);
		}
	}
}
