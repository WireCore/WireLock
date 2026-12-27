// An organisation in memory, by the rules of docs/protocol.md: who reaches which
// vault, and what a renewal does. `FakeServer` answers for each person.
import type { ItemDto, OrgDto, Right, Shared } from '../src/types.ts';
import {
	id,
	insideOf,
	nameIn,
	rewrap,
	sealedTo,
	sealName,
	vaultKey,
} from './device.ts';

export interface SharedVault {
	id: string;
	org: string;
	// null: deleted
	name: string | null;
	revision: number;
	seq: number;
	epoch: string;
	version: number;
	// Stands for the vault key
	raw: string;
	stale: boolean;
	exposedAt?: number;
	// By `member:<person>`, `team:<id>` or `org`
	grants: Map<string, Right>;
}
export type StoredItem = ItemDto & { seq: number; moved: boolean };

interface Member {
	role: OrgDto['role'];
	resting: boolean;
}
type Way = Pick<Shared, 'right' | 'via' | 'team'>;

const RIGHTS: Right[] = ['read', 'write', 'manage'];
export const allows = (right: Right, needed: Right) =>
	RIGHTS.indexOf(right) >= RIGHTS.indexOf(needed);

// Keys of members, teams and the org have a name with their number, as `ann#1`
const publicKey = (name: string) =>
	btoa(name.padEnd(32, '.')).replaceAll('=', '');
const nameOf = (key: string) => atob(key).replace(/\.+$/, '');
const privateKey = (name: string, to: string) =>
	`wl1.x25519a-hkdf-a256gcm.${'A'.repeat(43)}.${'0'.repeat(16)}.${btoa(`${name}<${to}`.padEnd(64, '.')).replaceAll('=', '')}`;
const isPrivateKey = (wrap: string, name: string, to: string) =>
	nameOf(wrap.split('.').at(-1)!) === `${name}<${to}`;

// Whether the key of a vault opens on the way over the membership and, for a team
// or the org, its key
export function opens(
	wrap: string,
	via: Shared['via'],
	member: OrgDto['key'],
	group?: { publicKey: string; wrap: string }
): boolean {
	if (!member) return false;
	const own = nameOf(member.publicKey);
	if (!isPrivateKey(member.wrap, own, 'user')) return false;
	if (via === 'member') return sealedTo(wrap) === own;
	const name = group && nameOf(group.publicKey);
	return (
		!!name && sealedTo(wrap) === name && isPrivateKey(group.wrap, name, own)
	);
}

export class FakeOrg {
	readonly id: string;
	// Deleted with all of it
	isGone = false;
	members = new Map<string, Member>();
	teams = new Map<string, Set<string>>();
	vaults = new Map<string, SharedVault>();
	items = new Map<string, StoredItem>();
	maxItems = Infinity;
	private wraps = new Map<string, string>();
	private keys = 0;
	private keyIds = new Map<string, number>();

	constructor(id = 'org-1') {
		this.id = id;
	}

	add(vault: string, grants: Record<string, Right>, epoch: string): void {
		const raw = `${vault}#1#${this.keys++}`;
		this.vaults.set(vault, {
			id: vault,
			org: this.id,
			name: sealName(vault, raw),
			revision: 1,
			seq: 1,
			epoch,
			version: 1,
			raw,
			stale: false,
			grants: new Map(Object.entries(grants)),
		});
	}

	// `name`: a person, a team or `org`
	private keyId = (name: string) => this.keyIds.get(name) ?? 1;
	private keyOf = (name: string) => `${name}#${this.keyId(name)}`;
	private keyFor = (person: string, { via, team }: Way) =>
		this.keyOf(via === 'member' ? person : via === 'org' ? 'org' : team!);

	// Another key: whoever reaches a vault over it gets the vault again
	renewKey(name: string): void {
		this.change(() => this.keyIds.set(name, this.keyId(name) + 1));
	}

	// The highest right counts
	way(person: string, vault: SharedVault): Way | undefined {
		const member = this.members.get(person);
		if (!member || member.resting || this.isGone) return undefined;
		const ways: Way[] = [];
		for (const [grantee, right] of vault.grants) {
			const [kind, name] = grantee.split(':');
			if (kind === 'member' && name === person)
				ways.push({ right, via: 'member' });
			if (kind === 'team' && this.teams.get(name!)?.has(person))
				ways.push({ right, via: 'team', team: id(name!) });
			if (kind === 'org' && member.role !== 'member')
				ways.push({ right: 'manage', via: 'org' });
		}
		return ways.sort(
			(a, b) => RIGHTS.indexOf(b.right) - RIGHTS.indexOf(a.right)
		)[0];
	}

