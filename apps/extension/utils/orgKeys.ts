// What an unlocked page does for the organisations of the person after a sync: it
// makes the keys which are missing, checks those of others against the pins, and
// passes on what others wait for. The rules are in docs/protocol.md and
// docs/format.md. What is stale is renewed in `renew.ts`; no key of an organisation or
// a team is ever replaced.
import {
	ApiError,
	INVALID,
	Unreachable,
	isKeyRequests,
	isKnownRequest,
	isMembers,
	isVouches,
	onServer,
	ORG,
	canVouch,
	checkPin,
	isConfirmed,
	isSettled,
	type KeyRequest,
	type MemberDto,
	type OrgDto,
	type ProvisionerDto,
	type Replica,
	type VouchDto,
} from '@wirelock/client';
import {
	createMembershipKey,
	createOrgKey,
	openVouch,
	proveGrant,
	wrapMembershipKey,
	wrapOrgKey,
	wrapRecovery,
	wrapTeamKey,
	wrapVaultKey,
	type Grantee,
} from '@wirelock/core';
import { storage } from 'wxt/utils/storage';
import type { Opened } from '../composables/useAuth';
import { moveAnchor, nameAnchor, type ShownKey } from './anchors';
import { sealNew } from './orgSettings';
import { orgToSeal } from './orgVaults';
import {
	checkProvisioner,
	isForged,
	isOnlyService,
	noteProven,
	readNote,
	readProvisioner,
} from './provisioner';
import {
	askForKey,
	askForTeam,
	lacksOrgKey,
	renewStale,
	sealWaiting,
	staleIn,
	type OnProgress,
	type RenewalPass,
	type StaleKey,
} from './renew';
import { VAULT, StorageError, type AnyVault } from './records';
import { report } from './report';
import { currentLogin, ownerOf, prove, request } from './server';
import {
	createReplicaStore,
	keyedIn,
	noteKeyed,
	readKeyed,
} from './serverArea';
import {
	isLost,
	isRefusal,
	look,
	movePin,
	openAll,
	openKeys,
	newState,
	openKnown,
	openShared,
	readOrgs,
	saveAnchors,
	saveKnown,
	saveState,
	trusts,
	wrapsOf,
	writeBeside,
	type Keys,
	type Ask,
	type Known,
	type NotKnown,
	type OrgState,
	type PublicKey,
	type Sent,
} from './sharedKeys';
import { statusItem, syncInUse } from './syncRunner';

export interface OrgWarning {
	org: string;
	// Whose key it is about; missing: that of the organisation, or nobody knows
	member?: string;
	// `changed`: another key than the pinned one. `sender`: something is there from
	// somebody whose key is not pinned. `confirm`: something waits until the user has
	// compared this key: a key for this member, or without `member` what gets
	// sealed to the organisation. `unusable`: nothing can be sealed to this key, and nobody
	// can accept it. `failed`: the pass has ended with an error nobody has thought of, and
	// begins again with the next sync. `vaultKey`: this vault has another key than the one
	// this device has accepted, and it is closed until then; `vaultOlder`: one from
	// before, as after a restored backup. `stranger`: the key of this vault or team is from
	// somebody whom this device does not know, and is not used until then. `closedVault`: nobody can open it any more, but
	// this person can delete it. `forged`: the provisioner has not got its
	// access from this device, though the server says so. The others are about the own membership key, and
	// nothing goes on until they are solved: see `NotKnown`.
	reason:
		| ('changed' | 'confirm' | 'sender' | 'unusable' | 'failed')
		| 'stranger'
		| ('vaultKey' | 'vaultOlder' | 'closedVault' | 'forged')
		| NotKnown;
	// What the server names now. With `changed` and `confirm` for `acceptPin`, with
	// `own` and `pins` for `acceptOwn`; missing: it has none. With `released` that of the
	// organisation from which the own one comes, for `acceptReleased`.
	key?: PublicKey;
	// With `vaultKey` and `vaultOlder`, for `acceptVaultKey`
	vault?: ShownKey & { id: string };
	// With `stranger`, which has this or `vault`, and the wrap for `acceptStranger`
	team?: PublicKey & { id: string };
	sent?: Sent;
}

export interface OrgKeyReport {
	// What is not renewed yet
	stale: StaleKey[];
	// Organisations in which somebody else still has to pass on a key
	waiting: string[];
	warnings: OrgWarning[];
	// Those whose server does not say yet whether the provisioner is that of this device
	unproven?: string[];
}

// `at`: the sync it belongs to, as `syncedAt`
export const orgReportItem = storage.defineItem<OrgKeyReport & { at?: number }>(
	'local:srv:orgReport'
);

// In one pass, for all organisations together
const MAX_SENT = 50;
const MAX_TEAMS = 10;
const PAGE = 50;
// Passes in a row which each ask for a sync, before the next one has to come by
// itself
const MAX_ROUNDS = 10;

// Only one page at a time. Taken before the vault lock and the items lock (see
// `vault.ts`), and never while holding the sync lock or waiting for it.
const withOrgsLock = <T>(task: () => Promise<T>): Promise<T> =>
	navigator.locks.request('wirelock-orgs', task);

// Requests with the login whose copy is here, and only while the page is open
export function asking(
	{ userKey }: Opened,
	owner: string,
	isOpen: () => boolean
) {
	async function login() {
		const now = await currentLogin();
		if (!isOpen()) throw new StorageError('locked');
		if (ownerOf(now) !== owner) throw new StorageError('otherAccount');
		return now;
	}
	const ask: Ask = async (method, path, body, check, timeout) => {
		const url = `/api/v1/${path}`;
		const send = async () =>
			request(method, url, body, check, await login(), timeout);
		return send().catch(async (error: unknown) => {
			if (!(error instanceof ApiError && error.code === 'K-PR'))
				throw error;
			await prove(userKey, await login());
			return send();
		});
	};
	return ask;
}

