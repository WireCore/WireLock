// What an unlocked page does for the organisations of the person after a sync: it
// makes the keys which are missing, checks those of others against the pins, and
// passes on what others wait for. The rules are in docs/protocol.md and
// docs/format.md. It never replaces a key of an organisation or a team.
import {
	ApiError,
	INVALID,
	Unreachable,
	isKeyRequests,
	isKnownRequest,
	isMembers,
	isVouches,
	type KeyRequest,
	type MemberDto,
	type OrgDto,
} from '@wirelock/client';
import {
	createMembershipKey,
	createOrgKey,
	openVouch,
	wrapOrgKey,
	wrapRecovery,
	wrapTeamKey,
	wrapVaultKey,
	type Grantee,
} from '@wirelock/core';
import { storage } from 'wxt/utils/storage';
import type { Opened } from '../composables/useAuth';
import { ORG, canVouch, checkPin, isSettled } from './pins';
import { VAULT, StorageError, type AnyVault } from './records';
import { currentLogin, ownerOf, prove, request } from './server';
import { createReplicaStore } from './serverArea';
import {
	openKeys,
	openKnown,
	openOwn,
	openShared,
	readOrgs,
	saveKnown,
	trusts,
	writeBeside,
	type Keys,
	type Known,
	type OrgState,
	type Sent,
} from './sharedKeys';
import { statusItem, syncInUse } from './syncRunner';

interface PublicKey {
	keyId: number;
	publicKey: string;
}

export interface OrgWarning {
	org: string;
	// Whose key it is about; missing: that of the organisation, or nobody knows
	member?: string;
	// `changed`: another key than the pinned one. `sender`: something is there from
	// somebody whose key is not pinned. `closed`: the own key does not open.
	reason: 'changed' | 'sender' | 'closed';
	// With `changed`: what the server names now, for `acceptPin`
	key?: PublicKey;
}

export interface OrgKeyReport {
	// Organisations in which somebody else still has to pass on a key
	waiting: string[];
	warnings: OrgWarning[];
}

// `at`: the sync it belongs to, as `syncedAt`
export const orgReportItem = storage.defineItem<OrgKeyReport & { at?: number }>(
	'local:srv:orgReport'
);

// In one pass, for all organisations together
const MAX_SENT = 50;
const PAGE = 50;
// Passes in a row which each ask for a sync, before the next one has to come by
// itself
const MAX_ROUNDS = 10;

// Only one page at a time. Taken before the vault lock and the items lock (see
// `vault.ts`), and never while holding the sync lock or waiting for it.
const withOrgsLock = <T>(task: () => Promise<T>): Promise<T> =>
	navigator.locks.request('wirelock-orgs', task);

// The server does not take this one; anything else ends the pass
const isRefusal = (error: unknown): error is ApiError =>
	error instanceof ApiError &&
	error.status < 500 &&
	!['A-UA', 'RL', INVALID].includes(error.code);

type Ask = <T = unknown>(
	method: Parameters<typeof request>[0],
	path: string,
	body?: object,
	check?: (answer: unknown) => answer is T
) => Promise<T>;

