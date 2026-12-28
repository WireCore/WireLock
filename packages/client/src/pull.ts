import type { AccountRecord } from '@wirelock/core';
import type { Api } from './api.ts';
import { isId } from './check.ts';
import { ACCOUNT, Draft, ITEM, VAULT } from './draft.ts';
import { ApiError, INVALID } from './http.ts';
import { isTrashed, same, settle, type Local } from './settle.ts';
import {
	allows,
	dropGrants,
	hasPrivate,
	isForeign,
	isOfOther,
	keepGrant,
	loseVault,
	mergeOrgs,
	obey,
	placeOf,
	pullVault,
	refresh,
	sharedVault,
} from './shared.ts';
import type {
	ItemDto,
	KeysDto,
	OrgDto,
	Replica,
	SealedKeys,
	StoredRecord,
	SyncAnswer,
	SyncRequest,
	VaultDto,
	VaultState,
} from './types.ts';

// An epoch no vault has: for those whose creation is not confirmed
const NO_EPOCH = 'A'.repeat(22);

// `missing`: the server has none. `older`: from a restored backup. `other`:
// this login belongs to another account; nothing is synced then. `recovered`: the
// account has a later user key, as after a recovery, which has to be opened first;
// nothing is synced either. `waiting`: the server has newer ones, but those of the device
// wait in the queue.
export type KeysProblem =
	'missing' | 'older' | 'other' | 'recovered' | 'waiting';

export const accountOf = ({ records }: Replica): string | undefined =>
	[...records]
		.find(([key, record]) => key.startsWith(ACCOUNT) && record)?.[0]
		.slice(ACCOUNT.length);

// Each has at least one entry, usually 1,000 or 4 MB: more than any account has
const MAX_PAGES = 1_000;

// Everything that is newer on the server
export interface Pass {
	reset: boolean;
	keys: KeysDto | null | undefined;
	vaults: Map<string, VaultDto>;
	items: Map<string, ItemDto>;
	deleted: Set<string>;
	unknown: Set<string>;
	// Of an organisation, without access
	lost: Set<string>;
	// Undefined: the server said nothing about them
	orgs: OrgDto[] | undefined;
	// Vaults which came in full, also if they are gone by now
	full: Set<string>;
	recovery?: SyncAnswer['recovery'];
}

// shortcut: a pass is in memory until it is complete and starts again if it is
// interrupted; store pages as they come once accounts are too large for that
export async function fetchPass(api: Api, now: Replica): Promise<Pass> {
	const accountId = accountOf(now);
	const names = [...now.records.keys()]
		.filter((key) => key.startsWith(VAULT))
		.map((key) => key.slice(VAULT.length));
	const named = [...new Set([...names, ...now.vaults.keys()])].filter(isId);
	const start = (): [Pass, Map<string, VaultState>] => [
		{
			reset: false,
			keys: undefined,
			vaults: new Map(),
			items: new Map(),
			deleted: new Set(),
			unknown: new Set(),
			lost: new Set(),
			orgs: undefined,
			full: new Set(),
		},
		new Map(
			named.map((id) => [
				id,
				now.vaults.get(id) ?? { seq: 0, epoch: NO_EPOCH },
			])
		),
	];
	let [pass, reached] = start();
	for (let page = 1; ; page++) {
		if (page > MAX_PAGES) throw new ApiError(INVALID, 200);
		const request: SyncRequest = {
			accountId,
			keys: now.revisions.get(ACCOUNT + accountId) ?? 0,
			vaults: Object.fromEntries(reached),
			...knownOf(pass.orgs ?? now.orgs),
		};
		const answer = await api.sync(request);
		pass.keys = answer.keys;
		pass.recovery = answer.recovery;
		if (answer.orgs)
			pass.orgs = mergeOrgs(pass.orgs ?? now.orgs, answer.orgs);
		if (answer.reset) return { ...pass, reset: true };
		if (answer.keys === null) return pass;
		// The history has changed since the first page
		if (answer.vaults.some(({ id, full }) => full && pass.vaults.has(id))) {
			[pass, reached] = start();
			continue;
		}
		for (const vault of answer.vaults) {
			const { id, seq, epoch, items, full } = vault;
			if (full) pass.full.add(id);
			pass.vaults.set(id, vault);
			reached.set(id, { seq, epoch });
			// A later page is newer
			for (const item of items) pass.items.set(item.id, item);
		}
		if (!answer.more) {
			pass.deleted = new Set(answer.deletedVaults);
			// Those of a deleted organisation come as unknown. They are never
			// sent as private ones.
			const draft = new Draft(now);
			const isShared = (id: string) => !!sharedVault(draft, id);
			const { unknownVaults, lostVaults = [] } = answer;
			pass.unknown = new Set(unknownVaults.filter((v) => !isShared(v)));
			pass.lost = new Set([
				...lostVaults,
				...unknownVaults.filter(isShared),
				// Another one under this id is not taken as long as something of
				// the old one is here: it must not get what waits
				...[...pass.vaults.values()]
					.filter((vault) => isOfOther(draft, vault))
					.map(({ id }) => id),
			]);
			// Deleted since an earlier page
			for (const id of [...pass.deleted, ...pass.unknown, ...pass.lost]) {
				pass.vaults.delete(id);
				for (const { v, id: item } of pass.items.values())
					if (v === id) pass.items.delete(item);
			}
			return pass;
		}
	}
}

