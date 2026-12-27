// Vaults of organisations: other people take part in them, access and rights can
// go and come back, and their key is renewed. Nothing here opens anything.
import { ACCOUNT, Draft, ITEM, VAULT } from './draft.ts';
import { same, type Local } from './settle.ts';
import type { AccountRecord } from '@wirelock/core';
import type {
	ItemDto,
	Kept,
	Mark,
	OldGrant,
	OrgDto,
	Replica,
	ReplicaStore,
	Right,
	StoredRecord,
	Theirs,
	VaultDto,
} from './types.ts';

const RIGHTS: Right[] = ['read', 'write', 'manage'];

const GONE: Local = { record: null, revision: 0 };

// The record of a vault of an organisation with its grant, also if the vault was
// removed here. Undefined: a private one, or none.
export function sharedVault(
	draft: Draft,
	id: string | undefined
): StoredRecord | undefined {
	const { record, mark } = draft.local(VAULT + id);
	const vault = record ?? mark?.theirs?.record ?? mark?.base;
	return vault?.org === undefined ? undefined : vault;
}

export const allows = (
	{ right }: StoredRecord,
	needed: 'write' | 'manage'
): boolean => RIGHTS.indexOf(right!) >= RIGHTS.indexOf(needed);

// Whether the device has lost the access to the vault while changes in it wait.
// Pages do not show them.
export const isHidden = (now: Replica, vault: string): boolean =>
	new Draft(now).isHidden(vault);

// An entry stays in its vault, so all versions of it name the same one
const versionsOf = ({ record, mark }: Local): StoredRecord[] =>
	[
		record,
		mark?.base,
		mark?.sent,
		mark?.theirs?.record,
		mark?.theirs?.server?.record,
	].filter((version) => !!version);
export const placeOf = (local: Local): string | undefined =>
	versionsOf(local)[0]?.v;

// A move across the border of an organisation always makes a new entry. So one that
// the server names elsewhere is another entry, whose id was free again or was taken by
// somebody. It must never meet what waits here: that could go to other people.
export function isForeign(
	draft: Draft,
	local: Local,
	{ v, kv }: ItemDto
): boolean {
	const isShared = (id: string) =>
		!!sharedVault(draft, id) || draft.kept.has(id);
	return versionsOf(local).some(
		({ v: old }) =>
			old !== v && (kv !== undefined || isShared(v) || isShared(old!))
	);
}

// Whether the device has a private vault under this id, also one that was removed here
export function hasPrivate(draft: Draft, id: string): boolean {
	const { record, mark } = draft.local(VAULT + id);
	return !!(record || mark) && !sharedVault(draft, id);
}

// Whether the vault is only another one with the same id, private or not. The server
// frees that of an organisation which is deleted.
export function isOfOther(
	draft: Draft,
	{ id, shared }: Pick<VaultDto, 'id' | 'shared'>
): boolean {
	if (hasPrivate(draft, id)) return false;
	const old = sharedVault(draft, id) ?? draft.kept.get(id)?.grants[0];
	return !!old && old.org !== shared?.org;
}

// `change` returns its argument for what stays
function changeVersions(
	local: Local,
	change: (version: StoredRecord) => StoredRecord
): Local {
	if (versionsOf(local).every((version) => change(version) === version))
		return local;
	const on = <T extends StoredRecord | null>(version: T) =>
		version && change(version);
	const theirsOf = (theirs: Theirs): Theirs => ({
		...theirs,
		record: on(theirs.record),
		...(theirs.server && { server: theirsOf(theirs.server) }),
	});
	const { record, mark } = local;
	return {
		...local,
		record: on(record),
		...(mark && {
			mark: {
				...mark,
				base: on(mark.base),
				...(mark.sent !== undefined && { sent: on(mark.sent) }),
				...(mark.theirs && { theirs: theirsOf(mark.theirs) }),
			},
		}),
	};
}

// Renewing a vault seals the item keys anew and leaves the contents, which nobody
// else can have made: with the same `d` it is the same version, now under this key
export const refresh = (local: Local, server: StoredRecord): Local =>
	changeVersions(local, (version) =>
		version.v !== server.v ||
		version.d !== server.d ||
		(version.k === server.k &&
			version.kv === server.kv &&
			version.editedAt === server.editedAt)
			? version
			: {
					...version,
					k: server.k,
					kv: server.kv,
					editedAt: server.editedAt,
				}
	);

const itemKeys = (draft: Draft): string[] =>
	[...new Set([...draft.records.keys(), ...draft.marks.keys()])].filter(
		(key) => key.startsWith(ITEM)
	);