// The code with which the server refuses, `undefined` if it does not
const refusalOf = (task: Promise<unknown>): Promise<string | undefined> =>
	task.then(
		() => undefined,
		(error: unknown) => {
			if (isRefusal(error)) return error.code;
			throw error;
		}
	);

interface Pass extends RenewalPass {
	report: Omit<OrgKeyReport, 'stale'>;
	// By organisation
	stale: Map<string, StaleKey[]>;
	last: OrgKeyReport | null;
	// Teams which had a key: see `readKeyed`
	keyed: Set<string>;
	// Requests in a row without any answer
	silent: number;
}

// As `refusalOf`, also `FAILED`: the server did not do it, or did not say so. That is for
// another pass, and holds up nothing else. Without any answer several times in a row
// this one ends.
const FAILED = 'failed';
const MAX_SILENT = 3;
async function tryOnce(
	pass: Pass,
	task: Promise<unknown>
): Promise<string | undefined> {
	try {
		const code = await refusalOf(task);
		pass.silent = 0;
		return code;
	} catch (error) {
		if (!isLost(error)) throw error;
		pass.silent = error instanceof Unreachable ? pass.silent + 1 : 0;
		if (pass.silent >= MAX_SILENT) throw error;
		return FAILED;
	}
}

// An envelope or a public key for the server. False: refused, or not for now.
async function give(pass: Pass, path: string, body: object): Promise<boolean> {
	if (pass.left === 0) return false;
	pass.left--;
	const method = path.endsWith('/fulfill') ? 'POST' : 'PUT';
	const isTaken = !(await tryOnce(pass, pass.ask(method, path, body)));
	pass.hasChanged ||= isTaken;
	return isTaken;
}

const inUrl = encodeURIComponent;

// Moves the pins for which somebody may speak, in the order of the server. Returns
// the ids of the vouches which are done, and those which do not count.
async function takeVouches(
	{ ask, vaults }: Pass,
	org: OrgDto,
	known: Known,
	members: MemberDto[]
): Promise<{ done: string[]; refused: VouchDto[] }> {
	const done: string[] = [];
	const refused: VouchDto[] = [];
	if (!org.vouches) return { done, refused };
	const path = `orgs/${inUrl(org.id)}/vouches`;
	const vouches = await ask('GET', path, undefined, isVouches);
	const { pins, key } = known;
	for (const vouch of vouches) {
		const { id, subject, keyId, from, wrap } = vouch;
		const isKnown =
			subject === ORG ||
			(subject !== org.memberId && members.some((m) => m.id === subject));
		if (!isKnown || isSettled(pins, vouch)) {
			done.push(id);
			continue;
		}
		const to = { memberId: org.memberId, key };
		const publicKey = canVouch(pins, vouch)
			? await openVouch(org.id, subject, keyId, wrap, from, to).catch(
					() => null
				)
			: null;
		if (publicKey) {
			const next = { keyId, publicKey };
			movePin(known, subject, next, 'moved', org, vaults);
			done.push(id);
		} else refused.push(vouch);
	}
	return { done, refused };
}

// Sealed again to oneself: a new device then needs no trust in a sender who has
// left
async function adopt(pass: Pass, org: OrgDto, known: Known, keys: Keys) {
	const { key: me } = known;
	const isForeign = (from?: string) => from !== me.publicKey;
	const from = me.publicKey;
	if (org.orgKey?.own && keys.org && isForeign(org.orgKey.own.from)) {
		const { keyId } = org.orgKey;
		const wrap = await wrapOrgKey(
			...([org.id, keyId, org.memberId, keys.org] as const),
			...([me, me.publicKey] as const)
		);
		const path = `orgs/${inUrl(org.id)}/keys/mine`;
		await give(pass, path, { keyId, from, wrap });
	}
	for (const { id, key, own } of org.teams ?? []) {
		const team = keys.teams.get(id);
		if (!key || !team || !isForeign(own?.from)) continue;
		const { keyId } = key;
		const to: Grantee = { type: 'member', id: org.memberId };
		const wrap = await wrapTeamKey(
			...([id, keyId, to, team, me, me.publicKey] as const)
		);
		await give(pass, `teams/${inUrl(id)}/keys/mine`, { keyId, from, wrap });
	}
	for (const [id, vault] of pass.vaults) {
		if (vault.org !== org.id || vault.via !== 'member') continue;
		if (!isForeign(vault.from)) continue;
		const open = await openShared(id, vault, known, keys);
		if (!open) continue;
		const { raw, version: keyVersion } = open;
		const wrap = await wrapVaultKey(
			...([id, keyVersion, raw, me, me.publicKey] as const)
		);
		const own = { type: 'member', id: org.memberId } as const;
		const proof = await proveGrant(id, keyVersion, open.key, {
			...{ ...own, publicKey: me.publicKey },
		});
		const path = `vaults/${inUrl(id)}/grants/mine`;
		await give(pass, path, { keyVersion, from, wrap, proof });
	}
}

