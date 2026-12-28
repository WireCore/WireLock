// Gives new members of a team its key while nobody of the organisation is online: the
// rules are in docs/protocol.md, "The provisioner" and "Keys of an organisation". The
// server can name anybody and anything, so only the pins of this program count.
import {
	ApiError,
	INVALID,
	ORG,
	Unreachable,
	canVouch,
	checkPin,
	createApi,
	createCall,
	isKeyRequests,
	isKnownRequest,
	isSettled,
	isVouches,
	movedPin,
	type Fetch,
	type KeyRequest,
	type OrgDto,
	type TeamDto,
	type VouchDto,
} from '@wirelock/client';
import {
	hashOrgKey,
	importUserKey,
	isUsable,
	openOrgKey,
	openTeamKey,
	openVouch,
	proofTag,
	wrapOrgKey,
	wrapTeamKey,
	type KeyPair,
	type Pins,
} from '@wirelock/core';
import type { KeyFile } from './keyfile.ts';

type OrgKey = NonNullable<OrgDto['orgKey']>;
type PublicKey = Pick<OrgKey, 'keyId' | 'publicKey'>;
type TeamRequest = Extract<KeyRequest, { kind: 'team_key' }>;

// The server ends a session, and what its proof is good for, after ten minutes
const SESSION_MS = 8 * 60_000;
const PAGE = 50;
const MAX_WAIT_S = 5 * 60;
// Requests in a row without any answer, before a pass ends
const MAX_SILENT = 3;

// The server knows this provisioner no more
export class Removed extends Error {}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- names the type
export const anything = (value: unknown): value is unknown => true;
const isToken = (value: unknown): value is { token: string } => {
	const token = (value as { token?: unknown } | null)?.token;
	return typeof token === 'string' && /^[\x21-\x7e]{1,4096}$/.test(token);
};
const isChallenge = (
	value: unknown
): value is { id: string; serverPublicKey: string; nonce: string } => {
	const { id, serverPublicKey, nonce } = (value ?? {}) as Partial<
		Record<string, unknown>
	>;
	return [id, serverPublicKey, nonce].every((x) => typeof x === 'string');
};

// Another request has no chance then, or not for now
const endsPass = (error: unknown) =>
	error instanceof ApiError
		? [401, 429].includes(error.status) || error.code === 'K-PR'
		: !(error instanceof Unreachable);
// The code can be any text
const reasonOf = (error: unknown) =>
	error instanceof ApiError
		? `the server refuses with ${/^[\w-]{1,20}$/.test(error.code) ? error.code : 'an unknown code'} (${error.status})`
		: 'the server does not answer';

// The token of a new session. `Removed` if the server does not know the provisioner.
export async function startSession(
	{ server, token }: Pick<KeyFile, 'server' | 'token'>,
	fetch?: Fetch
): Promise<string> {
	const call = createCall(server, async () => null, fetch);
	try {
		const path = '/api/v1/service/session';
		return (await call('POST', path, { token }, isToken)).token;
	} catch (error) {
		if (error instanceof ApiError && error.code === 'PV-IV')
			throw new Removed();
		throw error;
	}
}

