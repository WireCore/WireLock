// The part of the server which a provisioner sees, with one organisation. The keys and
// envelopes are real ones, and a test can let it lie in every field.
import {
	createOrgKey,
	createTeamKey,
	hashOrgKey,
	createAccess,
	exportUserKey,
	randomId,
	toBase64Url,
	vouch,
	wrapOrgKey,
	wrapTeamKey,
	type KeyPair,
} from '@wirelock/core';
import type { KeyRequest, OrgDto, TeamDto, VouchDto } from '@wirelock/client';
import type { KeyFile } from '../src/keyfile.ts';

export const ORIGIN = 'http://localhost:8100';
export const secretOf = () =>
	toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

export interface Answer {
	status: number;
	body?: unknown;
	headers?: Record<string, string>;
}
interface Person {
	id: string;
	key: KeyPair;
	keyId: number;
}

export class FakeServer {
	orgId = 'org-1';
	memberId = randomId();
	// Of the access, and of the setup
	access = secretOf();
	token: string | null = null;
	publicKey = '';
	setups: Record<string, unknown>[] = [];
	session: string | null = null;
	isProven = true;
	orgKey!: { keyId: number; pair: KeyPair };
	owner!: Person;
	own: { from: string; wrap: string } | null = null;
	// Of its own key; only the form counts
	wrap = '';
	teams: TeamDto[] = [];
	requests: KeyRequest[] = [];
	// Also of the ones that are gone: the server goes by the id, not by the place
	private order: string[] = [];
	vouches: VouchDto[] = [];
	given: { id: string; body: Record<string, unknown> }[] = [];
	// `METHOD path` of each request
	log: string[] = [];
	// Before anything else
	answer: (route: string) => Answer | 'lost' | undefined = () => undefined;

	static async create() {
		const server = new FakeServer();
		server.orgKey = { keyId: 1, pair: await createOrgKey() };
		server.owner = await server.person();
		return server;
	}

	person = async (): Promise<Person> => ({
		...{ id: randomId(), keyId: 1, key: await createOrgKey() },
	});

	accessText = async () =>
		(
			await createAccess(
				{
					...{ orgId: this.orgId, memberId: this.memberId },
					token: this.access,
				},
				this.orgKey.pair.publicKey
			)
		).text;

	// As after `init`, with the org key
	async provisioner(): Promise<{ file: KeyFile; key: KeyPair }> {
		const key = await createOrgKey();
		this.publicKey = key.publicKey;
		this.token = secretOf();
		await this.giveOrgKey();
		return {
			key,
			file: {
				...{ server: ORIGIN, orgId: this.orgId },
				...{ memberId: this.memberId, token: this.token },
				publicKey: key.publicKey,
				privateKey: await exportUserKey(key),
				orgKeyHash: await hashOrgKey(
					this.orgId,
					this.orgKey.pair.publicKey
				),
			},
		};
	}

	async giveOrgKey() {
		const { keyId, pair } = this.orgKey;
		const { key } = this.owner;
		const wrap = await wrapOrgKey(
			...([this.orgId, keyId, this.memberId, pair, key] as const),
			this.publicKey
		);
		this.own = { from: key.publicKey, wrap };
		this.wrap ||= wrap;
	}

	// Another org key, `by`: the one that vouches for it
	async renewOrgKey(by: KeyPair | null = this.orgKey.pair) {
		const { keyId } = this.orgKey;
		this.orgKey = { keyId: keyId + 1, pair: await createOrgKey() };
		await this.giveOrgKey();
		for (const team of this.teams) await this.sealTeam(team);
		const { publicKey } = this.orgKey.pair;
		if (by) await this.vouchFor('org', keyId + 1, publicKey, by);
	}

	async vouchFor(
		subject: string,
		keyId: number,
		publicKey: string,
		by: KeyPair
	) {
		const to = { memberId: this.memberId, publicKey: this.publicKey };
		const id = randomId();
		const sealed = await vouch(
			...([this.orgId, subject, keyId, publicKey, by, to] as const)
		);
		this.vouches.push({
			...{ id, subject, keyId, from: by.publicKey, wrap: sealed },
		});
	}

	private pairs = new Map<string, KeyPair>();
	private async sealTeam(team: TeamDto) {
		const { key } = this.owner;
		team.org = {
			from: key.publicKey,
			wrap: await wrapTeamKey(
				...([team.id, team.key!.keyId] as const),
				{ type: 'org', id: this.orgId },
				...([this.pairs.get(team.id)!, key] as const),
				this.orgKey.pair.publicKey
			),
		};
	}

	// Another key for a team, made by the server and sealed by a key which nobody has
	async swapTeamKey(team: TeamDto, keyId: number) {
		const [pair, nobody] = [await createTeamKey(), await createOrgKey()];
		team.key = { keyId, publicKey: pair.publicKey, stale: false };
		team.org = {
			from: nobody.publicKey,
			wrap: await wrapTeamKey(
				...([team.id, keyId] as const),
				{ type: 'org', id: this.orgId },
				...([pair, nobody, this.orgKey.pair.publicKey] as const)
			),
		};
	}