// What the request asks for, sealed to `to`; `null`: this device cannot, or the
// request is not about what is current. A key of a team has no pin: it counts only
// if this device can open it, and as the server names it.
async function sealFor(
	request: KeyRequest,
	{ vaults }: Pass,
	org: OrgDto,
	known: Known,
	keys: Keys,
	member: MemberDto | undefined
): Promise<object | null> {
	const { key: me } = known;
	const { keyId, publicKey: to } = request;
	const from = me.publicKey;
	if (request.kind === 'org_key') {
		const { memberId, orgKeyId } = request;
		if (
			!keys.org ||
			orgKeyId !== org.orgKey?.keyId ||
			(member?.role === 'member' && !isOnlyService(org, member))
		)
			return null;
		const wrap = await wrapOrgKey(
			...([org.id, orgKeyId, memberId, keys.org, me, to] as const)
		);
		return { keyId, from, wrap };
	}
	if (request.kind === 'vault_org') {
		const { vaultId, keyVersion } = request;
		const vault = vaults.get(vaultId);
		if (
			vault?.org !== org.id ||
			vault.right !== 'manage' ||
			vault.version !== keyVersion
		)
			return null;
		const open = await openShared(vaultId, vault, known, keys);
		if (!open) return null;
		const wrap = await wrapVaultKey(vaultId, keyVersion, open.raw, me, to);
		return { keyId, keyVersion, from, wrap };
	}
	// The provisioner has the key of the organisation, and needs no other
	if (member?.service) return null;
	const { teamId, teamKeyId } = request;
	const team = org.teams?.find(({ id }) => id === teamId);
	const pair = keys.teams.get(teamId) ?? keys.forOrg.get(teamId);
	const isMember =
		request.kind === 'team_org' || team?.members.includes(request.memberId);
	if (!pair || !isMember || teamKeyId !== team?.key?.keyId) return null;
	const grantee: Grantee =
		request.kind === 'team_org'
			? { type: 'org', id: org.id }
			: { type: 'member', id: request.memberId };
	const wrap = await wrapTeamKey(teamId, teamKeyId, grantee, pair, me, to);
	return { keyId, teamKeyId, from, wrap };
}

async function fulfil(
	pass: Pass,
	org: OrgDto,
	known: Known,
	keys: Keys,
	members: MemberDto[],
	held: string | undefined,
	warn: (warning: Omit<OrgWarning, 'org'>) => void,
	keepAsked: () => void
): Promise<void> {
	const path = `orgs/${inUrl(org.id)}/key-requests`;
	let after = '';
	// The list cannot be longer, whatever the server says
	for (let seen = 0; seen < (org.requests ?? 0); seen += PAGE) {
		let page: { id: string; kind: string }[] = [];
		const url = path + (after && `?after=${inUrl(after)}`);
		const list = pass.ask('GET', url, undefined, isKeyRequests);
		const task = list.then((found) => (page = found));
		if (await tryOnce(pass, task)) return keepAsked();
		for (const request of page) {
			if (!isKnownRequest(request)) continue;
			const id = 'memberId' in request ? request.memberId : undefined;
			const member = members.find((m) => m.id === id);
			const target = id === undefined ? org.orgKey : member?.key;
			if (!target || (id !== undefined && id === held)) continue;
			// The list of members, the pin and the request have to agree
			if (checkPin(known.pins, id ?? ORG, target) !== 'same') continue;
			if (checkPin(known.pins, id ?? ORG, request) !== 'same') {
				warn({ ...(id && { member: id }), reason: 'changed' });
				continue;
			}
			if (id === undefined && org.orgKey?.stale) continue;
			// Asked already: one answer is for all of them
			if (
				id === undefined &&
				pass.report.warnings.some(
					(w) =>
						w.org === org.id && !w.member && w.reason === 'confirm'
				)
			)
				continue;
			// Anybody can have a public key which takes nothing
			const body = await sealFor(
				...([request, pass, org, known, keys, member] as const)
			).catch(() => null);
			if (!body) continue;
			// Only now, so that nobody is asked about what this device cannot give.
			// Teams pass on their keys without a click.
			if (
				(id === undefined || request.kind === 'org_key') &&
				!isConfirmed(known.pins, id ?? ORG)
			) {
				const { keyId, publicKey } = target;
				warn({
					...{ ...(id && { member: id }), reason: 'confirm' },
					key: { keyId, publicKey },
				});
				continue;
			}
			if (pass.left === 0) return;
			await give(pass, `key-requests/${inUrl(request.id)}/fulfill`, body);
		}
		if (page.length < PAGE) return;
		after = page.at(-1)!.id;
	}
}

// By id of a team: how often it got no first key since this page has opened
const misses = new Map<string, number>();

// The first key for each team which comes from WireCloud. That shares no vault with it. But
// one which is shared with it already, as a device without `readKeyed` can find it, is
// sealed to this key when it is renewed.
async function startTeams(
	pass: Pass,
	org: OrgDto,
	known: Known,
	warn: (warning: Omit<OrgWarning, 'org'>) => void
): Promise<void> {
	const { orgKey, adminsSeeAll } = org;
	const forOrg = orgToSeal(org, known.pins);
	let left = MAX_TEAMS;
	const missed = ({ id }: { id: string }) => misses.get(id) ?? 0;
	const waiting = (org.teams ?? [])
		.filter(({ id, key }) => !key && !pass.keyed.has(id))
		.sort((a, b) => missed(a) - missed(b));
	for (const team of waiting) {
		const { id, members } = team;
		const isIn = members.includes(org.memberId);
		if (!isIn && !forOrg) {
			// Nobody would have it. With this click the organisation can.
			if (
				adminsSeeAll &&
				orgKey &&
				!orgKey.stale &&
				checkPin(known.pins, ORG, orgKey) === 'same'
			) {
				const { keyId, publicKey } = orgKey;
				warn({ reason: 'confirm', key: { keyId, publicKey } });
			}
			continue;
		}
		if (left === 0 || pass.left === 0) return;
		left--;
		pass.left--;
		const sealed = await sealNew({ org, known }, id, 1, isIn);
		const path = `teams/${inUrl(id)}/keys`;
		const code = await tryOnce(
			pass,
			pass.ask('PUT', path, { keyId: 1, ...sealed })
		);
		// Somebody was faster: their key comes with the sync
		if (code && !['T-KE', 'T-VER'].includes(code)) {
			misses.set(id, missed(team) + 1);
			continue;
		}
		pass.keyed.add(id);
		await writeBeside(pass.opened, () => noteKeyed(id));
		pass.hasChanged = true;
	}
}