// With all it takes to open it: what it hangs on can be renewed too
function oldGrant(
	{ account, org, key, from, via, team, version }: StoredRecord,
	{ orgs, records }: Replica
): OldGrant {
	const now = orgs.find(({ id }) => id === org);
	const { keyId = 1 } = (records.get(ACCOUNT + account) ??
		{}) as Partial<AccountRecord>;
	const group =
		via === 'team' ? now?.teams?.find(({ id }) => id === team) : undefined;
	const pair = via === 'org' ? now?.orgKey : group?.key;
	const own = via === 'org' ? now?.orgKey?.own : group?.own;
	return {
		...{ kv: version!, version: version!, org: org! },
		...{ key: key!, from: from!, via: via! },
		...(team !== undefined && { team }),
		...(now && {
			memberId: now.memberId,
			member: now.key && { userKeyId: keyId, ...now.key },
		}),
		...(pair &&
			own && {
				group: {
					keyId: pair.keyId,
					publicKey: pair.publicKey,
					...own,
				},
			}),
	};
}

// One that is there already was taken with the keys of its time
function withGrant(draft: Draft, id: string, vault: StoredRecord): OldGrant[] {
	const { grants } = draft.kept.get(id) ?? { grants: [] as OldGrant[] };
	return grants.some(({ kv }) => kv === vault.version)
		? grants
		: [...grants, oldGrant(vault, draft.now)];
}

const versionOfName = ({ nameVersion, version }: StoredRecord) =>
	nameVersion ?? version!;

// A vault of an organisation as the server has it now. `isFull`: from the beginning
export function pullVault(
	draft: Draft,
	account: string,
	{ id, key, name, revision, epoch, shared }: VaultDto,
	isFull: boolean
): Local {
	const server: StoredRecord = { account, key, name, ...shared };
	const wasThere = draft.now.vaults.has(id);
	const kept = draft.kept.get(id);
	const local = kept?.vault
		? { ...kept.vault, revision: kept.vault.mark.revision }
		: draft.local(VAULT + id);
	let grants = kept?.grants ?? [];
	const old = kept?.vault ? undefined : sharedVault(draft, id);
	// A deleted vault, too, comes back only with a backup
	const isRewound = wasThere ? isFull : kept?.epoch !== epoch;
	if (old) grants = withGrant(draft, id, old);

	// Of another history: its versions can be other keys with the same number. With
	// the very same wrap both have been one up to there.
	const labels = new Map<number, number>();
	const isSame = grants.some(
		(grant) => grant.kv === server.version && grant.key === key
	);
	if (isRewound) {
		let label = Math.min(0, ...grants.map(({ kv }) => kv));
		grants = grants.map((grant) => {
			if (grant.kv < 0 || (isSame && grant.kv <= server.version!))
				return grant;
			labels.set(grant.kv, --label);
			return { ...grant, kv: label };
		});
		for (const itemKey of itemKeys(draft)) {
			const item = draft.local(itemKey);
			if (placeOf(item) !== id) continue;
			const relabelled = changeVersions(item, (version) => {
				const kv = labels.get(version.kv!);
				return kv === undefined ? version : { ...version, kv };
			});
			if (relabelled !== item) draft.set(itemKey, relabelled);
		}
	}
	draft.patch.kept.set(id, { epoch, grants });
	const withName = (record: StoredRecord): StoredRecord => {
		const by = versionOfName(record);
		const nameVersion = labels.get(by) ?? by;
		return {
			...server,
			name: record.name,
			...(nameVersion !== server.version && { nameVersion }),
		};
	};
	return settleName(local, { record: server, revision }, withName, isRewound);
}

// Only the name is up to the people here; all else comes from the server.
// `withName`: the server's record with the name of another one.
function settleName(
	{ record, mark, revision }: Local,
	theirs: Theirs,
	withName: (record: StoredRecord) => StoredRecord,
	isRewound: boolean
): Local {
	const server = theirs.record!;
	const mine = record && withName(record);
	const go = (): Local => ({
		record: mine,
		mark: { revision: theirs.revision, base: server },
		revision: theirs.revision,
	});
	const take: Local = { record: server, revision: theirs.revision };
	if (!mark) {
		// From an older backup: the later name goes up again
		const isOlder = isRewound && theirs.revision < revision;
		return mine && isOlder && allows(server, 'manage') ? go() : take;
	}
	if (mine?.name === server.name) return take;
	const { base, sent } = mark;
	if (sent && sent.name === server.name) return go();
	if (base?.name === server.name) {
		// It can still arrive, but not with another revision
		const isOpen =
			!isRewound &&
			sent !== undefined &&
			theirs.revision === mark.revision;
		return isOpen
			? { record: mine, mark: { ...mark, base: server }, revision }
			: go();
	}
	// A renewal seals the name anew too: only an unlocked page can tell whether
	// it is another one
	if (!mine) return take;
	return {
		record: mine,
		mark: { revision: mark.revision, base, theirs },
		revision,
	};
}

