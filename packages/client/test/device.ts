import type { ItemContent } from '@wirelock/core';
import vectors from '../../core/test/vectors/vectors.json' with { type: 'json' };
import { ITEM, VAULT } from '../src/draft.ts';
import type { Entry } from '../src/index.ts';
import type { Replica, ReplicaPatch, StoredRecord } from '../src/types.ts';

export const id = (name: string) => name.padEnd(22, '-');
export const ACCOUNT_ID = id('account');

// Envelopes in the right form, but readable: the server checks the form, and a
// record which was sealed for another vault or entry does not open.
let nonce = 0;
export const resetNonce = () => {
	nonce = 0;
};
const encode = (value: unknown) =>
	btoa(JSON.stringify(value).padEnd(16))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replaceAll('=', '');
const decode = (envelope: string): unknown =>
	JSON.parse(
		atob(
			envelope
				.split('.')
				.at(-1)!
				.replaceAll('-', '+')
				.replaceAll('_', '/')
		)
	);
const iv = () => String(nonce++).padStart(16, '0');
const envelope = (value: unknown) => `wl1.a256gcm.${iv()}.${encode(value)}`;

// `to`: the key it is sealed to, of a vault of an organisation
export const vaultKey = (name: string, to?: string) =>
	`wl1.x25519a-hkdf-a256gcm.${'A'.repeat(43)}.${iv()}.${encode({ name, to })}`;
export const vaultRecord = (name: string, key = vaultKey(name)) => ({
	account: ACCOUNT_ID,
	key,
	name: envelope({ name }),
});
export const nameOf = (vault: StoredRecord) =>
	(decode(vault.name!) as { name: string }).name;

export const seal = (
	itemId: string,
	v: string,
	vault: StoredRecord,
	content: ItemContent,
	t?: number | null
): StoredRecord => ({
	v,
	k: envelope({ v, itemId, key: vault.key }),
	d: envelope(content),
	...(t != null && { t }),
});

// The key in the wrap of a vault of an organisation: everybody has another wrap
export const keyIn = (wrap: string) => (decode(wrap) as { name: string }).name;
export const sealedTo = (wrap: string) => (decode(wrap) as { to: string }).to;
export const sealShared = (
	itemId: string,
	v: string,
	{ key, version }: { key: string; version: number },
	content: ItemContent,
	t?: number | null
): StoredRecord => ({
	v,
	k: envelope({ v, itemId, key }),
	d: envelope(content),
	kv: version,
	...(t != null && { t }),
});
// Only the item key again, as a renewal and an unlocked page do it
export const rewrap = (
	itemId: string,
	{ v, d, t }: { v: string; d: string; t?: number | null },
	{ key, version }: { key: string; version: number }
): StoredRecord => ({
	...{ v, d, kv: version, k: envelope({ v, itemId, key }) },
	...(t != null && { t }),
});
export const sealName = (name: string, key: string) => envelope({ name, key });
export const nameIn = (sealed: string) =>
	decode(sealed) as { name: string; key: string };
// The vault, the entry and the key that `k` is for
export const insideOf = (k: string) =>
	decode(k) as { v: string; itemId: string; key: string };

export const contentOf = (d: string) => decode(d) as ItemContent;

export function open(
	itemId: string,
	record: StoredRecord,
	vault: StoredRecord | null | undefined
): Entry {
	const { v, k, t } = record;
	const inside = decode(k!) as { v: string; itemId: string; key: string };
	if (inside.v !== v || inside.itemId !== itemId || inside.key !== vault?.key)
		throw new Error(`${itemId} does not open`);
	return { v, t, content: contentOf(record.d!) };
}

export const accountRecord = {
	...vectors.account.record,
	keyId: 1 as const,
};

// The copy on a device, with the writing rules of the extension's `serverArea`
export class Device {
	records: Replica['records'] = new Map();
	revisions: Replica['revisions'] = new Map();
	marks: Replica['marks'] = new Map();
	vaults: Replica['vaults'] = new Map();
	orgs: Replica['orgs'] = [];
	kept: Replica['kept'] = new Map();
	sealed: Replica['sealed'] = [];
	unmoved: Replica['unmoved'] = [];
	// Called before each write of the sync; throws to end the browser there
	beforeApply: () => void = () => undefined;

	async read(): Promise<Replica> {
		return {
			records: new Map(this.records),
			revisions: new Map(this.revisions),
			marks: structuredClone(this.marks),
			vaults: new Map(this.vaults),
			orgs: structuredClone(this.orgs),
			kept: structuredClone(this.kept),
			sealed: this.sealed,
			unmoved: this.unmoved,
		};
	}

	async apply(change: (now: Replica) => ReplicaPatch): Promise<void> {
		this.beforeApply();
		const patch = change(await this.read());
		const write = <T>(
			map: Map<string, T>,
			by?: Map<string, T | undefined>
		) =>
			by?.forEach((value, key) => {
				if (value === undefined) map.delete(key);
				else map.set(key, structuredClone(value));
			});
		write(this.records, patch.records);
		write(this.revisions, patch.revisions);
		write(this.marks, patch.marks);
		write(this.vaults, patch.vaults);
		write(this.kept, patch.kept);
		if (patch.orgs) this.orgs = structuredClone(patch.orgs);
		if (patch.sealed) this.sealed = patch.sealed;
		if (patch.unmoved) this.unmoved = patch.unmoved;
	}

	// What a page does: `null` removes
	save(key: string, value: StoredRecord | null): void {
		const before = this.records.get(key) ?? null;
		if (value === null && before === null) return;
		this.records.set(key, value);
		const mark = this.marks.get(key);
		if (!mark) {
			const revision = this.revisions.get(key) ?? 0;
			this.marks.set(key, { revision, base: before });
		} else if (
			value === null &&
			mark.base === null &&
			mark.sent === undefined &&
			mark.theirs === undefined
		) {
			this.marks.delete(key);
			this.records.delete(key);
		}
	}

	item = (name: string) => this.records.get(ITEM + id(name)) ?? undefined;
	mark = (name: string) => this.marks.get(ITEM + id(name));
	vault = (vaultId: string) => this.records.get(VAULT + vaultId) ?? undefined;

	open(itemId: string): Entry | undefined {
		const record = this.records.get(ITEM + itemId);
		return record ? open(itemId, record, this.vault(record.v!)) : undefined;
	}

	list(prefix: string): string[] {
		return [...this.records]
			.filter(([key, record]) => key.startsWith(prefix) && record)
			.map(([key]) => key.slice(prefix.length));
	}
}