// One organisation. Whatever it changes on the server comes back with the next
// sync, and the pass after that goes on from there.
async function runOrg(
	pass: Pass,
	org: OrgDto,
	before: OrgState | undefined
): Promise<void> {
	const { opened, ask, report, last } = pass;
	const wasWarned = !!last?.warnings.some(
		(w) => w.org === org.id && w.reason !== 'closedVault'
	);
	const stale = staleIn(org, pass.vaults, pass.keyed, last?.stale);
	pass.stale.set(org.id, stale);
	const path = `orgs/${inUrl(org.id)}`;
	let note = await readNote(org.id);
	const warn = (found: Omit<OrgWarning, 'org'>) => {
		const { member, key, reason } = found;
		const isOwn = !!member && member === note?.memberId;
		// As long as this device can still recognise it, there is nothing to ask
		if (isOwn && reason === 'confirm' && note?.sealed) return;
		const warning: typeof found =
			reason === 'changed' && isOwn && key && isForged(note, member, key)
				? { ...found, reason: 'forged' }
				: found;
		const text = JSON.stringify({ org: org.id, ...warning });
		if (!report.warnings.some((other) => JSON.stringify(other) === text))
			report.warnings.push({ org: org.id, ...warning });
	};
	let list: Promise<MemberDto[]> | undefined;
	const readMembers = () =>
		(list ??= ask('GET', `${path}/members`, undefined, isMembers));
	async function readUserId() {
		const own = (await readMembers()).find((m) => m.id === org.memberId);
		if (!own) throw new ApiError('NF', 404);
		return own.userId;
	}

	if (org.key === undefined) return;
	const state = before ?? newState(await readUserId());
	if (org.key === null) {
		if (state.own && !state.isGone) return warn({ reason: 'own' });
		const { record } = await createMembershipKey(
			...([state.userId, org.id, opened.userKey, org.nextKeyId] as const)
		);
		// Before it is sent: the answer may never come
		const made = record.publicKey;
		await saveState(opened, org.id, { ...state, made });
		const code = await refusalOf(
			ask('PUT', `${path}/membership-key`, record)
		);
		// Another device was faster: its key comes with the sync
		if (!code || ['M-KE', 'M-VER'].includes(code)) pass.hasChanged = true;
		return;
	}
	const known = await openKnown(org, state, opened, pass.vaults);
	if (typeof known === 'string') {
		const { keyId, publicKey, from } = org.key;
		// For the click, and for `dropFalseMarks`
		if (['pins', 'released', 'sealed'].includes(known))
			await saveState(opened, org.id, state);
		if (known === 'released')
			return warn({ reason: known, key: { keyId, publicKey: from! } });
		return warn({
			reason: known,
			...(['own', 'pins'].includes(known) && {
				key: { keyId, publicKey },
			}),
		});
	}
	const { key: me, pins } = known;
	if (org.key.from !== undefined) {
		// If another device renews it first, the pins here have to open: those from before
		// the recovery do not
		await saveKnown(opened, org, known);
		// Before all else: until then the server takes nothing which is sealed with it
		const { keyId } = org.key;
		const body = await wrapMembershipKey(
			...([state.userId, org.id, keyId, me, opened.userKey] as const)
		);
		const code = await refusalOf(
			ask('PUT', `${path}/membership-key/mine`, body)
		);
		if (!code || code === 'M-VER') pass.hasChanged = true;
		return;
	}

	const { orgKey } = org;
	const isManager = org.role !== 'member';
	if (
		(isManager && orgKey && !orgKey.own) ||
		org.teams?.some(
			({ key, own, members }) =>
				key && !own && members.includes(org.memberId)
		)
	)
		report.waiting.push(org.id);

	const wraps = wrapsOf(org, pass.vaults);
	const isStale = org.key.stale;
	const members =
		known.managers.length === 0 ||
		wasWarned ||
		org.vouches ||
		note?.sealed ||
		(org.requests && !isStale) ||
		(orgKey?.own && orgKey.own.from !== me.publicKey) ||
		wraps.some((sent) => !trusts(known, sent))
			? await readMembers()
			: [];
	if (members.length > 0)
		known.managers = members
			.filter(({ role }) => role !== 'member')
			.map(({ id }) => id);

	// First, so that a renewed key does not look like a swapped one
	const { done, refused } = await takeVouches(pass, org, known, members);
	const seen = new Set(Object.keys(pins));
	const service = await checkProvisioner(
		...([opened, org.id, note, members] as const),
		async () => {
			let found: ProvisionerDto | null | undefined;
			const read = readProvisioner(ask, org.id);
			await tryOnce(
				pass,
				read.then((answer) => (found = answer))
			);
			return found;
		}
	);
	note = await readNote(org.id);
	if (service?.result === 'unknown') report.unproven!.push(org.id);
	// Neither remembered nor accepted with a click, whatever the server names
	const held = service?.result === 'proven' ? undefined : service?.id;
	if (service?.result === 'proven')
		movePin(
			...([known, service.id, service.key, 'accepted'] as const),
			...([org, pass.vaults] as const)
		);
	else if (service?.result === 'forged') {
		const { keyId, publicKey } = service.key;
		warn({
			...{ member: service.id, reason: 'forged' },
			key: { keyId, publicKey },
		});
	}
	const lookAt = (id: string, { keyId, publicKey }: PublicKey) => {
		if (look(known, id, { keyId, publicKey })) return true;
		const key = { keyId, publicKey };
		const isUnusable = checkPin(pins, id, key) === 'unusable';
		const reason = isUnusable ? 'unusable' : 'changed';
		warn({ ...(id !== ORG && { member: id }), reason, key });
		known.disputed.add(publicKey);
		return false;
	};
	for (const { id, key } of members)
		if (key && ![org.memberId, held].includes(id)) lookAt(id, key);
	const isOther = !!orgKey && !lookAt(ORG, orgKey);
	for (const { subject } of refused)
		// The next pass knows what to do with one about whoever is new here. That the
		// org key is another one is said below.
		if (seen.has(subject) && !(subject === ORG && isOther))
			warn({
				...(subject !== ORG && { member: subject }),
				reason: 'sender',
			});
	if (!orgKey && Object.hasOwn(pins, ORG)) warn({ reason: 'changed' });
	else if (orgKey === null && isManager && !isStale) {
		const pair = await createOrgKey();
		const { publicKey } = pair;
		const wrap = await wrapOrgKey(
			...([org.id, 1, org.memberId, pair, me, me.publicKey] as const)
		);
		const body = { publicKey, from: me.publicKey, wrap };
		const code = await refusalOf(ask('PUT', `${path}/keys`, body));
		if (!code) {
			const key = { keyId: 1, publicKey };
			movePin(known, ORG, key, 'accepted', org, pass.vaults);
		}
		// As with the membership key
		if (!code || ['O-KE', 'O-VER'].includes(code)) pass.hasChanged = true;
	}

	if (!(await storePins(pass, org, known, before))) return;
	if (service && !held) {
		await noteProven(opened, org.id, service);
		note = await readNote(org.id);
	}
	for (const id of done)
		if (pass.left > 0) {
			pass.left--;
			const gone = ask('DELETE', `${path}/vouches/${inUrl(id)}`);
			if (!(await tryOnce(pass, gone))) pass.hasChanged = true;
		}

	const keys = await openKeys(org, known);
	const inside = [...pass.vaults].filter(([, { org: of }]) => of === org.id);
	await openAll(org.id, inside, known, keys, opened);
	for (const id of known.anchors.refused.keys()) warn(askForKey(known, id)!);
	// Only who can renew the key: the others wait for them
	const questions = [
		...inside
			.filter(([id, { right }]) => {
				const isAsked = known.strangers.vaults.has(id);
				return isAsked && right === 'manage';
			})
			.map(([id]) => askForKey(known, id)!),
		...(isManager ? [...known.strangers.teams.keys()] : []).map((id) =>
			askForTeam(known, org, id)!
		),
	];
	questions.forEach(warn);
	const isAsked = ({ wrap }: Sent) =>
		questions.some(({ sent }) => sent?.wrap === wrap);
	if (
		keys.isRefused ||
		wraps.some((sent) => !trusts(known, sent) && !isAsked(sent))
	)
		warn({ reason: 'sender' });
	pass.hasChanged =
		(await sealWaiting(pass, org, known, keys)) || pass.hasChanged;
	for (const [vault, { key, version = 0, right }] of inside)
		if (key === '' && right === 'manage')
			warn({
				reason: 'closedVault',
				vault: { id: vault, version, hash: '' },
			});
	if (!isStale && (await lacksOrgKey(org, known, keys)))
		stale.unshift(
			last?.stale.find(
				(one) => one.org === org.id && one.kind === 'own'
			) ?? {
				...{ org: org.id, kind: 'own', id: org.id },
				since: Date.now(),
			}
		);
	const renew = async () => {
		await renewStale(pass, org, known, keys, stale, warn);
		// Whom it has seen for the first time
		if (Object.keys(known.unsent).length > 0)
			await storePins(pass, org, known, before);
	};
	// Before what others wait for: somebody who has gone may still open what is stale. What
	// it changes is not what is known here, so the rest is for the next pass.
	const hadChanged = pass.hasChanged;
	await renew();
	// What the steps from here on ask about, if they do not come to it this time
	const keepAsked = () => {
		for (const { org: of, ...warning } of last?.warnings ?? []) {
			const { reason, member = ORG, key } = warning;
			const isOpen =
				reason === 'confirm'
					? checkPin(pins, member, key!) === 'same' &&
						!isConfirmed(pins, member)
					: reason === 'changed' && !key;
			if (of === org.id && isOpen) warn(warning);
		}
	};
	// With a stale own key nothing else is sealed any more
	if (isStale || pass.isOver || (pass.hasChanged && !hadChanged))
		return keepAsked();
	await adopt(pass, org, known, keys);
	if (
		org.recovery &&
		org.recoverable === false &&
		orgKey &&
		!orgKey.stale &&
		checkPin(pins, ORG, orgKey) === 'same'
	) {
		const { keyId, publicKey } = orgKey;
		if (!isConfirmed(pins, ORG))
			warn({ reason: 'confirm', key: { keyId, publicKey } });
		else {
			const own = org.key.keyId;
			const wrap = await wrapRecovery(
				...([org.id, keyId, org.memberId, own, me] as const),
				publicKey
			).catch(() => null);
			const body = { keyId: own, orgKeyId: keyId, wrap };
			if (wrap) await give(pass, `${path}/membership-key/recovery`, body);
		}
	}
	if (org.requests)
		await fulfil(
			...([pass, org, known, keys, members, held] as const),
			...([warn, keepAsked] as const)
		);
	if (isManager) await startTeams(pass, org, known, warn);
}

