// An organisation of several people, each with a login and a device of their own.
// By the rules of docs/protocol.md, as far as the keys need them; the envelopes are
// real ones. The browser tests have the real server.
import { vi } from 'vitest';
import {
	createAccount,
	createVault,
	type AccountRecord,
	type VaultRecord,
} from '@wirelock/core';
import type { KeyRequest, OrgDto, Right, Shared } from '@wirelock/client';
import type { FakeOrg } from '../../../packages/client/test/fakeOrg.ts';
import type { Opened } from '../composables/useAuth';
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
	key: (PublicPart & { wrap: string; userKeyId?: number }) | null;
	lastKeyId: number;
	pins?: string;
	pinsRevision: number;
	recovery?: { orgKeyId: number; keyId: number; wrap: string };
	vouches: (Sent & { id: string; subject: string; keyId: number })[];
}
interface Team {
	id: string;
	members: Set<string>;
	key: PublicPart | null;
	// By person, and `org`
	wraps: Map<string, Sent>;
}
type Grant = Sent & { right: Right };
interface Vault {
	id: string;
	org: string;
	name: string | null;
	revision: number;
	seq: number;
	epoch: string;
	version: number;
	stale: boolean;
	// By `member:<person>`, `team:<id>` or `org`
	grants: Map<string, Grant>;
}

export const idOf = (name: string) => name.replaceAll(' ', '_').padEnd(22, 'A');
const RIGHTS: Right[] = ['read', 'write', 'manage'];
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
};

export class OrgServer {
	readonly id = 'org-1';
	readonly isGone = false;
	readonly maxItems = Infinity;
	readonly items = new Map<string, never>();
	readonly members = new Map<string, Member>();
	readonly teams = new Map<string, Team>();
	readonly vaults = new Map<string, Vault>();
	orgKey: (PublicPart & { wraps: Map<string, Sent> }) | null = null;
	recovery = false;
	// Before the others in the list
	readonly more: KeyRequest[] = [];
	// Every request which carries an envelope or a public key, by person
	readonly writes: { person: string; path: string; body: Body }[] = [];
	// Changes an answer, as a server could which lies
	lie: (path: string, answer: unknown) => unknown = (_, answer) => answer;
	private proven = new Set<string>();

	join(person: string, role: Role = 'member'): void {
		this.members.set(person, {
			...{ id: idOf(`m-${person}`), role, resting: false, key: null },
			...{ lastKeyId: 0, pinsRevision: 0, vouches: [] },
		});
	}

	memberId = (person: string) => this.members.get(person)!.id;
	private personOf = (id: string) =>
		[...this.members].find(([, member]) => member.id === id)?.[0];
	private isManager = (person: string) =>
		this.members.get(person)!.role !== 'member';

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
		const best = ways.sort(
			(a, b) =>
				RIGHTS.indexOf(b.grant.right) - RIGHTS.indexOf(a.grant.right)
		)[0];
		return best && { ...best, right: best.grant.right };
	}

	wrap(person: string, vault: Vault): { key: string; shared: Shared } {
		const { grant, via, team, right } = this.way(person, vault)!;
		const { version, stale } = vault;
		return {
			key: grant.wrap,
			shared: {
				...{ org: this.id, right, via, ...(team && { team }) },
				...{ from: grant.from, version, stale },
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
		const basis = { id: this.id, name: 'Org', role, memberId, resting };
		if (resting) return basis;
		const holdsOrg = !!this.orgKey?.wraps.has(person);
		const requests = this.requestsOf(person).length;
		const teams = [...this.teams.values()].map((team) => ({
			...{ id: team.id, name: team.id, key: team.key },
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
			adminsSeeAll: true,
			...(this.recovery && {
				recovery: true,
				recoverable:
					!!this.orgKey &&
					member.recovery?.orgKeyId === this.orgKey.keyId &&
					member.recovery.keyId === member.key?.keyId,
			}),
			requests,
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
			if (!to || !this.isManager(name) || !holdsOrg) continue;
			if (!orgKey!.wraps.has(name))
				list.push({
					...{ id: `org_key-${name}`, kind: 'org_key', ...to },
					orgKeyId: orgKey!.keyId,
				});
		}
		for (const { id: vaultId, version, grants } of this.vaults.values())
			if (
				forOrg &&
				!grants.has('org') &&
				this.way(person, this.vaults.get(vaultId)!)?.right === 'manage'
			)
				list.push({
					...{ id: `vault_org-${vaultId}`, kind: 'vault_org' },
					...{ vaultId, keyVersion: version, ...forOrg },
				});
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
			if (forOrg && !wraps.has('org') && wraps.has(person))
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
		{ method, path, body, headers }: Parameters<TestServer['intercept']>[0]
	): Response | undefined {
		const token = headers.get('authorization') ?? '';
		if (path.endsWith('/keys/me/proof')) this.proven.add(token);
		const parts = path.slice('/api/v1/'.length).split('/');
		const [kind, id, ...rest] = parts;
		const route = `${method} ${kind} ${rest.join('/')}`;
		const say = (status: number, data?: unknown) =>
			new Response(
				data === undefined
					? null
					: JSON.stringify(this.lie(path, data)),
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
				[...this.members].map(([name, { id, role, resting, key }]) => ({
					...{ id, userId: `user-${name}`, name, email: `${name}@x` },
					...{ role, resting, ending: false },
					key: key && { keyId: key.keyId, publicKey: key.publicKey },
				}))
			);
		if (!this.proven.has(token)) return no('K-PR', 403);
		const sent = body as Body;
		if (method === 'PUT' || method === 'POST')
			this.writes.push({ person, path, body: sent });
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
		if (route === 'PUT orgs membership-key/pins') {
			if (sent.revision !== member.pinsRevision) return no('S-CF');
			member.pins = sent.pins;
			return say(200, { revision: ++member.pinsRevision });
		}
		if (route === 'PUT orgs membership-key/recovery') {
			if (sent.orgKeyId !== this.orgKey?.keyId) return no('O-VER');
			member.recovery = sent;
			return say(204);
		}
		if (sent.from !== member.key.publicKey) return no('V-IP', 400);
		const { from, wrap } = sent;
		if (route === 'PUT orgs keys') {
			if (!this.isManager(person)) return no('A-NATR', 403);
			if (this.orgKey) return no('O-KE');
			this.orgKey = {
				...{ keyId: 1, publicKey: sent.publicKey, stale: false },
				wraps: new Map([[person, { from, wrap }]]),
			};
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
			const grant = vault.grants.get(`member:${person}`)!;
			Object.assign(grant, { from, wrap });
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
			this.stored = await local.get(null);
			await local.clear();
		}
	}
}