const epochOf = ({ now, kept }: Draft, id: string): string =>
	now.vaults.get(id)?.epoch ?? kept.get(id)?.epoch ?? '';

// Somebody has deleted the vault, but something in it was not sent. Nobody seals its
// key anew, so the grant stays with the keys it hangs on now.
export function keepGrant(draft: Draft, id: string): void {
	const vault = sharedVault(draft, id);
	if (!vault) return;
	const epoch = epochOf(draft, id);
	const grants = withGrant(draft, id, vault);
	draft.patch.kept.set(id, { epoch, grants });
}

// The access is gone: the vault goes with everything the server has, too. What
// was not sent stays, sealed as it is, with the old grants. An open question
// stays open.
export function loseVault(draft: Draft, id: string): void {
	const key = VAULT + id;
	const { record, mark } = draft.local(key);
	const vault = sharedVault(draft, id);
	if (!vault) {
		draft.patch.vaults.set(id, undefined);
		return;
	}
	// Then it is not deleted after all, nor what was in it
	const wasRemoved = record === null;
	let unsent = 0;
	for (const itemKey of itemKeys(draft)) {
		const local = draft.local(itemKey);
		if (placeOf(local) !== id) continue;
		const { record: now, mark: open } = local;
		// Without a mark, or changed and changed back
		const isKnown =
			!open ||
			(open.sent === undefined && !open.theirs && same(now, open.base));
		if (isKnown || (wasRemoved && now === null)) draft.set(itemKey, GONE);
		else unsent++;
	}
	const renamed = record && mark && { record, mark };
	draft.patch.kept.set(id, {
		epoch: epochOf(draft, id),
		grants: withGrant(draft, id, vault),
		...(renamed && { vault: renamed }),
		lost: unsent + (renamed ? 1 : 0),
	});
	draft.set(key, GONE);
	draft.patch.vaults.set(id, undefined);
}

// What the right does not allow is no change of this device. `isDenied`: a removal
// of the user was undone.
export function obey(
	vault: StoredRecord,
	before: Local,
	next: Local,
	server: Theirs | undefined
): { next: Local; isDenied: boolean } {
	if (!next.mark) return { next, isDenied: false };
	if (!before.mark && !allows(vault, 'write')) {
		const taken = server?.record ? { ...server } : GONE;
		return { next: taken, isDenied: false };
	}
	const { base, revision } = next.mark;
	const isDenied = next.record === null && !!base && !allows(vault, 'manage');
	return { next: isDenied ? { record: base, revision } : next, isDenied };
}

// Drops the grants which no waiting change was sealed with
export function dropGrants(draft: Draft): void {
	const { kept: all, vaults } = draft;
	if (all.size === 0) return;
	const used = new Map<string, Set<number>>();
	const use = (vault: string, kv: number) =>
		used.set(vault, (used.get(vault) ?? new Set()).add(kv));
	for (const [key, mark] of draft.marks) {
		const { record } = draft.local(key);
		if (key.startsWith(VAULT) && record?.org !== undefined)
			use(key.slice(VAULT.length), versionOfName(record));
		if (!key.startsWith(ITEM)) continue;
		// So that it can be told if the vault is out of reach then
		if (mark.moved?.record.kv !== undefined)
			use(mark.moved.record.v!, mark.moved.record.kv);
		for (const { v, kv } of versionsOf({ record, mark, revision: 0 }))
			if (kv !== undefined) use(v!, kv);
	}
	for (const [id, kept] of all) {
		const versions = used.get(id) ?? new Set();
		if (kept.vault) versions.add(versionOfName(kept.vault.record));
		const current = vaults.has(id)
			? sharedVault(draft, id)?.version
			: undefined;
		// They name the organisation until the loss is told
		const isUntold = kept.lost !== undefined;
		const grants = kept.grants.filter(
			({ kv }) => isUntold || (kv !== current && versions.has(kv))
		);
		const isOver =
			grants.length === 0 &&
			(current !== undefined || versions.size === 0);
		if (isOver) draft.patch.kept.set(id, undefined);
		else if (grants.length < kept.grants.length)
			draft.patch.kept.set(id, { ...kept, grants });
	}
}