// Requests with the login whose copy is here, and only while the page is open
function asking({ userKey }: Opened, owner: string, isOpen: () => boolean) {
	async function login() {
		const now = await currentLogin();
		if (!isOpen()) throw new StorageError('locked');
		if (ownerOf(now) !== owner) throw new StorageError('otherAccount');
		return now;
	}
	const ask: Ask = async (method, path, body, check) => {
		const send = async () =>
			request(method, `/api/v1/${path}`, body, check, await login());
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

interface Pass {
	opened: Opened;
	ask: Ask;
	vaults: Map<string, AnyVault>;
	report: OrgKeyReport;
	left: number;
	// Something is new on the server
	hasChanged: boolean;
}

// An envelope or a public key for the server. False: refused, or enough for now.
async function give(pass: Pass, path: string, body: object): Promise<boolean> {
	if (pass.left === 0) return false;
	pass.left--;
	const method = path.endsWith('/fulfill') ? 'POST' : 'PUT';
	const isTaken = !(await refusalOf(pass.ask(method, path, body)));
	pass.hasChanged ||= isTaken;
	return isTaken;
}

const inUrl = encodeURIComponent;

// All of `org` which somebody has sealed for this person
const wrapsOf = (org: OrgDto, vaults: Map<string, AnyVault>): Sent[] =>
	[
		...(org.teams ?? []).flatMap((team) => [team.own, team.org]),
		...[...vaults.values()]
			.filter((vault) => vault.org === org.id)
			.map(({ from = '', key }) => ({ from, wrap: key })),
	].filter((sent) => sent !== null);

// What `subject` has sealed with the key it had stays open, as far as it is here
// already
function movePin(
	{ pins, unsent, former, managers }: Known,
	subject: string,
	key: PublicKey,
	how: 'moved' | 'accepted',
	org: OrgDto,
	vaults: Map<string, AnyVault>
): void {
	const old = Object.hasOwn(pins, subject)
		? Reflect.get<Record<string, PublicKey>, string>(pins, subject)
				.publicKey
		: undefined;
	const own = managers.includes(subject) ? org.orgKey?.own : null;
	for (const { from, wrap } of [
		...wrapsOf(org, vaults),
		...(own ? [own] : []),
	])
		if (from === old) former.push(wrap);
	Reflect.set(pins, subject, { ...key });
	Reflect.set(unsent, subject, how);
}

// Moves the pins for which somebody may speak, in the order of the server. Returns
// the ids of the vouches which are done.
async function takeVouches(
	{ ask, vaults }: Pass,
	org: OrgDto,
	known: Known,
	members: MemberDto[],
	warn: (warning: Omit<OrgWarning, 'org'>) => void
): Promise<string[]> {
	if (!org.vouches) return [];
	const path = `orgs/${inUrl(org.id)}/vouches`;
	const vouches = await ask('GET', path, undefined, isVouches);
	const { pins, managers, key } = known;
	const done: string[] = [];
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
		const publicKey = canVouch(pins, vouch, managers)
			? await openVouch(org.id, subject, keyId, wrap, from, to).catch(
					() => null
				)
			: null;
		if (publicKey) {
			const next = { keyId, publicKey };
			movePin(known, subject, next, 'moved', org, vaults);
			done.push(id);
		} else
			warn({
				...(subject !== ORG && { member: subject }),
				reason: 'sender',
			});
	}
	return done;
}

// Whether the key is the pinned one. The first one is remembered.
function look(
	{ pins, unsent }: Known,
	subject: string,
	{ keyId, publicKey }: PublicKey
): boolean {
	const found = checkPin(pins, subject, { keyId, publicKey });
	if (found === 'new') {
		Reflect.set(pins, subject, { keyId, publicKey });
		Reflect.set(unsent, subject, 'seen');
	}
	return found !== 'changed';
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
		const path = `vaults/${inUrl(id)}/grants/mine`;
		await give(pass, path, { keyVersion, from, wrap });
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
			member?.role === 'member'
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
	warn: (warning: Omit<OrgWarning, 'org'>) => void
): Promise<void> {
	const path = `orgs/${inUrl(org.id)}/key-requests`;
	let after = '';
	// The list cannot be longer, whatever the server says
	for (let seen = 0; seen < (org.requests ?? 0); seen += PAGE) {
		const page = await pass.ask(
			'GET',
			path + (after && `?after=${inUrl(after)}`),
			undefined,
			isKeyRequests
		);
		for (const request of page) {
			if (!isKnownRequest(request)) continue;
			const id = 'memberId' in request ? request.memberId : undefined;
			const member = members.find((m) => m.id === id);
			const target = id === undefined ? org.orgKey : member?.key;
			if (!target) continue;
			// The list of members, the pin and the request have to agree
			if (checkPin(known.pins, id ?? ORG, target) !== 'same') continue;
			if (checkPin(known.pins, id ?? ORG, request) !== 'same') {
				warn({ ...(id && { member: id }), reason: 'changed' });
				continue;
			}
			if (id === undefined && org.orgKey?.stale) continue;
			// Anybody can have a public key which takes nothing
			const body = await sealFor(
				...([request, pass, org, known, keys, member] as const)
			).catch(() => null);
			if (!body) continue;
			if (pass.left === 0) return;
			await give(pass, `key-requests/${inUrl(request.id)}/fulfill`, body);
		}
		if (page.length < PAGE) return;
		after = page.at(-1)!.id;
	}
}

// One organisation. Whatever it changes on the server comes back with the next
// sync, and the pass after that goes on from there.
async function runOrg(
	pass: Pass,
	org: OrgDto,
	before: OrgState | undefined,
	wasWarned: boolean
): Promise<void> {
	const { opened, ask, report } = pass;
	const path = `orgs/${inUrl(org.id)}`;
	const warn = (warning: Omit<OrgWarning, 'org'>) => {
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
	if (org.key === null) {
		const { record } = await createMembershipKey(
			before?.userId ?? (await readUserId()),
			...([org.id, opened.userKey, org.nextKeyId] as const)
		);
		const code = await refusalOf(
			ask('PUT', `${path}/membership-key`, record)
		);
		// Another device was faster: its key comes with the sync
		if (!code || ['M-KE', 'M-VER'].includes(code)) pass.hasChanged = true;
		return;
	}
	const userId = before?.userId ?? (await readUserId());
	const known = await openOwn(org, userId, opened)
		.then((key) => openKnown(org, userId, key, before))
		.catch(() => null);
	if (!known) return warn({ reason: 'closed' });
	const { key: me, pins } = known;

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
		!before ||
		wasWarned ||
		org.vouches ||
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
	const done = await takeVouches(pass, org, known, members, warn);
	for (const { id, key } of members)
		if (key && id !== org.memberId && !look(known, id, key))
			warn({ member: id, reason: 'changed', key });
	if (orgKey) {
		const { keyId, publicKey } = orgKey;
		if (!look(known, ORG, orgKey))
			warn({ reason: 'changed', key: { keyId, publicKey } });
	} else if (Object.hasOwn(pins, ORG)) warn({ reason: 'changed' });
	else if (orgKey === null && isManager && !isStale) {
		const pair = await createOrgKey();
		const { publicKey } = pair;
		const wrap = await wrapOrgKey(
			...([org.id, 1, org.memberId, pair, me, me.publicKey] as const)
		);
		const body = { publicKey, from: me.publicKey, wrap };
		const code = await refusalOf(ask('PUT', `${path}/keys`, body));
		if (!code) look(known, ORG, { keyId: 1, publicKey });
		// As with the membership key
		if (!code || ['O-KE', 'O-VER'].includes(code)) pass.hasChanged = true;
	}

	if (!(await storePins(pass, org, known, before))) return;
	for (const id of done)
		if (pass.left > 0) {
			pass.left--;
			const gone = ask('DELETE', `${path}/vouches/${inUrl(id)}`);
			if (!(await refusalOf(gone))) pass.hasChanged = true;
		}

	const keys = await openKeys(org, known);
	if (keys.isRefused || wraps.some((sent) => !trusts(known, sent)))
		warn({ reason: 'sender' });
	// Nothing is sealed with it any more
	if (isStale) return;
	await adopt(pass, org, known, keys);
	if (
		org.recovery &&
		org.recoverable === false &&
		orgKey &&
		!orgKey.stale &&
		checkPin(pins, ORG, orgKey) === 'same'
	) {
		const { keyId } = org.key;
		const wrap = await wrapRecovery(
			...([org.id, orgKey.keyId, org.memberId, keyId, me] as const),
			orgKey.publicKey
		).catch(() => null);
		const body = { keyId, orgKeyId: orgKey.keyId, wrap };
		if (wrap) await give(pass, `${path}/membership-key/recovery`, body);
	}
	if (org.requests) await fulfil(pass, org, known, keys, members, warn);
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
		me,
		revision,
		managers,
		former,
	}: Omit<OrgState, 'pins'>) =>
		JSON.stringify([me, revision, managers, former]);
	const isChanged = Object.keys(known.unsent).length > 0;
	if (!isChanged) {
		if (!before || state(before) !== state(known))
			await saveKnown(opened, org, known);
		return true;
	}
	const pins = await saveKnown(opened, org, known);
	const body = { revision: org.pinsRevision ?? 0, pins };
	const path = `orgs/${inUrl(org.id)}/membership-key/pins`;
	const code = await refusalOf(ask('PUT', path, body));
	if (!code || code === 'S-CF') pass.hasChanged = true;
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
	last: OrgKeyReport | null
): Promise<{ report: OrgKeyReport; hasChanged: boolean }> {
	const pass: Pass = {
		...{ opened, ask, vaults: await readVaults(), left: MAX_SENT },
		...{ report: { waiting: [], warnings: [] }, hasChanged: false },
	};
	const { states } = await readOrgs();
	for (const org of orgs) {
		if (org.resting) continue;
		const wasWarned = !!last?.warnings.some((w) => w.org === org.id);
		// If the server refuses something else, the other organisations go on
		await refusalOf(runOrg(pass, org, states.get(org.id), wasWarned));
	}
	return pass;
}