	firstTeamKey = 1;
	async addTeam(...members: Person[]) {
		const pair = await createTeamKey();
		const team: TeamDto = {
			...{ id: randomId(), name: 'Sales', own: null, org: null },
			members: members.map(({ id }) => id),
			key: {
				...{ keyId: this.firstTeamKey, stale: false },
				publicKey: pair.publicKey,
			},
		};
		this.pairs.set(team.id, pair);
		await this.sealTeam(team);
		this.teams.push(team);
		return { team, pair };
	}

	ask(team: TeamDto, who: Person, over: object = {}) {
		const request = {
			...{ id: randomId(), kind: 'team_key', teamId: team.id },
			...{ memberId: who.id, keyId: who.keyId },
			...{ publicKey: who.key.publicKey },
			...{ teamKeyId: team.key!.keyId, ...over },
		} as KeyRequest;
		this.requests.push(request);
		this.order.push(request.id);
		return request;
	}

	private org(): OrgDto {
		const { keyId, pair } = this.orgKey;
		return {
			...{ id: this.orgId, name: 'Acme GmbH', role: 'member' },
			...{ memberId: this.memberId, resting: false, nextKeyId: 2 },
			key: {
				...{ keyId: 1, publicKey: this.publicKey, stale: false },
				wrap: this.wrap,
			},
			pinsRevision: 0,
			orgKey: {
				...{ keyId, publicKey: pair.publicKey, stale: false },
				own: this.own,
			},
			adminsSeeAll: true,
			...(this.teams.length > 0 && {
				teamsRevision: 'x',
				teams: this.teams,
			}),
			requests: this.requests.length,
			...(this.vouches.length > 0 && { vouches: this.vouches.length }),
		};
	}

	handle(
		route: string,
		body: Record<string, unknown> | undefined,
		bearer: string | null
	): Answer | 'lost' {
		this.log.push(route);
		const planned = this.answer(route);
		if (planned) return planned;
		const refuse = (status: number, code: string) => ({
			...{ status, body: { code } },
		});
		if (route === 'POST /api/v1/service/setup') {
			if (body!.token !== this.access) return refuse(403, 'PV-IV');
			this.access = '';
			this.setups.push(body!);
			this.token = body!.newToken as string;
			const key = body!.key as { publicKey: string; wrap: string };
			({ publicKey: this.publicKey, wrap: this.wrap } = key);
			return { status: 204 };
		}
		if (route === 'POST /api/v1/service/session') {
			if (!this.token || body!.token !== this.token)
				return refuse(403, 'PV-IV');
			this.session = secretOf();
			return { status: 201, body: { token: this.session } };
		}
		if (!this.session || bearer !== `Bearer ${this.session}`)
			return refuse(401, 'A-UA');
		if (route === 'POST /api/v1/keys/me/proof/challenge')
			return {
				status: 201,
				body: {
					...{ id: 'challenge', nonce: secretOf() },
					serverPublicKey: this.owner.key.publicKey,
				},
			};
		if (route === 'POST /api/v1/keys/me/proof') return { status: 204 };
		if (route === 'POST /api/v1/sync')
			return {
				status: 200,
				body: {
					...{ vaults: [], deletedVaults: [], unknownVaults: [] },
					...{ orgs: [this.org()], more: false },
				},
			};
		const inOrg = `/api/v1/orgs/${this.orgId}`;
		if (route === `GET ${inOrg}/vouches`)
			return { status: 200, body: this.vouches };
		if (route.startsWith(`DELETE ${inOrg}/vouches/`)) {
			const id = route.split('/').at(-1);
			this.vouches = this.vouches.filter((v) => v.id !== id);
			return { status: 204 };
		}
		if (route === `PUT ${inOrg}/keys/mine`) {
			const { from, wrap } = body as { from: string; wrap: string };
			this.own = { from, wrap };
			return { status: 204 };
		}
		if (route.startsWith(`GET ${inOrg}/key-requests`)) {
			const after = this.order.indexOf(route.split('?after=')[1] ?? '');
			const rest = this.requests.filter(
				({ id }) => after < 0 || this.order.indexOf(id) > after
			);
			return { status: 200, body: rest.slice(0, 50) };
		}
		if (route.endsWith('/fulfill')) {
			const id = route.split('/').at(-2)!;
			this.given.push({ id, body: body! });
			this.requests = this.requests.filter((r) => r.id !== id);
			return { status: 204 };
		}
		throw new Error(`not in the fake server: ${route}`);
	}

	fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const { pathname, search } = new URL(url);
		const answer = this.handle(
			`${init.method} ${pathname}${search}`,
			init.body
				? (JSON.parse(init.body as string) as Record<string, unknown>)
				: undefined,
			new Headers(init.headers).get('authorization')
		);
		if (answer === 'lost') throw new TypeError('fetch failed');
		const { status, body, headers } = answer;
		return new Response(body === undefined ? null : JSON.stringify(body), {
			...{ status, headers },
		});
	};
}