// On this device first, then on the server for the others of the person. False:
// another one has written them meanwhile. Nothing is sealed before both are one.
async function storePins(
	pass: Pass,
	org: OrgDto,
	known: Known,
	before: OrgState | undefined
): Promise<boolean> {
	const { opened, ask, vaults } = pass;
	const own = org.orgKey?.own;
	const there = [...wrapsOf(org, vaults), ...(own ? [own] : [])];
	known.former = [...new Set(known.former)].filter((former) =>
		there.some(({ wrap }) => wrap === former)
	);
	known.revision = org.pinsRevision;
	const state = ({
		own,
		revision,
		managers,
		former,
	}: Omit<OrgState, 'pins'>) =>
		JSON.stringify([own, revision, managers, former]);
	const isChanged = Object.keys(known.unsent).length > 0;
	// The server has lost them; a new device of the person would be stopped
	const isMissing =
		org.pins === undefined && Object.keys(known.pins).length > 0;
	if (!isChanged && !isMissing) {
		if (!before || state(before) !== state(known))
			await saveKnown(opened, org, known);
		return true;
	}
	const pins = await saveKnown(opened, org, known);
	const body = { revision: org.pinsRevision ?? 0, pins };
	const path = `orgs/${inUrl(org.id)}/membership-key/pins`;
	const code = await refusalOf(ask('PUT', path, body));
	pass.hasChanged ||= isChanged && (!code || code === 'S-CF');
	if (code) return false;
	known.unsent = {};
	await saveKnown(opened, org, known);
	return true;
}