async function readVaults(): Promise<Map<string, AnyVault>> {
	const { records } = await createReplicaStore().read();
	return new Map(
		[...records]
			.filter(([key, record]) => key.startsWith(VAULT) && record?.org)
			.map(([key, record]) => [
				key.slice(VAULT.length),
				record as AnyVault,
			])
	);
}

const store = (opened: Opened, report: OrgKeyReport & { at?: number }) =>
	writeBeside(opened, async () => ({ 'srv:orgReport': report }));

let rounds = 0;

// Once after each sync, on whatever page comes first. `isOpen`: whether the page
// still has the user key. True: it has changed something and synced again, which
// asks for the next pass.
export async function syncOrgKeys(
	opened: Opened,
	isOpen: () => boolean
): Promise<boolean> {
	const hasChanged = await withOrgsLock(async () => {
		const { orgs } = await readOrgs();
		const last = await orgReportItem.getValue();
		if (orgs.length === 0 && !last) return false;
		const { syncedAt: at, owner, keys } = await statusItem.getValue();
		if (!at || !owner || last?.at === at || !isOpen()) return false;
		// The keys on the server are not those of the copy
		if (keys === 'missing' || keys === 'other') return false;
		try {
			const ask = asking(opened, owner, isOpen);
			const { report, hasChanged } = await runOrgKeys(
				...([opened, orgs, ask, last] as const)
			);
			await store(opened, { ...report, at });
			return hasChanged;
		} catch (error) {
			// The next page which is open begins again
			if (error instanceof StorageError) return false;
			if (!(error instanceof ApiError || error instanceof Unreachable))
				throw error;
			// With the next sync, not before
			await store(opened, { waiting: [], warnings: [], ...last, at });
			return false;
		}
	});
	if (!hasChanged) rounds = 0;
	else if (++rounds <= MAX_ROUNDS) return !!(await syncInUse());
	else rounds = 0;
	return false;
}