// Returns one pass over what waits. `savePins` before anything is sealed to a new key.
// `tell` gets a line for the operator, without keys, names and addresses.
export async function createProvisioner({
	file,
	pins,
	savePins,
	tell,
	fetch,
}: {
	file: KeyFile;
	pins: Pins;
	savePins: (pins: Pins) => Promise<void>;
	tell: (line: string) => void;
	fetch?: Fetch;
}): Promise<() => Promise<void>> {
	const { server, orgId, memberId } = file;
	const key: KeyPair = await importUserKey(file.privateKey, file.publicKey);
	let session: { token: string; until: number } | null = null;
	const token = async () => session?.token ?? null;
	const call = createCall(server, token, fetch);
	const api = createApi(server, token, fetch);
	const send = (
		method: 'POST' | 'PUT' | 'DELETE',
		path: string,
		body?: object
	) => call(method, `/api/v1/${path}`, body, anything);
	const inOrg = `orgs/${encodeURIComponent(orgId)}`;
	let teams: TeamDto[] = [];
	let teamsRevision: string | undefined;

	// What is so for longer is told once, not with every pass
	const told = new Map<string, string>();
	function tellOnce(about: string, line: string) {
		if (told.get(about) !== line) tell(line);
		told.set(about, line);
	}

	async function pinAll(some: Pins) {
		const next = { ...pins, ...some };
		await savePins(next);
		pins = next;
	}
	const pinTo = (subject: string, pin: Pins[string]) =>
		pinAll({ [subject]: pin });

	const tellFailure = (what: string, error: unknown) => {
		const reason = reasonOf(error);
		tellOnce(
			what,
			`${what}. ${reason[0]!.toUpperCase()}${reason.slice(1)}. It is tried again.`
		);
	};

	// For what may fail without holding up the rest: it comes again with the next pass.
	// `what` is told, once as long as it goes on.
	async function attempt(
		what: string,
		task: Promise<unknown>
	): Promise<'done' | 'refused' | 'silent'> {
		try {
			await task;
			return 'done';
		} catch (error) {
			if (endsPass(error)) throw error;
			tellFailure(what, error);
			return error instanceof Unreachable ? 'silent' : 'refused';
		}
	}

	// Nobody waits for this, so it never ends a pass. If the server does not answer or has
	// enough, the rest of it is left for the next pass.
	let mayClearUp = true;
	async function clearUp(
		what: string,
		...request: Parameters<typeof send>
	): Promise<void> {
		if (!mayClearUp) return;
		try {
			mayClearUp = (await attempt(what, send(...request))) !== 'silent';
		} catch (error) {
			if (!(error instanceof ApiError)) throw error;
			tellFailure(what, error);
			mayClearUp = false;
		}
	}

	async function enter() {
		if (session && Date.now() < session.until) return;
		const until = Date.now() + SESSION_MS;
		session = { token: await startSession(file, fetch), until };
		const path = '/api/v1/keys/me/proof';
		const { id, serverPublicKey, nonce } = await call(
			...(['POST', `${path}/challenge`, undefined, isChallenge] as const)
		);
		const tag = await proofTag(key, serverPublicKey, nonce).catch(() => {
			throw new ApiError(INVALID, 200);
		});
		await call('POST', path, { id, tag }, anything);
	}

	// The first org key is the one of the access, or one from before it: then somebody who
	// had it speaks for the current one
	async function pinOrgKey(
		{ keyId, publicKey }: PublicKey,
		vouches: VouchDto[]
	) {
		const named = [
			{ keyId, publicKey },
			...vouches
				.filter(({ subject }) => subject === ORG)
				.map((v) => ({ keyId: v.keyId - 1, publicKey: v.from })),
		];
		for (const one of named)
			if ((await hashOrgKey(orgId, one.publicKey)) === file.orgKeyHash)
				return pinTo(ORG, { ...one, confirmed: true });
	}

	async function takeVouches(vouches: VouchDto[]) {
		for (const vouch of vouches) {
			const { id, subject, keyId, from, wrap } = vouch;
			const pin = new Map(Object.entries(pins)).get(subject);
			// Whoever is not pinned is seen for the first time with a request
			let isDone = pin ? isSettled(pins, vouch) : subject !== ORG;
			if (pin && canVouch(pins, vouch)) {
				const publicKey = await openVouch(
					...([orgId, subject, keyId, wrap, from] as const),
					{ memberId, key }
				).catch(() => null);
				if (publicKey) {
					// Of one to which nothing can be sealed the old pin stays
					if (isUsable(publicKey))
						await pinTo(
							subject,
							movedPin(pin, { keyId, publicKey })
						);
					isDone = true;
				}
			}
			const path = `${inOrg}/vouches/${encodeURIComponent(id)}`;
			if (isDone) await clearUp('Not cleared up', 'DELETE', path);
		}
	}

	async function openOrg({ keyId, publicKey, own }: OrgKey) {
		if (checkPin(pins, ORG, { keyId, publicKey }) !== 'same') {
			tellOnce(
				'org',
				'Refused: the server names a key of the organisation which is not the one of the access, and which nobody with that one vouches for. No keys are given.'
			);
			return null;
		}
		const pair = await openOrgKey(
			...([orgId, keyId, memberId, own!.wrap] as const),
			...([key, own!.from, publicKey] as const)
		).catch(() => null);
		if (!pair)
			tellOnce(
				'org',
				'Refused: the key of the organisation does not open.'
			);
		return pair;
	}

	// As the app does it: nobody has to know later who has given it
	async function adopt({ keyId, own }: OrgKey, pair: KeyPair) {
		const from = key.publicKey;
		if (own!.from === from) return;
		const wrap = await wrapOrgKey(
			...([orgId, keyId, memberId, pair, key, from] as const)
		);
		const path = `${inOrg}/keys/mine`;
		await clearUp(
			'The key of the organisation is not stored again',
			'PUT',
			path,
			{ keyId, from, wrap }
		);
	}

	// Before anything is given out. A server can still make the key of a new team itself, or
	// one with a higher number: docs/protocol.md, "The provisioner".
	const teamPin = (id: string) => `team:${id}`;
	async function pinTeams() {
		const next = new Map<string, Pins[string]>();
		for (const { id, key } of teams) {
			if (!key) continue;
			const { keyId, publicKey } = key;
			const found = checkPin(pins, teamPin(id), key);
			// Nobody can open it either
			if (found === 'same' || found === 'unusable') continue;
			const pin = new Map(Object.entries(pins)).get(teamPin(id));
			if (!pin || keyId > pin.keyId)
				next.set(teamPin(id), { keyId, publicKey });
			else
				tellOnce(
					`team ${id}`,
					`Refused: the server names another key for team ${id} than before. What to do is in docs/provisioner.md.`
				);
		}
		if (next.size > 0) await pinAll(Object.fromEntries(next));
	}

	// The request which was tried last, if the pass has ended with it: the next one begins
	// behind it, so that the first ones cannot hold up the others for good
	let last = '';
	let silent = 0;
	// `isSure` false: a vouch for another key of a member may be there
	async function give(
		request: TeamRequest,
		orgKey: KeyPair,
		isSure: boolean
	) {
		const { teamId, teamKeyId, memberId: to, keyId, publicKey } = request;
		const team = teams.find(({ id }) => id === teamId);
		if (
			!team?.key ||
			!team.org ||
			team.key.stale ||
			team.key.keyId !== teamKeyId ||
			checkPin(pins, teamPin(teamId), team.key) !== 'same' ||
			!team.members.includes(to) ||
			to === memberId
		)
			return;
		const found = checkPin(pins, to, { keyId, publicKey });
		if (found === 'unusable')
			return tellOnce(
				`member ${to}`,
				`Refused: nothing can be sealed to the key of member ${to}. An owner or admin has to remove them, or they need a new key.`
			);
		if (found === 'changed') {
			if (isSure)
				tellOnce(
					`member ${to}`,
					`Refused: member ${to} has another key than before. An owner or admin has to give it the key of the team.`
				);
			return;
		}
		const pair = await openTeamKey(
			...([teamId, teamKeyId, { type: 'org', id: orgId }] as const),
			...([team.org.wrap, orgKey, team.org.from] as const),
			team.key.publicKey
		).catch(() => null);
		if (!pair)
			return tellOnce(
				`team ${teamId}`,
				`Refused: the key of team ${teamId} does not open.`
			);
		if (found === 'new') await pinTo(to, { keyId, publicKey });
		const wrap = await wrapTeamKey(
			...([teamId, teamKeyId, { type: 'member', id: to }] as const),
			...([pair, key, publicKey] as const)
		);
		const path = `key-requests/${encodeURIComponent(request.id)}/fulfill`;
		const body = { keyId, teamKeyId, from: key.publicKey, wrap };
		last = request.id;
		const result = await attempt(
			`Not given: the key of team ${teamId} to member ${to}`,
			send('POST', path, body)
		);
		if (result === 'done')
			tell(`Gave member ${to} the key of team ${teamId}.`);
		silent = result === 'silent' ? silent + 1 : 0;
		if (silent >= MAX_SILENT) throw new Unreachable();
	}

	async function giveAll(count: number, orgKey: KeyPair, isSure: boolean) {
		const tried = new Set<string>();
		async function giveFrom(begin: string) {
			let after = begin;
			// The list cannot be longer, whatever the server says
			for (let seen = 0; seen < count; seen += PAGE) {
				const page = await call(
					'GET',
					`/api/v1/${inOrg}/key-requests${after && `?after=${encodeURIComponent(after)}`}`,
					undefined,
					isKeyRequests
				);
				for (const request of page) {
					if (!isKnownRequest(request) || request.kind !== 'team_key')
						continue;
					if (tried.has(request.id)) continue;
					tried.add(request.id);
					await give(request, orgKey, isSure);
				}
				if (page.length < PAGE) return;
				after = page.at(-1)!.id;
			}
		}
		silent = 0;
		if (last) await giveFrom(last);
		await giveFrom('');
		last = '';
	}

	async function pass() {
		mayClearUp = true;
		await enter();
		const { orgs } = await api.sync({
			keys: 0,
			vaults: {},
			...(teamsRevision && { teams: { [orgId]: teamsRevision } }),
		});
		const org = orgs?.find(
			(one) => one.id === orgId && one.memberId === memberId
		);
		if (!org || org.resting)
			return tellOnce('org', 'Waiting: the organisation is suspended.');
		if (org.teams || !org.teamsRevision) {
			teams = org.teams ?? [];
			teamsRevision = org.teamsRevision;
		}
		const { orgKey } = org;
		if (!orgKey?.own)
			return tellOnce(
				'org',
				'Waiting for the key of the organisation: an owner or admin has to open WireLock.'
			);
		let vouches: VouchDto[] = [];
		const path = `/api/v1/${inOrg}/vouches`;
		const read = async () => {
			if (org.vouches)
				vouches = await call('GET', path, undefined, isVouches);
		};
		const reading = read();
		const result = await attempt(
			'Not read: who vouches for the new keys of others',
			reading
		);
		if (result === 'silent') mayClearUp = false;
		const isSure = result === 'done';
		if (!Object.hasOwn(pins, ORG)) await pinOrgKey(orgKey, vouches);
		await takeVouches(vouches);
		// Perhaps one of them speaks for this key
		if (!isSure && checkPin(pins, ORG, orgKey) !== 'same') await reading;
		const pair = await openOrg(orgKey);
		if (!pair) return;
		await adopt(orgKey, pair);
		tellOnce('org', 'Ready: new members of a team get its key.');
		await pinTeams();
		if (org.requests) await giveAll(org.requests, pair, isSure);
	}

	return async () => {
		try {
			await pass();
		} catch (error) {
			// It has ended, or its proof has
			if (
				error instanceof ApiError &&
				(error.status === 401 || error.code === 'K-PR')
			)
				session = null;
			throw error;
		}
	};
}

// Until the server does not know the provisioner any more. `interval` in seconds.
export async function repeat(
	pass: () => Promise<void>,
	interval: number,
	tell: (line: string) => void,
	sleep: (seconds: number) => Promise<unknown>
): Promise<void> {
	let failures = 0;
	for (;;) {
		let wait = interval;
		try {
			await pass();
			if (failures) tell('The server answers again.');
			failures = 0;
		} catch (error) {
			if (error instanceof Removed) return;
			const isServer = error instanceof ApiError;
			if (!isServer && !(error instanceof Unreachable)) throw error;
			// A session which has just ended is no reason to wait longer
			wait = Math.max(
				Math.min(interval * 2 ** failures, MAX_WAIT_S),
				isServer ? Math.min(error.retryAfter ?? 0, 3600) : 0
			);
			failures = Math.min(failures + 1, 10);
			tell(`Next try in ${wait} seconds: ${reasonOf(error)}.`);
		}
		await sleep(wait);
	}
}