// The revisions of the pins and teams on the device. An older server knows
// neither.
function knownOf(orgs: OrgDto[]): Pick<SyncRequest, 'pins' | 'teams'> {
	const pins = orgs.filter((org) => org.pins !== undefined);
	const teams = orgs.filter((org) => org.teams !== undefined);
	return {
		...(pins.length > 0 && {
			pins: Object.fromEntries(
				pins.map(({ id, pinsRevision }) => [id, pinsRevision!])
			),
		}),
		...(teams.length > 0 && {
			teams: Object.fromEntries(
				teams.map(({ id, teamsRevision }) => [id, teamsRevision!])
			),
		}),
	};
}

// Whether the keys of the server are for this device
export function checkKeys(
	now: Replica,
	keys: Pass['keys']
): KeysProblem | undefined {
	const id = accountOf(now);
	if (keys === null) return 'missing';
	if (!keys) {
		// Nobody can have the current ones without an account
		if (id === undefined) throw new ApiError(INVALID, 200);
		return undefined;
	}
	if (id === undefined) return undefined;
	const key = ACCOUNT + id;
	const mine = now.records.get(key) as unknown as AccountRecord;
	if (keys.accountId !== id) return 'other';
	if (keys.record.publicKey !== mine.publicKey)
		return keys.record.keyId > mine.keyId ? 'recovered' : 'other';
	// The number belongs to the key: with another one the server only makes older ones count
	if (keys.record.keyId !== mine.keyId) return 'other';
	const known = now.revisions.get(key) ?? 0;
	if (keys.revision < known) return 'older';
	return now.marks.has(key) && keys.revision > known ? 'waiting' : undefined;
}

export const itemRecord = (item: ItemDto): StoredRecord | null => {
	const { v, k, d, t, kv, editedAt } = item;
	if (k === null || d === null) return null;
	return {
		...{ v, k, d },
		...(t !== null && { t }),
		...(kv !== undefined && { kv, editedAt }),
	};
};

// Whether a user sees no difference: a renewal changes no more than keys
const looksLike = (a: StoredRecord | null, b: StoredRecord | null) =>
	a === null || b === null
		? a === b
		: same({ ...a, k: b.k, key: a.org ? b.key : a.key }, b) &&
			a.right === b.right;

// The vault in which the server has the entry, as far as the device knows
function homeOf({ record, mark }: Local): string | undefined {
	if (!mark) return record?.v;
	const { base, sent, theirs } = mark;
	if (theirs?.server) return theirs.server.record?.v;
	return (theirs?.record ?? base ?? sent)?.v;
}

// The record of a vault with its key, also if it was removed here
const keyOf = ({ record, mark }: Local): StoredRecord | null =>
	record ?? mark?.theirs?.record ?? mark?.base ?? null;