// The user has compared the key which `warning` names, and lets it pass. The next
// pass tells it to their other devices and goes on with what had to wait:
// `syncOrgKeys`. `changed`: the server names another one by now.
export async function acceptPin(
	opened: Opened,
	{ org: id, member }: Pick<OrgWarning, 'org' | 'member'>,
	key: PublicKey
): Promise<void> {
	await withOrgsLock(async () => {
		const { orgs, states } = await readOrgs();
		const org = orgs.find((other) => other.id === id);
		const before = states.get(id);
		const last = await orgReportItem.getValue();
		const isAsked = (w: OrgWarning) =>
			w.org === id && w.member === member && w.reason === 'changed';
		const asked = last?.warnings.find(isAsked)?.key;
		if (
			!org ||
			!before ||
			asked?.keyId !== key.keyId ||
			asked.publicKey !== key.publicKey
		)
			throw new StorageError('changed');
		const { userId } = before;
		const own = await openOwn(org, userId, opened);
		const known = await openKnown(org, userId, own, before);
		const vaults = await readVaults();
		movePin(known, member ?? ORG, key, 'accepted', org, vaults);
		await saveKnown(opened, org, known);
		const { waiting, warnings } = last!;
		// Without `at`: not done for this sync any more
		await store(opened, {
			waiting,
			warnings: warnings.filter((w) => !isAsked(w)),
		});
	});
}