	wrap(person: string, vault: SharedVault): { key: string; shared: Shared } {
		const way = this.way(person, vault)!;
		const { raw, version, stale, exposedAt, org } = vault;
		const to = this.keyFor(person, way);
		const name = [person, raw, way.via, to].join('/');
		if (!this.wraps.has(name)) this.wraps.set(name, vaultKey(raw, to));
		return {
			key: this.wraps.get(name)!,
			shared: {
				...{ org, ...way, from: publicKey('sender'), version, stale },
				...(exposedAt !== undefined && { exposedAt }),
			},
		};
	}

	private wayAndKey(person: string, vault: SharedVault) {
		const way = this.way(person, vault);
		return way && JSON.stringify([way, this.keyFor(person, way)]);
	}

	// Members, roles, teams and grants change in here: vaults whose way is another
	// one for somebody come again, and who loses one leaves it stale
	change(work: () => void): void {
		const ways = () =>
			[...this.vaults.values()].flatMap((vault) =>
				[...this.members.keys()].map(
					(person) => [vault, this.wayAndKey(person, vault)] as const
				)
			);
		const members = [...this.members.keys()];
		const before = ways();
		work();
		for (const [i, [vault, way]] of before.entries()) {
			const person = members[i % members.length]!;
			const now = this.wayAndKey(person, vault);
			if (way === now) continue;
			vault.revision++;
			vault.seq++;
			if (now === undefined && !this.members.get(person)?.resting)
				vault.stale = true;
		}
	}

	// A new vault key: every entry that is no tombstone comes again
	renew(id: string): void {
		const vault = this.vaults.get(id)!;
		vault.version++;
		vault.raw = `${id}#${vault.version}#${this.keys++}`;
		vault.name = sealName(nameIn(vault.name!).name, vault.raw);
		vault.stale = false;
		vault.revision++;
		const key = { key: vault.raw, version: vault.version };
		for (const item of this.items.values()) {
			if (item.v !== id || item.k === null) continue;
			const { k, kv } = rewrap(item.id, { ...item, d: item.d! }, key);
			Object.assign(item, { k, kv, seq: ++vault.seq });
		}
		vault.seq++;
	}

	orgFor(person: string): OrgDto | undefined {
		const member = this.members.get(person);
		if (!member || this.isGone) return undefined;
		const { role, resting } = member;
		const memberId = id(`member-${person}`);
		const basis = { id: this.id, name: 'Org', role, memberId, resting };
		if (resting) return basis;
		const own = this.keyOf(person);
		const keyOf = (name: string) => ({
			keyId: this.keyId(name),
			publicKey: publicKey(this.keyOf(name)),
			stale: false,
		});
		const sent = (name: string) => ({
			from: publicKey('sender'),
			wrap: privateKey(this.keyOf(name), own),
		});
		return {
			...basis,
			key: { ...keyOf(person), wrap: privateKey(own, 'user') },
			nextKeyId: this.keyId(person) + 1,
			pinsRevision: 0,
			orgKey: {
				...keyOf('org'),
				own: role === 'member' ? null : sent('org'),
			},
			adminsSeeAll: true,
			requests: 0,
			...(this.teams.size > 0 && {
				teamsRevision: JSON.stringify(
					[...this.teams].map(([team, of]) => [
						...[own, this.keyOf(id(team)), this.keyOf('org')],
						...of,
					])
				),
				teams: [...this.teams].map(([team, of]) => ({
					...{ id: id(team), name: team, key: keyOf(id(team)) },
					org: sent(id(team)),
					members: [...of].map((name) => id(`member-${name}`)),
					own: of.has(person) ? sent(id(team)) : null,
				})),
			}),
		};
	}

	// What does not open with the current key of its vault
	damaged(): string[] {
		return [...this.items.values()].flatMap(({ id, v, k, kv }) => {
			if (k === null) return [];
			const vault = this.vaults.get(v)!;
			const inside = insideOf(k);
			const opens =
				kv === vault.version &&
				inside.key === vault.raw &&
				inside.v === v &&
				inside.itemId === id;
			return opens ? [] : [id];
		});
	}
}