export interface Pulled {
	draft: Draft;
	// Records which look different now
	pulled: number;
	// Deleted here, but with something from another device in them: they are
	// back, and only the user can decide
	toConfirm: string[];
	// Deleted on another device, but with unsent entries here
	lostVaults: string[];
	// By `wl1:` key: removals of the user which were undone. `A-NATR`: their right
	// does not allow it. `S-CF`: the vault has an entry that the device cannot take
	// yet, see `isForeign`.
	denied: Map<string, 'A-NATR' | 'S-CF'>;
	// By `wl1:` key: new entries whose id somebody else has by now
	taken: string[];
}

// `missing`: entries the server said it does not have
export function applyPass(
	now: Replica,
	pass: Pass,
	missing: Set<string>
): Pulled {
	const back = new Set<string>();
	const deniedVaults = new Map<string, 'A-NATR' | 'S-CF'>();
	for (;;) {
		const draft = new Draft(now);
		for (const id of back) bringBack(draft, id);
		const { inUse, behind, ...result } = applyTo(draft, pass, missing);
		const contested = [...now.records].filter(([key, before]) => {
			if (!key.startsWith(VAULT) || before !== null) return false;
			const id = key.slice(VAULT.length);
			if (back.has(id) || pass.deleted.has(id)) return false;
			const { record, mark } = draft.local(key);
			const vault = sharedVault(draft, id);
			if (vault && !record && !allows(vault, 'manage'))
				deniedVaults.set(id, 'A-NATR');
			else if (behind.has(id)) deniedVaults.set(id, 'S-CF');
			return (
				record !== null ||
				deniedVaults.has(id) ||
				(!!mark?.base && inUse.has(id))
			);
		});
		if (contested.length === 0)
			return {
				...{ draft, ...result },
				toConfirm: [...back].filter((id) => !deniedVaults.has(id)),
				denied: new Map([
					...[...deniedVaults].map(
						([id, code]) => [VAULT + id, code] as const
					),
					...result.denied.map((key) => [key, 'A-NATR'] as const),
				]),
			};
		// As if the vault had not been deleted: what is in it is merged then
		for (const [key] of contested) back.add(key.slice(VAULT.length));
	}
}

// With its entries, as they were known to the server or sent last
function bringBack(draft: Draft, vault: string): void {
	// That of an organisation with its current grant
	const shared = sharedVault(draft, vault);
	if (shared) {
		const { theirs, revision } = draft.now.marks.get(VAULT + vault)!;
		draft.set(VAULT + vault, {
			record: shared,
			revision: theirs?.revision ?? revision,
		});
	}
	for (const [key, mark] of draft.now.marks) {
		const { base, sent, theirs, revision } = mark;
		const last = sent ?? base;
		const isInside = key === VAULT + vault || last?.v === vault;
		if (!isInside || !last || draft.local(key).record !== null) continue;
		// A single one which was removed for good stays that
		if (key.startsWith(ITEM) && sent === null) continue;
		const isOpen = !!sent || !!theirs;
		draft.set(key, { record: last, ...(isOpen && { mark }), revision });
	}
}