// One pass over all of `orgs`. `last`: what the one before has found. `hasChanged`:
// a sync has to follow. Call inside the lock of this file.
async function runOrgKeys(
	opened: Opened,
	orgs: OrgDto[],
	ask: Ask,
	last: OrgKeyReport | null,
	isOpen: () => boolean,
	onProgress: OnProgress
): Promise<{ report: OrgKeyReport; hasChanged: boolean }> {
	const replica = await createReplicaStore().read();
	const pass: Pass = {
		...{ opened, ask, isOpen, onProgress, last, tries },
		...{ replica, vaults: vaultsIn(replica), left: MAX_SENT },
		...{
			report: { waiting: [], warnings: [], unproven: [] },
			stale: new Map(),
		},
		...{ hasChanged: false, isOver: false, silent: 0 },
		keyed: new Set([...(await readKeyed()), ...keyedIn(orgs)]),
	};
	// What was found before still counts
	const keepLast = (org: OrgDto) => {
		const { warnings, waiting, unproven = [] } = pass.report;
		if (!pass.stale.has(org.id))
			pass.stale.set(
				org.id,
				staleIn(org, pass.vaults, pass.keyed, last?.stale)
			);
		pass.report = {
			waiting: [
				...waiting.filter((id) => id !== org.id),
				...(last?.waiting.filter((id) => id === org.id) ?? []),
			],
			warnings: [
				...warnings.filter((w) => w.org !== org.id),
				...(last?.warnings.filter((w) => w.org === org.id) ?? []),
			],
			unproven: [
				...unproven.filter((id) => id !== org.id),
				...(last?.unproven?.filter((id) => id === org.id) ?? []),
			],
		};
	};
	const { states } = await readOrgs();
	for (const org of orgs) {
		if (org.resting) continue;
		if (pass.isOver) {
			keepLast(org);
			continue;
		}
		// If the server refuses something else, or answers wrongly, the other
		// organisations go on
		const run = runOrg(pass, org, states.get(org.id));
		await refusalOf(run).catch((error: unknown) => {
			// The page is locked, or the copy is of another login
			if (error instanceof StorageError) throw error;
			keepLast(org);
			if (!(error instanceof ApiError || error instanceof Unreachable)) {
				report(error);
				const { warnings } = pass.report;
				const isNoted = (w: OrgWarning) =>
					w.org === org.id && w.reason === 'failed';
				if (!warnings.some(isNoted))
					warnings.push({ org: org.id, reason: 'failed' });
				return;
			}
			const isAboutIt =
				error instanceof ApiError &&
				(error.code === INVALID || error.status >= 500);
			pass.isOver = !isAboutIt;
		});
	}
	const stale = [...pass.stale.values()].flat();
	return {
		report: { ...pass.report, stale },
		// With the next sync, not before
		hasChanged: pass.hasChanged && !pass.isOver,
	};
}

// With the names which the server has: one which waits here can be sealed with an
// earlier key
const vaultsIn = (replica: Replica): Map<string, AnyVault> =>
	new Map(
		[...replica.records]
			.filter(([key, record]) => key.startsWith(VAULT) && record?.org)
			.map(([key, record]) => [
				key.slice(VAULT.length),
				(onServer(replica, key) ?? record) as AnyVault,
			])
	);
export const readVaults = async () =>
	vaultsIn(await createReplicaStore().read());

const store = (opened: Opened, report: OrgKeyReport & { at?: number }) =>
	writeBeside(opened, async () => ({ 'srv:orgReport': report }));

let rounds = 0;
// Of `renewStale`, for as many passes
const tries: Pass['tries'] = new Map();

