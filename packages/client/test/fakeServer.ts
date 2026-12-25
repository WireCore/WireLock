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

interface Vault extends Omit<VaultDto, 'items' | 'full' | 'key' | 'name'> {
	key: string | null;
	name: string | null;
}
type Item = ItemDto & { seq: number; moved: boolean };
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
		const item = this.data.items.get(id);
		if (!item || item.k === null || item.t === null) return;
		this.bury(item, this.data.vaults.get(item.v)!);
	}

	sync({ accountId, keys: revision, vaults: named }: SyncRequest) {
		const { keys, vaults, items, resets } = this.data;
		const known = new Map(Object.entries(named));
		for (const vault of vaults.values()) {
			const client = known.get(vault.id);
			if (client?.epoch === vault.epoch && client.seq > vault.seq)
				vault.epoch = newEpoch();
		}
		const isCurrent =
			keys?.revision === revision && keys.accountId === accountId;
		const answer: SyncAnswer = {
			...(resets.has(accountId ?? '') && { reset: true }),
			...(!isCurrent && { keys }),
			vaults: [],
			deletedVaults: [],
			unknownVaults: [...known.keys()].filter((id) => !vaults.has(id)),
			more: false,
		};
		let count = 0;
		const sorted = [...vaults.values()].sort((a, b) =>
			a.id < b.id ? -1 : 1
		);
		for (const { key, name, ...vault } of sorted) {
			const { id, seq, epoch } = vault;
			const client = known.get(id);
			if (key === null || name === null) {
				if (client) answer.deletedVaults.push(id);
				continue;
			}
			const full = client?.epoch !== epoch;
			const from = full ? 0 : client.seq;
			if (from >= seq) continue;
			if (count >= this.pageSize) {
				answer.more = true;
				continue;
			}
			const newer = [...items.values()]
				.filter((item) => item.v === id && item.seq > from)
				.sort((a, b) => a.seq - b.seq);
			const page = newer.slice(0, this.pageSize - count);
			count += page.length;
			const reached =
				count < this.pageSize ? seq : (page.at(-1)?.seq ?? from);
			if (reached < seq) answer.more = true;
			answer.vaults.push({
				...vault,
				key,
				name,
				seq: reached,
				full,
				items: page.map(toDto),
			});
		}
		return answer;
	}

	private next = (revision: number) => Math.max(revision + 1, this.seconds);

	private change(known: Map<string, string>, change: Change): ChangeResult {
		const { vaults, items } = this.data;
		const { id, revision } = change;
		const inEpoch = (vault: Vault) => known.get(vault.id) === vault.epoch;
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
		const item = items.get(id);
		switch (change.kind) {
			case 'vault': {
				const { key, name } = change;
				const accept = (vault: Vault): ChangeResult => {
					known.set(id, vault.epoch);
					const { revision, epoch } = vault;
					return { id, ok: true, revision, epoch };
				};
				if (!vault) {
					if (revision !== 0) return refused('NF');
					if (this.foreign.has(id)) return refused('EX');
					const epoch = newEpoch();
					const created = {
						id,
						key,
						name,
						revision: this.next(0),
						seq: 1,
						epoch,
					};
					vaults.set(id, created);
					return accept(created);
				}
				if (vault.key === null)
					return refused(revision === 0 ? 'EX' : 'NF');
				const repeated = vault.key === key && vault.name === name;
				if (revision === 0 && repeated && !known.has(id))
					return accept(vault);
				if (!inEpoch(vault)) return refused('S-EP');
				if (repeated) return accept(vault);
				if (vault.revision !== revision) return refused('S-CF');
				Object.assign(vault, { key, name });
				vault.revision = this.next(vault.revision);
				vault.seq++;
				return accept(vault);
			}
			case 'deleteVault': {
				if (!vault) return refused('NF');
				if (vault.key === null)
					return { id, ok: true, revision: vault.revision };
				if (!inEpoch(vault)) return refused('S-EP');
				if (vault.revision !== revision || vault.seq !== change.seq)
					return refused('S-CF');
				const heir = [...vaults.values()]
					.sort((a, b) => (a.id < b.id ? -1 : 1))
					.find((other) => other !== vault && other.key !== null);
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
				vault.key = vault.name = null;
				vault.revision = this.next(vault.revision);
				vault.seq++;
				return { id, ok: true, revision: vault.revision };
			}
			case 'item': {
				const { v, k, d, t } = change;
				const target = vaults.get(v);
				if (!target || target.key === null) return refused('NF');
				if (!inEpoch(target)) return refused('S-EP');
				if (!item && revision !== 0) return refused('NF');
				if (this.foreign.has(id)) return refused('EX');
				const source = item && vaults.get(item.v)!;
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
					const live = [...items.values()].filter(
						(i) => i.k !== null
					);
					if (live.length >= this.maxItems) return refused('S-FL');
				}
				// Above what a deleted vault had in it
				const before = [...vaults.values()]
					.filter((vault) => vault.key === null)
					.map((vault) => vault.revision);
				const next = this.next(
					item ? revision : Math.max(0, ...before)
				);
				const moved = !!source && source !== target;
				target.seq++;
				if (moved) source.seq++;
				items.set(id, {
					...{ id, v, k, d, t },
					revision: next,
					seq: target.seq,
					moved: moved || (item?.moved ?? false),
				});
				return { id, ok: true, revision: next };
			}
			case 'deleteItem': {
				if (!item) return refused('NF');
				const inside = vaults.get(item.v)!;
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

	private bury(item: Item, vault: Vault): void {
		vault.seq++;
		Object.assign(item, { k: null, d: null, seq: vault.seq });
		item.revision = this.next(item.revision);
	}
}

const toDto = ({ id, v, k, d, t, revision }: Item): ItemDto => ({
	id,
	v,
	k,
	d,
	t,
	revision,
});