function applyTo(draft: Draft, pass: Pass, missing: Set<string>) {
	const { now } = draft;
	let pulled = 0;
	const put = (key: string, before: Local, next: Local) => {
		if (!looksLike(next.record, before.record)) pulled++;
		draft.set(key, next);
	};
	const { keys, vaults, items, deleted, unknown, lost, full, orgs } = pass;
	const account = accountOf(now) ?? keys!.accountId;

	const problem = checkKeys(now, keys);
	const known = now.revisions.get(ACCOUNT + account) ?? 0;
	if (keys && !problem && keys.revision > known) {
		const { record, revision } = keys;
		const stored = { record: record as StoredRecord, revision };
		draft.set(ACCOUNT + account, stored);
		draft.patch.sealed = keys.sealed ?? [];
		pulled++;
	}
	// The same wrap is sealed to the same key, whatever the server says now
	const named = orgs?.map((org) => {
		const before = now.orgs.find(({ id }) => id === org.id)?.key;
		const { key } = org;
		if (!key || !before?.userKeyId || before.wrap !== key.wrap) return org;
		return { ...org, key: { ...key, userKeyId: before.userKeyId } };
	});
	if (named && JSON.stringify(named) !== JSON.stringify(now.orgs))
		draft.patch.orgs = named;

	for (const id of lost) {
		if (now.records.get(VAULT + id)) pulled++;
		loseVault(draft, id);
	}
	// It has come back without a new epoch, so what the device knew still counts
	const isBack = new Set(
		[...vaults.values()]
			.filter(({ id, epoch }) => now.kept.get(id)?.epoch === epoch)
			.map(({ id }) => id)
			.filter((id) => !now.vaults.has(id))
	);
	for (const vault of vaults.values()) {
		const { id, key, name, revision, seq, epoch } = vault;
		const local = draft.local(VAULT + id);
		// As above
		const sealed =
			versionsOf(local).find((one) => one?.key === key && one.sealed)
				?.sealed ?? vault.sealed;
		// What waits in a private one must not go to an organisation, nor the other
		// way round
		const isKnown = sharedVault(draft, id) || draft.kept.has(id);
		if (vault.shared ? hasPrivate(draft, id) : isKnown)
			throw new ApiError(INVALID, 200);
		if (vault.shared) {
			put(
				VAULT + id,
				local,
				pullVault(draft, account, vault, full.has(id))
			);
			draft.patch.vaults.set(id, { seq, epoch });
			continue;
		}
		const theirs = {
			record: { account, key, name, ...(sealed && { sealed }) },
			revision,
		};
		put(VAULT + id, local, settle(local, theirs, !full.has(id)));
		draft.patch.vaults.set(id, { seq, epoch });
	}
	for (const id of unknown) {
		put(
			VAULT + id,
			draft.local(VAULT + id),
			settle(draft.local(VAULT + id), null, true)
		);
		draft.patch.vaults.set(id, undefined);
	}

	for (const [key, { theirs }] of now.marks) {
		const id = key.slice(VAULT.length);
		if (!key.startsWith(VAULT) || !theirs || lost.has(id)) continue;
		if (vaults.has(id) || unknown.has(id) || deleted.has(id)) continue;
		// The device may have changed it since
		const local = draft.local(key);
		put(key, local, settle(local, theirs, true));
	}
	for (const id of deleted) draft.patch.vaults.set(id, undefined);

	const isStale = (id: string) =>
		unknown.has(id) || (full.has(id) && !isBack.has(id) && !lost.has(id));
	const isPrivate = (id: string) => !sharedVault(draft, id);
	const stale = [...now.vaults.keys()].filter(isStale);
	const past: Past = {
		deleted,
		unknown,
		isStale,
		isRenewed: (id) => now.vaults.has(id) && isStale(id),
		// Others can bring that about in a vault of an organisation
		wasRestored: (id) =>
			stale.some((other) => !isPrivate(id) || isPrivate(other)),
		canOpen: (id) =>
			!deleted.has(id) || keyOf(draft.local(VAULT + id)) !== null,
	};
	const alive = draft.vaults;
	const denied: string[] = [];
	const taken: string[] = [];
	const behind = new Set<string>();
	const isRemovedHere = (id: string) =>
		draft.local(VAULT + id).record === null;
	const itemKeys = new Set(
		[
			...now.records.keys(),
			...now.marks.keys(),
			...[...items.keys()].map((id) => ITEM + id),
		].filter((key) => key.startsWith(ITEM))
	);
	// Copies last: once one has arrived, its source must be there to be deleted
	const isCopy = (key: string) => Number(!!now.marks.get(key)?.moved);
	for (const key of [...itemKeys].sort((a, b) => isCopy(a) - isCopy(b))) {
		const before = draft.local(key);
		const id = key.slice(ITEM.length);
		let item = items.get(id);
		const other = item && isForeign(draft, before, item) ? item.v : null;
		if (other !== null) {
			// As if the server had not named it. It comes again with its vault.
			item = undefined;
			const { epoch } = draft.vaults.get(other)!;
			const was = now.vaults.get(other);
			// One that came in full may have gone back below the known `seq`
			const isSame = was?.epoch === epoch && !full.has(other);
			const state = isSame ? was : { seq: 0, epoch };
			draft.patch.vaults.set(other, state);
			behind.add(other);
		}
		const place = placeOf(before) ?? item?.v;
		if (place === undefined || draft.isHidden(place)) continue;
		const vault = sharedVault(draft, place);
		const theirs = item && {
			record: itemRecord(item),
			revision: item.revision,
		};
		const local =
			vault && theirs?.record ? refresh(before, theirs.record) : before;
		let next = settleEntry(local, item, missing.has(key), past);
		const { sent } = next.mark ?? {};
		// It cannot arrive in a vault which is gone or has another key by now, nor
		// be sent again
		if (
			sent &&
			!next.mark!.theirs &&
			(!alive.has(sent.v!) || (vault && sent.kv !== vault.version))
		) {
			const { revision, base } = next.mark!;
			next = { ...next, mark: { revision, base } };
		}
		if (vault && !isRemovedHere(place)) {
			const allowed = obey(vault, before, next, theirs);
			next = allowed.next;
			if (allowed.isDenied) denied.push(key);
		}
		if (next !== before) put(key, before, next);
		// The server cannot take a new one with this id, nor can it have arrived
		if (other !== null && next.mark?.base === null && !next.mark.theirs) {
			if (next.record) taken.push(key);
			else draft.set(key, { record: null, revision: 0 });
		}
	}
	// Vaults with something in them, or which a merge may choose
	const inUse = new Set<string | undefined>();
	const { marks } = draft;
	for (const [key, record] of draft.records) {
		if (!key.startsWith(ITEM) || !record) continue;
		inUse.add(record.v);
		const { theirs } = marks.get(key) ?? {};
		inUse.add(theirs?.record?.v);
		inUse.add(theirs?.server?.record?.v);
	}
	const lostVaults: string[] = [];
	for (const id of deleted) {
		const local = draft.local(VAULT + id);
		const { record, mark } = local;
		const isNew = mark?.base === null && mark.sent === undefined;
		if (inUse.has(id) || (isNew && record !== null)) {
			lostVaults.push(id);
			// Its key is still needed
			if (record === null && keyOf(local))
				draft.set(VAULT + id, { record: keyOf(local), revision: 0 });
			// Only now: later its wrap can hang on a key which was renewed
			if (now.vaults.has(id)) keepGrant(draft, id);
			continue;
		}
		put(VAULT + id, local, { record: null, revision: 0 });
	}

	dropGrants(draft);
	dropRecords(draft);

	return { pulled, lostVaults, inUse, denied, taken, behind };
}