// Once after each sync, on whatever page comes first. `isOpen`: whether the page
// still has the user key. True: it has changed something and synced again, which
// asks for the next pass.
export async function syncOrgKeys(
	opened: Opened,
	isOpen: () => boolean,
	onProgress: OnProgress = () => {}
): Promise<boolean> {
	const hasChanged = await withOrgsLock(async () => {
		// First: with a sync in between, this pass belongs to the one before, and the
		// next pass is not left out
		const { syncedAt: at, owner, keys } = await statusItem.getValue();
		const { orgs } = await readOrgs();
		const last = await orgReportItem.getValue();
		if (orgs.length === 0 && !last) return false;
		if (!at || !owner || last?.at === at || !isOpen()) return false;
		// The keys on the server are not those of the copy
		if (['missing', 'other', 'recovered'].includes(keys ?? ''))
			return false;
		try {
			const ask = asking(opened, owner, isOpen);
			const { report, hasChanged } = await runOrgKeys(
				...([opened, orgs, ask, last, isOpen, onProgress] as const)
			);
			await store(opened, { ...report, at });
			return hasChanged;
		} catch (error) {
			// The next page which is open begins again
			if (error instanceof StorageError) return false;
			throw error;
		}
	});
	if (hasChanged && ++rounds <= MAX_ROUNDS) return !!(await syncInUse());
	rounds = 0;
	tries.clear();
	return false;
}

// What a click on a warning does to an organisation. `change` is given the state here
// and saves the new one; afterwards the warning is gone, and the pass is not done for
// this sync any more. `changed`: the server names something else by now.
const answer = (
	opened: Opened,
	id: string,
	isAsked: (warning: OrgWarning) => boolean,
	key: PublicKey | undefined,
	change: (org: OrgDto, before: OrgState, asked: OrgWarning) => Promise<void>
): Promise<void> =>
	withOrgsLock(async () => {
		const { orgs, states } = await readOrgs();
		const org = orgs.find((other) => other.id === id);
		const before = states.get(id);
		const last = await orgReportItem.getValue();
		// There can be two about the same subject, one of them without a key
		const isThis = (w: OrgWarning) =>
			w.org === id &&
			isAsked(w) &&
			w.key?.keyId === key?.keyId &&
			w.key?.publicKey === key?.publicKey;
		const asked = last?.warnings.find(isThis);
		if (!org || !before || !asked) throw new StorageError('changed');
		await change(org, before, asked);
		// Without `at`, so that the pass is not done for this sync any more
		await store(opened, {
			...{ ...last!, at: undefined },
			warnings: last!.warnings.filter((w) => !isThis(w)),
		});
	});

// The user has compared the key which a warning `changed` or `confirm` names, and lets it
// pass. The next pass tells it to their other devices and goes on with what had
// to wait: `syncOrgKeys`.
export const acceptPin = (
	opened: Opened,
	{ org: id, member }: Pick<OrgWarning, 'org' | 'member'>,
	key: PublicKey
): Promise<void> =>
	answer(
		...([opened, id] as const),
		(w) =>
			(w.reason === 'changed' || w.reason === 'confirm') &&
			w.member === member,
		key,
		async (org, before, { reason }) => {
			const vaults = await readVaults();
			const known = await openKnown(org, before, opened, vaults);
			if (typeof known === 'string') throw new StorageError('locked');
			// The pin has moved on since: the click must not take it back
			if (
				reason === 'confirm' &&
				checkPin(known.pins, member ?? ORG, key) !== 'same'
			)
				throw new StorageError('changed');
			movePin(known, member ?? ORG, key, 'accepted', org, vaults);
			await saveKnown(opened, org, known);
		}
	);

// The user has shared a vault with a member whose key they saw. `isCompared`: they say
// that it is the one of this person. Can wait for a pass, so nothing waits for this.
export const noteShared = (
	opened: Opened,
	id: string,
	member: string,
	key: PublicKey,
	isCompared: boolean
): Promise<void> =>
	withOrgsLock(async () => {
		const org = (await readOrgs()).orgs.find((other) => other.id === id);
		const known = await readKnown(opened, id);
		if (!org || !known || typeof known === 'string') return;
		if (member === org.memberId) return;
		// By now it may be another one, and this must not take that back
		if (!look(known, member, key)) return;
		if (isCompared) {
			const vaults = await readVaults();
			movePin(known, member, key, 'accepted', org, vaults);
		}
		if (Object.keys(known.unsent).length > 0)
			await saveKnown(opened, org, known);
	});

// The user has made this key of the organisation here: there is nothing to compare
export const noteOrgKey = (
	opened: Opened,
	id: string,
	key: PublicKey
): Promise<void> =>
	withOrgsLock(async () => {
		const org = (await readOrgs()).orgs.find((other) => other.id === id);
		const known = await readKnown(opened, id);
		if (!org || !known || typeof known === 'string') return;
		movePin(known, ORG, key, 'accepted', org, await readVaults());
		await saveKnown(opened, org, known);
	});

// The user goes on with the own membership key which a warning `own` or `pins`
// names, or with a new one if it names none. With a new one the pins of this device
// stay. With the named one those of the server count, and of the ones here only what
// came from them: whoever is in neither is seen for the first time.
export const acceptOwn = (
	opened: Opened,
	{ org: id }: Pick<OrgWarning, 'org'>,
	key?: PublicKey
): Promise<void> =>
	answer(
		...([opened, id] as const),
		({ reason }) => reason === 'own' || reason === 'pins',
		key,
		async (org, before) => {
			if (org.key?.publicKey !== key?.publicKey)
				throw new StorageError('changed');
			if (!key) return saveState(opened, id, { ...before, isGone: true });
			const known = await openKnown(
				...([org, before, opened, await readVaults(), true] as const)
			);
			// Another organisation key has sealed it by now, which nobody was shown
			if (known === 'released') throw new StorageError('changed');
			if (typeof known === 'string') throw new StorageError('locked');
			await saveKnown(opened, org, known);
		}
	);

