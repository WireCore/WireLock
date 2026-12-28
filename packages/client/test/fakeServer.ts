// The server in memory. `apps/server/test/client.test.ts` compares it with the
// real one.
import type {
	Change,
	ChangeResult,
	ChangesRequest,
	ItemDto,
	KeysDto,
	SyncAnswer,
	SyncRequest,
	VaultDto,
} from '../src/types.ts';
import { allows, type FakeOrg, type SharedVault } from './fakeOrg.ts';

interface Vault extends Omit<VaultDto, 'items' | 'full' | 'key' | 'name'> {
	key: string | null;
	name: string | null;
	org?: undefined;
}
type Item = ItemDto & { seq: number; moved: boolean };
type AnyVault = Vault | SharedVault;
interface Data {
	keys: KeysDto | null;
	vaults: Map<string, Vault>;
	items: Map<string, Item>;
	resets: Set<string>;
}

let epochs = 0;
export const newEpoch = () => `epoch-${epochs++}`.padEnd(22, '-');

export class FakeServer {
	data: Data = {
		keys: null,
		vaults: new Map(),
		items: new Map(),
		resets: new Set(),
	};
	// Ids of another account
	foreign = new Set<string>();
	maxItems = Infinity;
	pageSize = 1_000;
	// With `false` only the first conflict of an answer has `current`, as if it
	// were large already
	withCurrent = true;
	// The clock: a revision is never below it
	seconds = 0;
	private hasRoom = true;
	// The person has one account and is in this organisation
	org?: FakeOrg;
	person = '';
	// What a client must never do
	violations: string[] = [];

	// With what the person reaches in the organisation
	private reached(): Map<string, AnyVault> {
		const all = new Map<string, AnyVault>(this.data.vaults);
		for (const vault of this.org?.vaults.values() ?? [])
			if (this.org!.way(this.person, vault)) all.set(vault.id, vault);
		return all;
	}

	private right(vault: AnyVault) {
		return vault.org === undefined
			? 'manage'
			: this.org!.way(this.person, vault)!.right;
	}

	private itemsOf = (vault: AnyVault) =>
		vault.org === undefined ? this.data.items : this.org!.items;

	// The body of an answer to `POST /api/v1/<path>`, with its status
	handle(path: string, body: unknown): { status: number; body: unknown } {
		if (path === 'sync')
			return { status: 200, body: this.sync(body as SyncRequest) };
		const { epochs, changes, keys } = body as ChangesRequest;
		if (!this.data.keys) return { status: 404, body: { code: 'K-NF' } };
		if (keys !== undefined && keys !== this.data.keys.revision)
			return { status: 409, body: { code: 'S-CF' } };
		if (changes.length < 1 || changes.length > 200)
			return { status: 400, body: { code: 'V-IP' } };
		const known = new Map(Object.entries(epochs));
		this.hasRoom = true;
		const results = changes.map((change) => this.change(known, change));
		return { status: 200, body: { results } };
	}

	fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const path = url.split('/api/v1/')[1]!;
		const body = JSON.parse(init.body as string) as unknown;
		const answer = this.handle(path, body);
		return Response.json(answer.body, { status: answer.status });
	};

	snapshot(): Data {
		return structuredClone(this.data);
	}

	// `after-restore.js` gives every vault a new epoch
	restore(data: Data, renew = true): void {
		this.data = structuredClone(data);
		if (!renew) return;
		for (const vault of this.data.vaults.values()) vault.epoch = newEpoch();
	}

	// The daily job, for one entry
	purge(id: string): void {
		const item = this.data.items.get(id) ?? this.org?.items.get(id);
		if (!item || item.k === null || item.t === null) return;
		const { v } = item;
		this.bury(item, this.data.vaults.get(v) ?? this.org!.vaults.get(v)!);
	}

	sync(request: SyncRequest) {
		const { accountId, keys: revision, vaults: named } = request;
		const { keys, resets } = this.data;
		const vaults = this.reached();
		const known = new Map(Object.entries(named));
		for (const vault of vaults.values()) {
			const client = known.get(vault.id);
			if (
				client?.epoch === vault.epoch &&
				client.seq > vault.seq &&
				allows(this.right(vault), 'write')
			)
				vault.epoch = newEpoch();
		}
		const isCurrent =
			keys?.revision === revision && keys.accountId === accountId;
		const missing = [...known.keys()].filter((id) => !vaults.has(id));
		const lost = missing.filter(
			(id) => !this.org?.isGone && this.org?.vaults.has(id)
		);
		const org = this.org?.orgFor(this.person);
		if (org && request.teams?.[org.id] === org.teamsRevision)
			delete org.teams;
		const answer: SyncAnswer = {
			...(resets.has(accountId ?? '') && { reset: true }),
			...(!isCurrent && { keys }),
			vaults: [],
			deletedVaults: [],
			unknownVaults: missing.filter((id) => !lost.includes(id)),
			...(lost.length > 0 && { lostVaults: lost }),
			orgs: org ? [org] : [],
			more: false,
		};
		let count = 0;
		const sorted = [...vaults.values()].sort((a, b) =>
			a.id < b.id ? -1 : 1
		);
		for (const vault of sorted) {
			const { id, name, revision, seq, epoch } = vault;
			const client = known.get(id);
			if (name === null) {
				if (client) answer.deletedVaults.push(id);
				continue;
			}
			const full = client?.epoch !== epoch || client.seq > seq;
			const from = full ? 0 : client.seq;
			if (from >= seq) continue;
			if (count >= this.pageSize) {
				answer.more = true;
				continue;
			}
			const newer = [...this.itemsOf(vault).values()]
				.filter((item) => item.v === id && item.seq > from)
				.sort((a, b) => a.seq - b.seq);
			const page = newer.slice(0, this.pageSize - count);
			count += page.length;
			const reached =
				count < this.pageSize ? seq : (page.at(-1)?.seq ?? from);
			if (reached < seq) answer.more = true;
			answer.vaults.push({
				...(vault.org === undefined
					? {
							key: vault.key!,
							...(vault.sealed && { sealed: vault.sealed }),
						}
					: this.org!.wrap(this.person, vault)),
				...{ id, name, revision, epoch },
				seq: reached,
				full,
				items: page.map(toDto),
			});
		}
		return answer;
	}

	private next = (revision: number) => Math.max(revision + 1, this.seconds);

	private change(known: Map<string, string>, change: Change): ChangeResult {
		const { vaults: own } = this.data;
		const vaults = this.reached();
		const { id, revision } = change;
		const inEpoch = (vault: AnyVault) =>
			known.get(vault.id) === vault.epoch;
		const refused = (
			code: Extract<ChangeResult, { ok: false }>['code'],
			current?: Item
		): ChangeResult => {
			const fits = !!current && this.hasRoom;
			if (fits) this.hasRoom = this.withCurrent;
			const result = { id, ok: false as const, code };
			return fits ? { ...result, current: toDto(current) } : result;
		};
		const vault = vaults.get(id);
		const stored = this.data.items.get(id) ?? this.org?.items.get(id);
		// In a vault without access it is as if it did not exist
		const item = stored && vaults.has(stored.v) ? stored : undefined;
		switch (change.kind) {
			case 'vault': {
				const { key, name } = change;
				if (key !== undefined && this.org?.vaults.has(id))
					this.violations.push(`${id} sent as a private vault`);
				if (key === undefined && vault?.org === undefined)
					return refused(vault ? 'V-IP' : 'NF');
				const accept = (vault: AnyVault): ChangeResult => {
					known.set(id, vault.epoch);
					const { revision, epoch } = vault;
					return { id, ok: true, revision, epoch };
				};
				if (!vault) {
					if (revision !== 0) return refused('NF');
					if ((change.keyId ?? 1) !== this.data.keys!.record.keyId)
						return refused('S-SL');
					if (this.foreign.has(id)) return refused('EX');
					const epoch = newEpoch();
					const created = {
						id,
						key: key!,
						name,
						revision: this.next(0),
						seq: 1,
						epoch,
					};
					own.set(id, created);
					return accept(created);
				}
				if (vault.name === null)
					return refused(revision === 0 ? 'EX' : 'NF');
				if (vault.org === undefined && vault.sealed)
					return refused('S-SL');
				if (vault.org !== undefined && key !== undefined)
					return refused('V-IP');
				if (!allows(this.right(vault), 'manage'))
					return refused('A-NATR');
				const repeated =
					vault.name === name &&
					(vault.org !== undefined || vault.key === key);
				if (revision === 0 && repeated && !known.has(id))
					return accept(vault);
				if (!inEpoch(vault)) return refused('S-EP');
				if (repeated) return accept(vault);
				if (vault.revision !== revision) return refused('S-CF');
				Object.assign(vault, {
					name,
					...(key !== undefined && { key }),
				});
				vault.revision = this.next(vault.revision);
				vault.seq++;
				return accept(vault);
			}
			case 'deleteVault': {
				if (!vault) return refused('NF');
				if (vault.name === null)
					return { id, ok: true, revision: vault.revision };
				if (!allows(this.right(vault), 'manage'))
					return refused('A-NATR');
				if (!inEpoch(vault)) return refused('S-EP');
				if (vault.revision !== revision || vault.seq !== change.seq)
					return refused('S-CF');
				const heir =
					vault.org === undefined
						? [...own.values()]
								.sort((a, b) => (a.id < b.id ? -1 : 1))
								.find(
									(other) =>
										other !== vault && other.key !== null
								)
						: undefined;
				const items = this.itemsOf(vault);
				for (const inside of [...items.values()]) {
					if (inside.v !== id) continue;
					if (inside.moved && heir) {
						inside.v = heir.id;
						this.bury(inside, heir);
						continue;
					}
					vault.revision = Math.max(vault.revision, inside.revision);
					items.delete(inside.id);
				}
				vault.name = null;
				if (vault.org === undefined) vault.key = null;
				vault.revision = this.next(vault.revision);
				vault.seq++;
				return { id, ok: true, revision: vault.revision };
			}
			case 'item': {
				const { v, k, d, t, kv } = change;
				const target = vaults.get(v);
				if (!target || target.name === null) return refused('NF');
				if (target.org === undefined && target.sealed)
					return refused('S-SL');
				if (!allows(this.right(target), 'write'))
					return refused('A-NATR');
				if (!inEpoch(target)) return refused('S-EP');
				if (target.org === undefined && kv !== undefined)
					return refused('V-IP');
				if (target.org !== undefined && kv !== target.version)
					return refused('S-KV');
				if (!item && revision !== 0) return refused('NF');
				if (this.foreign.has(id) || (stored && !item))
					return refused('EX');
				const source = item && vaults.get(item.v)!;
				if (source && source !== target && (source.org ?? target.org))
					return refused('V-IP');
				if (source && !inEpoch(source)) return refused('S-EP');
				if (
					item?.v === v &&
					item.k === k &&
					item.d === d &&
					item.t === t
				)
					return { id, ok: true, revision: item.revision };
				if (item && item.revision !== revision)
					return refused('S-CF', item);
				if (!item || item.k === null) {
					const live = [...this.itemsOf(target).values()].filter(
						(i) => i.k !== null
					);
					const max = target.org ? this.org! : this;
					if (live.length >= max.maxItems) return refused('S-FL');
				}
				// Above what a deleted vault had in it
				const before = [...vaults.values()]
					.filter((vault) => vault.name === null)
					.map((vault) => vault.revision);
				const next = this.next(
					item ? revision : Math.max(0, ...before)
				);
				const moved = !!source && source !== target;
				target.seq++;
				if (moved) source.seq++;
				this.itemsOf(target).set(id, {
					...{ id, v, k, d, t },
					...(kv !== undefined && {
						kv,
						editedAt:
							item?.d === d ? item.editedAt : this.seconds * 1000,
					}),
					revision: next,
					seq: target.seq,
					moved: moved || (item?.moved ?? false),
				});
				return { id, ok: true, revision: next };
			}
			case 'deleteItem': {
				if (!item) return refused('NF');
				const inside = vaults.get(item.v)!;
				if (!allows(this.right(inside), 'manage'))
					return refused('A-NATR');
				if (!inEpoch(inside)) return refused('S-EP');
				if (item.k !== null) {
					if (item.revision !== revision)
						return refused('S-CF', item);
					this.bury(item, inside);
				}
				return { id, ok: true, revision: item.revision };
			}
		}
	}

	private bury(item: Item, vault: AnyVault): void {
		vault.seq++;
		Object.assign(item, { k: null, d: null, seq: vault.seq });
		item.revision = this.next(item.revision);
	}
}

const toDto = ({ id, v, k, d, t, revision, kv, editedAt }: Item): ItemDto => ({
	...{ id, v, k, d, t, revision },
	...(kv !== undefined && { kv, editedAt }),
});