const versionsOf = ({ record, mark }: Partial<Local>) => [
	...[record, mark?.base],
	...[mark?.theirs?.record, mark?.theirs?.server?.record],
];

// Which old account records something hangs on: vaults, also those removed here
// until the server knows, and as the server has them, the current membership keys, and
// old grants
export function oldKeysIn({
	records,
	marks,
	orgs,
	kept,
}: Pick<Replica, 'records' | 'marks' | 'orgs' | 'kept'>) {
	const keyIds = [
		...[...records].flatMap(([key, record]) =>
			versionsOf({ record, mark: marks.get(key) }).map(
				(one) => one?.sealed
			)
		),
		...orgs.map(({ key }) => key?.userKeyId),
		...[...kept.values()].flatMap(({ grants }) =>
			grants.map(({ member }) => member?.userKeyId)
		),
	];
	return new Set(keyIds.filter((keyId) => keyId !== undefined));
}

const isSameRecord = (a: SealedKeys, b: SealedKeys) =>
	a.keyId === b.keyId &&
	a.record.publicKey === b.record.publicKey &&
	a.record.password.data === b.record.password.data &&
	a.record.recovery.data === b.record.recovery.data;

// The old account records on a device, with those the server names. One of those stands
// beside the known one with its `keyId` and never takes its place: it may open nothing.
export function besideKnown(
	here: SealedKeys[],
	named: SealedKeys[]
): SealedKeys[] {
	const known = here.filter(
		({ keyId, own }, i) =>
			own || here.findIndex((one) => one.keyId === keyId) === i
	);
	return [
		...known,
		...named.filter((one) => !known.some((old) => isSameRecord(old, one))),
	];
}