// The user takes the membership key which has come after a recovery. `key`: that of the
// organisation, with which it was sealed as the warning names it.
export const acceptReleased = (
	opened: Opened,
	{ org: id }: Pick<OrgWarning, 'org'>,
	key: PublicKey
): Promise<void> =>
	answer(
		...([opened, id] as const),
		({ reason }) => reason === 'released',
		key,
		async (org, before) => {
			if (org.key?.from !== key.publicKey)
				throw new StorageError('changed');
			const released = key.publicKey;
			await saveState(opened, id, { ...before, released });
		}
	);

// The user gives up the membership key, which the server has forgotten already. The next
// pass makes a new one.
export const noteGivenUp = (opened: Opened, id: string): Promise<void> =>
	withOrgsLock(async () => {
		const before = (await readOrgs()).states.get(id);
		if (before) await saveState(opened, id, { ...before, isGone: true });
	});

// The user lets the key pass which a warning `vaultKey` or `vaultOlder` names, and no
// other one: what waits in the vault is sealed to it then.
export const acceptVaultKey = (
	opened: Opened,
	id: string,
	{ id: vault, version, hash }: NonNullable<OrgWarning['vault']>
): Promise<void> =>
	answer(
		...([opened, id] as const),
		({ vault: shown }) =>
			shown?.id === vault &&
			shown.version === version &&
			shown.hash === hash,
		undefined,
		async (org, before) => {
			const known = await openKnown(
				...([org, before, opened, await readVaults()] as const)
			);
			if (typeof known === 'string') throw new StorageError('locked');
			// The rest of its lineage comes with the key
			const { anchors } = known;
			const { name, withdrawn } = anchors.now.get(vault) ?? {};
			moveAnchor(anchors, vault, {
				...{ version, hash, lineage: {} },
				...(withdrawn && { withdrawn }),
			});
			if (name !== undefined) nameAnchor(anchors, vault, name);
			if (!(await saveAnchors(opened, id, known)))
				throw new StorageError('changed');
		}
	);

// The user takes the key of a vault or a team from somebody whom this device does not know.
// Only this wrap: with another key, version or sender it is another one, and the question
// comes again. Whoever has sealed it is not remembered.
export const acceptStranger = (
	opened: Opened,
	{ org: id, sent }: OrgWarning
): Promise<void> =>
	answer(
		...([opened, id] as const),
		(w) =>
			w.reason === 'stranger' &&
			w.sent?.wrap === sent?.wrap &&
			w.sent?.from === sent?.from,
		undefined,
		async (org, before) => {
			const known = await openKnown(
				...([org, before, opened, await readVaults()] as const)
			);
			if (typeof known === 'string') throw new StorageError('locked');
			known.taken = [...(known.taken ?? []), sent!.wrap];
			await saveKnown(opened, org, known);
		}
	);

// What this device knows of an organisation now. Changes nothing.
export async function readKnown(
	opened: Opened,
	id: string
): Promise<Known | NotKnown | undefined> {
	const { orgs, states } = await readOrgs();
	const org = orgs.find((other) => other.id === id);
	const before = states.get(id);
	return org && before
		? openKnown(org, before, opened, await readVaults())
		: undefined;
}

// A pass reads the members only if it needs them. If a view has read them, whoever is
// new is remembered as in a pass, and one with another key than the pinned one is a
// warning too, which the next pass keeps. `read` asks for them again: this may have
// waited long, and the key can be the one from before by now.
export const noteMembers = (
	opened: Opened,
	id: string,
	members: MemberDto[],
	read: () => Promise<MemberDto[]>
): Promise<void> =>
	withOrgsLock(async () => {
		const { orgs } = await readOrgs();
		const org = orgs.find((other) => other.id === id);
		const known = await readKnown(opened, id);
		const last = await orgReportItem.getValue();
		if (!org || !known || typeof known === 'string' || !last) return;
		const isNew = members.filter(
			({ id: member, key }) =>
				key &&
				member !== org.memberId &&
				checkPin(known.pins, member, key) === 'new'
		);
		for (const { id: member, key } of isNew) look(known, member, key!);
		// The next pass stores them on the server
		if (isNew.length > 0) await saveKnown(opened, org, known);
		if (changedOf(known, members).length === 0) return;
		const note = await readNote(id);
		const found = changedOf(known, await read()).flatMap(
			({ id: member, key }) => {
				const isWrong = isForged(note, member, key!);
				// Of the provisioner only the next pass knows more
				if (member === note?.memberId && !isWrong) return [];
				const reason = isWrong
					? 'forged'
					: checkPin(known.pins, member, key!) === 'unusable'
						? 'unusable'
						: 'changed';
				return [
					{ org: id, member, reason, key: key! } satisfies OrgWarning,
				];
			}
		);
		if (found.length === 0) return;
		const isNoted = (w: OrgWarning) =>
			w.org === id &&
			['changed', 'forged', 'unusable'].includes(w.reason) &&
			!!w.key &&
			found.some(({ member }) => member === w.member);
		await store(opened, {
			...last,
			warnings: [...last.warnings.filter((w) => !isNoted(w)), ...found],
		});
	});
// Also those to whose key nothing can be sealed. Nobody has a pin for themselves
export const changedOf = ({ pins }: Known, members: MemberDto[]) =>
	members.filter(
		({ id, key }) =>
			key && ['changed', 'unusable'].includes(checkPin(pins, id, key))
	);

// The user wants the stale keys of an organisation to be tried again now, whatever
// they waited for. Afterwards the pass has to run: `syncNow`.
export const retryRenewal = (opened: Opened, id: string): Promise<void> =>
	withOrgsLock(async () => {
		const last = await orgReportItem.getValue();
		if (!last) return;
		await store(opened, {
			...{ ...last, at: undefined },
			stale: last.stale.map((one) =>
				one.org === id
					? { ...one, seen: undefined, until: undefined }
					: one
			),
		});
	});