// By `wl1:` key: what waits, sealed with another key than the vault has now. An
// unlocked page seals it anew, entries with `writeSealed`.
export function toSeal(now: Replica): string[] {
	const draft = new Draft(now);
	const { marks, vaults } = draft;
	return [...marks].flatMap(([key, { theirs }]) => {
		const { record } = draft.local(key);
		if (!record || theirs) return [];
		if (key.startsWith(VAULT))
			return record.nameVersion === undefined ? [] : [key];
		const vault = sharedVault(draft, record.v);
		// A deleted one opens with its old grants only
		return vault && record.kv !== vault.version && vaults.has(record.v!)
			? [key]
			: [];
	});
}

// A record as the server has it, whatever waits here. After a finished sync only.
export function onServer(
	{ records, marks }: Replica,
	key: string
): StoredRecord | null {
	const mark = marks.get(key);
	if (!mark) return records.get(key) ?? null;
	const { base, theirs } = mark;
	return theirs ? (theirs.server ?? theirs).record : base;
}

// By id, those which a renewal of the key of `vault` takes: all that are no tombstones
export function entriesOf(
	now: Replica,
	vault: string
): Map<string, StoredRecord> {
	const keys = new Set([...now.records.keys(), ...now.marks.keys()]);
	return new Map(
		[...keys].flatMap((key) => {
			if (!key.startsWith(ITEM)) return [];
			const record = onServer(now, key);
			return record?.v === vault && record.k
				? [[key.slice(ITEM.length), record] as const]
				: [];
		})
	);
}

// Whether an entry can be opened again later. A page may still have a key which
// was replaced, or the vault open though the access is gone: it must not store
// anything then. `opened`: the `key` of the vault record that the page has sealed
// with. The version is not enough: after a restored backup it can stand for another
// key. Call it under the lock of the write.
export function isStorable(
	now: Replica,
	record: StoredRecord,
	opened: string | undefined
): boolean {
	const draft = new Draft(now);
	const vault = sharedVault(draft, record.v);
	if (!vault) return record.kv === undefined;
	const { grants } = draft.kept.get(record.v!) ?? {
		grants: [] as OldGrant[],
	};
	// The wrap of a deleted vault may open no more: then only what was kept counts
	const isThere = draft.vaults.has(record.v!);
	return [
		...(isThere ? [{ kv: vault.version, key: vault.key }] : []),
		...grants,
	].some(({ kv, key }) => kv === record.kv && key === opened);
}

// The same for the name of a vault, whose record is stored under `key`
export function isSealedFor(
	now: Replica,
	key: string,
	record: StoredRecord,
	opened: string | undefined
): boolean {
	if (!key.startsWith(VAULT)) return isStorable(now, record, opened);
	const vault = sharedVault(new Draft(now), key.slice(VAULT.length));
	return !vault || vault.key === opened;
}

// Stores what a page made of a record in `toSeal`, if it is still the one it has
// read; the change goes on waiting, and the next sync sends it. `opened`: as in
// `isStorable`.
export async function writeSealed(
	store: ReplicaStore,
	key: string,
	seen: { record: StoredRecord; mark: Mark },
	record: StoredRecord,
	opened: string | undefined
): Promise<boolean> {
	let done = false;
	await store.apply((now) => {
		const draft = new Draft(now);
		const local = draft.local(key);
		done =
			same(local.record, seen.record) &&
			JSON.stringify(local.mark) === JSON.stringify(seen.mark) &&
			isSealedFor(now, key, record, opened);
		if (done) draft.set(key, { ...local, record });
		return done ? draft.patch : {};
	});
	return done;
}

// Pins and teams come only when they are others, and nothing of a resting
// membership
export function mergeOrgs(known: OrgDto[], orgs: OrgDto[]): OrgDto[] {
	return orgs.map((org) => {
		const old = known.find(
			({ id, memberId }) => id === org.id && memberId === org.memberId
		);
		if (org.resting) return { ...old, ...org };
		return {
			...org,
			...(org.pins === undefined &&
				old?.pins !== undefined &&
				old.pinsRevision === org.pinsRevision && { pins: old.pins }),
			...(org.teams === undefined &&
				old?.teams !== undefined &&
				old.teamsRevision === org.teamsRevision && {
					teams: old.teams,
				}),
		};
	});
}

// The losses nobody was told of yet
export const lostOf = (kept: Map<string, Kept>) =>
	[...kept].flatMap(([vault, { lost }]) =>
		lost === undefined ? [] : [{ vault, unsent: lost }]
	);