function dropRecords(draft: Draft): void {
	const { now, patch, records, marks, kept } = draft;
	const orgs = patch.orgs ?? now.orgs;
	const before = oldKeysIn(now);
	const after = oldKeysIn({ records, marks, kept, orgs });
	const active = (
		[...records].find(([key]) => key.startsWith(ACCOUNT))?.[1] as
			AccountRecord | undefined
	)?.keyId;
	// The server does not always tell that nothing is sealed to one any more, nor does it
	// name one that only an old grant here still needs. The own ones do not go on its word:
	// the host drops them once the key in use has opened everything.
	const isNeeded = ({ keyId, own }: SealedKeys) =>
		own || after.has(keyId) || (!patch.sealed && !before.has(keyId));
	const here = now.sealed.filter(
		(one) => one.keyId !== active && isNeeded(one)
	);
	const next = besideKnown(
		here,
		patch.sealed?.map(({ keyId, record }) => ({ keyId, record })) ?? here
	);
	if (patch.sealed || JSON.stringify(next) !== JSON.stringify(now.sealed))
		patch.sealed = next;
}

// What a pass says about the vaults the device knew
interface Past {
	deleted: Set<string>;
	unknown: Set<string>;
	// What the device knew of it means nothing any more
	isStale: (vault: string) => boolean;
	// Stale, and not only new to the device
	isRenewed: (vault: string) => boolean;
	// Then who deleted a vault may never have seen what is in it here
	wasRestored: (vault: string) => boolean;
	// Its key is here, or comes back below
	canOpen: (vault: string) => boolean;
}

// `item`: as the server has it, if the pass names it. `isMissing`: the server
// said that it does not have it
function settleEntry(
	local: Local,
	item: ItemDto | undefined,
	isMissing: boolean,
	{ deleted, unknown, isStale, isRenewed, wasRestored, canOpen }: Past
): Local {
	const { record, mark } = local;
	const { theirs } = mark ?? {};
	if (theirs?.server && !canOpen(theirs.record!.v!)) {
		const { revision, base } = mark!;
		const without = { ...local, mark: { revision, base } };
		const server = item && {
			record: itemRecord(item),
			revision: item.revision,
		};
		return settle(without, server ?? theirs.server, false);
	}
	const home = homeOf(local);
	const isDeleted = home !== undefined && deleted.has(home);
	const isLost = home !== undefined && isStale(home);
	if (item) {
		const { revision } = item;
		const isFromBefore = isLost || (isDeleted && wasRestored(home));
		const continuous = !isRenewed(item.v) && !isFromBefore;
		return settle(
			local,
			{ record: itemRecord(item), revision },
			continuous
		);
	}
	if (isDeleted) {
		const isOld = wasRestored(home);
		if (isOld && !mark && record && !isTrashed(record))
			return settle(local, null, false);
		if (theirs?.server || (theirs && isOld && canOpen(home)))
			return settle(local, null, false);
		// Gone with its vault. What was under way cannot arrive any more.
		const open =
			mark?.base === null
				? { revision: mark.revision, base: null }
				: mark;
		const gone = { record: null, revision: 0 };
		return settle({ ...local, mark: open }, gone, true);
	}
	if (isLost) return settle(local, null, false);
	const vault = (mark?.sent ?? record)?.v;
	const isGone =
		vault !== undefined && (deleted.has(vault) || unknown.has(vault));
	if (isMissing && !isGone) return settle(local, null, false);
	// The device may have changed it since
	if (mark?.theirs) return settle(local, mark.theirs, true);
	if (!mark && record === null) return { record, revision: 0 };
	return local;
}
