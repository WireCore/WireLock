import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createOrgKey,
	openOrgKey,
	openTeamKey,
	type KeyPair,
	type Pins,
} from '@wirelock/core';
import { ApiError, Unreachable } from '@wirelock/client';
import type { KeyFile } from '../src/keyfile.ts';
import { Removed, createProvisioner, repeat } from '../src/provision.ts';
import { FakeServer } from './server.ts';

let server: FakeServer;
let file: KeyFile;
let key: KeyPair;
let pins: Pins;
let lines: string[];
let pass: () => Promise<void>;

const start = async () =>
	(pass = await createProvisioner({
		...{ file, pins, fetch: server.fetch },
		savePins: async (next) => {
			server.log.push('pins');
			pins = next;
		},
		tell: (line) => lines.push(line),
	}));

beforeEach(async () => {
	server = await FakeServer.create();
	({ file, key } = await server.provisioner());
	pins = {};
	lines = [];
	await start();
});

const isRefused = () => lines.filter((line) => line.startsWith('Refused'));

describe('a new member of a team', () => {
	it('gets its key, which opens', async () => {
		const ben = await server.person();
		const { team, pair } = await server.addTeam(ben);
		const { id } = server.ask(team, ben);
		await pass();
		expect(server.given).toHaveLength(1);
		const { body } = server.given[0]!;
		expect(server.given[0]!.id).toBe(id);
		expect(body).toMatchObject({
			...{ keyId: 1, teamKeyId: 1, from: key.publicKey },
		});
		const opened = await openTeamKey(
			...([team.id, 1, { type: 'member', id: ben.id }] as const),
			...([body.wrap as string, ben.key, key.publicKey] as const),
			team.key!.publicKey
		);
		expect(opened.publicKey).toBe(pair.publicKey);
		expect(lines).toEqual([
			'Ready: new members of a team get its key.',
			`Gave member ${ben.id} the key of team ${team.id}.`,
		]);
	});

	it('is pinned before anything is sealed to them', async () => {
		const ben = await server.person();
		const { team } = await server.addTeam(ben);
		server.ask(team, ben);
		await pass();
		const { publicKey } = ben.key;
		expect(pins).toHaveProperty(ben.id, { keyId: 1, publicKey });
		const at = (part: string) =>
			server.log.findLastIndex((line) => line.includes(part));
		expect(at('pins')).toBeLessThan(at('/fulfill'));
		expect(at('/fulfill')).toBeGreaterThan(0);
	});

	it('gets it also as the 51st who waits', async () => {
		const people = await Promise.all(
			Array.from({ length: 51 }, () => server.person())
		);
		const { team } = await server.addTeam(...people);
		for (const who of people) server.ask(team, who);
		// Those who come first stay
		const [ann] = people;
		pins = { [ann!.id]: { keyId: 1, publicKey: 'A'.repeat(43) } };
		await start();
		server.answer = (route) =>
			route.endsWith('/fulfill') &&
			!route.includes(server.requests.at(-1)!.id)
				? { status: 500, body: { code: 'IE' } }
				: undefined;
		await pass();
		expect(server.given).toHaveLength(1);
	});

	it('does not wait for one which the server cannot take', async () => {
		const [ben, cat] = [await server.person(), await server.person()];
		const { team } = await server.addTeam(ben, cat);
		const first = server.ask(team, ben);
		server.ask(team, cat);
		server.answer = (route) =>
			route.includes(first.id)
				? { status: 500, body: { code: 'IE' } }
				: undefined;
		await pass();
		expect(server.given).toHaveLength(1);
		server.answer = () => undefined;
		await pass();
		expect(server.given).toHaveLength(2);
	});
});

describe('a key to which nothing can be sealed', () => {
	// The point 1, with the bit which X25519 ignores
	const unusable = `AQ${'A'.repeat(39)}IA`;

	it('of a member is refused by name, never pinned, and holds up nobody', async () => {
		const [ben, cat] = [await server.person(), await server.person()];
		const { team } = await server.addTeam(ben, cat);
		server.ask(team, ben, { keyId: 1, publicKey: unusable });
		server.ask(team, cat);
		await pass();
		await pass();
		expect(server.given).toHaveLength(1);
		expect(Object.keys(pins)).not.toContain(ben.id);
		expect(isRefused()).toEqual([
			`Refused: nothing can be sealed to the key of member ${ben.id}. An owner or admin has to remove them, or they need a new key.`,
		]);
	});

	it('is not taken from a vouch, nor from a team', async () => {
		const [ben, cat] = [await server.person(), await server.person()];
		const { team } = await server.addTeam(ben, cat);
		server.ask(team, ben);
		await pass();
		await server.vouchFor(ben.id, 2, unusable, ben.key);
		const { team: other } = await server.addTeam(ben);
		other.key!.publicKey = unusable;
		server.ask(team, cat);
		await pass();
		expect(server.vouches).toEqual([]);
		expect(server.given).toHaveLength(2);
		expect(JSON.stringify(pins)).not.toContain(unusable);
	});
});

describe('the org key', () => {
	it('is waited for, and told once', async () => {
		const { own } = server;
		server.own = null;
		await pass();
		await pass();
		expect(lines).toEqual([
			'Waiting for the key of the organisation: an owner or admin has to open WireLock.',
		]);
		server.own = own;
		await pass();
		expect(lines.at(-1)).toBe('Ready: new members of a team get its key.');
	});

	it('is sealed again to itself, from itself', async () => {
		await pass();
		expect(server.own!.from).toBe(key.publicKey);
		await openOrgKey(
			...([server.orgId, 1, server.memberId, server.own!.wrap] as const),
			...([key, key.publicKey, server.orgKey.pair.publicKey] as const)
		);
	});

	it('of a hostile server is refused, and nothing given', async () => {
		const ben = await server.person();
		const { team } = await server.addTeam(ben);
		server.ask(team, ben);
		await server.renewOrgKey(null);
		await pass();
		expect(isRefused()).toHaveLength(1);
		expect([server.given, pins]).toEqual([[], {}]);
		expect(server.log.some((line) => line.startsWith('PUT'))).toBe(false);
		// Also once it has taken the right one
		server = await FakeServer.create();
		({ file, key } = await server.provisioner());
		await start();
		await pass();
		await server.renewOrgKey(await createOrgKey());
		const { team: next } = await server.addTeam(ben);
		server.ask(next, ben);
		await pass();
		expect(server.given).toEqual([]);
		expect(isRefused()).toHaveLength(2);
	});

	it('may be a later one, which the one before vouches for', async () => {
		const ben = await server.person();
		const { team } = await server.addTeam(ben);
		await pass();
		await server.renewOrgKey();
		server.ask(team, ben);
		await pass();
		expect(isRefused()).toEqual([]);
		expect(server.given).toHaveLength(1);
		expect(server.vouches).toEqual([]);
		expect(pins.org).toMatchObject({ keyId: 2, confirmed: true });
	});

	it('may be a later one before the first start', async () => {
		await server.renewOrgKey();
		await server.renewOrgKey();
		await pass();
		expect(lines).toEqual(['Ready: new members of a team get its key.']);
		expect(pins.org).toMatchObject({ keyId: 3 });
	});

	it('that does not open is refused', async () => {
		server.own = { ...server.own!, from: (await createOrgKey()).publicKey };
		await pass();
		expect(isRefused()).toHaveLength(1);
	});
});

describe('what a hostile server asks for', () => {
	it('is no key of a member who has another one than before', async () => {
		const ben = await server.person();
		const { team } = await server.addTeam(ben);
		server.ask(team, ben);
		await pass();
		const mallory = await createOrgKey();
		for (const keyId of [1, 2])
			server.ask(team, ben, { keyId, publicKey: mallory.publicKey });
		await pass();
		await pass();
		expect(server.given).toHaveLength(1);
		expect(isRefused()).toEqual([
			`Refused: member ${ben.id} has another key than before. An owner or admin has to give it the key of the team.`,
		]);
	});

	it('is no key which somebody else vouches for', async () => {
		const ben = await server.person();
		const { team } = await server.addTeam(ben);
		server.ask(team, ben);
		await pass();
		const next = await createOrgKey();
		// Of the server, but as from the key before
		await server.vouchFor(ben.id, 2, next.publicKey, next);
		server.vouches[0]!.from = ben.key.publicKey;
		server.ask(team, ben, { keyId: 2, publicKey: next.publicKey });
		await pass();
		expect(server.given).toHaveLength(1);
		expect(isRefused()).toHaveLength(1);
		// Of the old key itself
		await server.vouchFor(ben.id, 2, next.publicKey, ben.key);
		await pass();
		expect(server.given).toHaveLength(2);
	});

	it('is no org key, for an admin it has invented', async () => {
		const eve = await server.person();
		const { team } = await server.addTeam();
		server.ask(team, eve, { kind: 'org_key', orgKeyId: 1 });
		server.ask(team, eve, { kind: 'team_org' });
		server.ask(team, eve, {
			...{ kind: 'vault_org', keyVersion: 1, vaultId: team.id },
		});
		await pass();
		expect([server.given, pins[eve.id]]).toEqual([[], undefined]);
	});

	it('is no key of a team of another organisation', async () => {
		const ben = await server.person();
		const other = await FakeServer.create();
		other.orgId = 'org-2';
		const { team } = await other.addTeam(ben);
		server.ask(team, ben);
		await pass();
		// Also if the server puts it into this one
		server.teams.push(team);
		await pass();
		expect(server.given).toEqual([]);
		expect(isRefused()).toEqual([
			`Refused: the key of team ${team.id} does not open.`,
		]);
		expect(pins[ben.id]).toBeUndefined();
	});

	it('is no stale key, no other one and none for who is not in the team', async () => {
		const [ben, cat] = [await server.person(), await server.person()];
		const { team } = await server.addTeam(ben);
		server.ask(team, cat);
		server.ask(team, ben, { teamKeyId: 2 });
		await pass();
		expect(server.given).toEqual([]);
		server.requests = [];
		server.ask(team, ben);
		team.key!.stale = true;
		await pass();
		expect(server.given).toEqual([]);
	});

	it('is nothing for another organisation or membership', async () => {
		const { orgId } = server;
		server.orgId = 'org-2';
		await pass();
		server.orgId = orgId;
		server.memberId = server.owner.id;
		await pass();
		expect(lines).toEqual(['Waiting: the organisation is suspended.']);
		expect(server.log.some((line) => line.startsWith('PUT'))).toBe(false);
	});
});

describe('a request beside the handing out', () => {
	const failing = {
		'500': () => ({ status: 500, body: { code: 'IE' } }),
		'409': () => ({ status: 409, body: { code: 'O-VER' } }),
		'no answer': () => 'lost' as const,
		'a page of a proxy': () => ({ status: 520, body: 'x' }),
		'another shape': () => ({ status: 200, body: { surprise: true } }),
	};
	it.each(['500', '409', 'no answer', 'a page of a proxy'] as const)(
		'holds up nobody if it fails with %s',
		async (what) => {
			const ben = await server.person();
			const { team } = await server.addTeam(ben);
			await pass();
			await server.renewOrgKey();
			server.answer = (route) =>
				/^(DELETE|PUT) /.test(route) ? failing[what]() : undefined;
			server.ask(team, ben);
			await pass();
			expect(server.given).toHaveLength(1);
			// Tried again
			server.answer = () => undefined;
			await pass();
			expect([server.vouches, server.own!.from]).toEqual([
				[],
				key.publicKey,
			]);
		}
	);

	it.each(['500', 'no answer', 'another shape'] as const)(
		'is also the list of vouches: %s',
		async (what) => {
			const [ben, cat] = [await server.person(), await server.person()];
			const { team } = await server.addTeam(ben, cat);
			server.ask(team, ben);
			await pass();
			// Cat has another key than before, and the vouch for it does not come
			const next = await createOrgKey();
			await server.vouchFor(ben.id, 2, next.publicKey, ben.key);
			server.answer = (route) =>
				route.includes('/vouches') ? failing[what]() : undefined;
			server.ask(team, ben, { keyId: 2, publicKey: next.publicKey });
			server.ask(team, cat);
			await pass();
			expect(server.given).toHaveLength(2);
			expect(isRefused()).toEqual([]);
			server.answer = () => undefined;
			await pass();
			expect(server.given).toHaveLength(3);
		}
	);

	it('gives nothing with an org key nobody could vouch for so far', async () => {
		const ben = await server.person();
		const { team } = await server.addTeam(ben);
		await pass();
		await server.renewOrgKey();
		server.ask(team, ben);
		server.answer = (route) =>
			route.includes('/vouches')
				? { status: 500, body: { code: 'IE' } }
				: undefined;
		await expect(pass()).rejects.toThrow('IE');
		expect([server.given, isRefused()]).toEqual([[], []]);
		server.answer = () => undefined;
		await pass();
		expect(server.given).toHaveLength(1);
	});

	it.each([
		[401, 'A-UA'],
		[429, 'RL'],
		[403, 'K-PR'],
	])('ends the pass with %s', async (status, code) => {
		const ben = await server.person();
		const { team } = await server.addTeam(ben);
		await pass();
		await server.vouchFor(ben.id, 2, key.publicKey, key);
		await server.giveOrgKey();
		server.ask(team, ben);
		for (const route of ['GET /api/v1/orgs/org-1/vouches', '/fulfill']) {
			server.answer = (now) =>
				now.includes(route) ? { status, body: { code } } : undefined;
			await expect(pass()).rejects.toThrow(code);
			expect(server.given).toEqual([]);
		}
	});

	it('ends the pass if the server is gone', async () => {
		const people = await Promise.all(
			Array.from({ length: 9 }, () => server.person())
		);
		const { team } = await server.addTeam(...people);
		for (const who of people) server.ask(team, who);
		server.answer = (route) =>
			route.endsWith('/fulfill') ? 'lost' : undefined;
		await expect(pass()).rejects.toThrow(Unreachable);
		const tries = server.log.filter((line) => line.endsWith('/fulfill'));
		expect(tries).toHaveLength(3);
	});

	it.each([
		['no answer', 'lost' as const],
		['401', { status: 401, body: { code: 'A-UA' } }],
		['429', { status: 429, body: { code: 'RL' } }],
		['K-PR', { status: 403, body: { code: 'K-PR' } }],
	])('holds up nobody if clearing up gets %s', async (_, answer) => {
		const [ben, cat] = [await server.person(), await server.person()];
		const { team } = await server.addTeam(ben, cat);
		server.ask(team, ben);
		await pass();
		const { publicKey } = ben.key;
		for (let n = 0; n < 3; n++)
			await server.vouchFor(ben.id, 1, publicKey, ben.key);
		await server.giveOrgKey();
		server.answer = (route) =>
			/^(DELETE|PUT) /.test(route) ? answer : undefined;
		server.ask(team, cat);
		server.log = [];
		await pass();
		expect(server.given).toHaveLength(2);
		// One is enough to know
		const tries = server.log.filter((line) => /^(DELETE|PUT) /.test(line));
		expect(tries).toHaveLength(1);
		await pass();
		const about = lines.filter((line) => line.startsWith('Not cleared up'));
		expect(about).toHaveLength(1);
		server.answer = () => undefined;
		await pass();
		expect([server.vouches, server.own!.from]).toEqual([[], key.publicKey]);
	});

	it.each([
		['no answer', 3, 'lost' as const],
		['429', 1, { status: 429, body: { code: 'RL' } }],
	])(
		'holds up nobody for good if the first ones get %s',
		async (_, dead, answer) => {
			const people = await Promise.all(
				Array.from({ length: 60 }, () => server.person())
			);
			const { team } = await server.addTeam(...people);
			const asked = people.map((who) => server.ask(team, who).id);
			const isDead = (route: string) =>
				asked.slice(0, dead).some((id) => route.includes(`/${id}/`));
			server.answer = (route) => (isDead(route) ? answer : undefined);
			await pass().catch(() => {});
			await pass().catch(() => {});
			const given = () => server.given.map(({ id }) => id);
			expect(given()).toEqual(asked.slice(dead));
			// They come again, and get theirs once it works
			server.answer = () => undefined;
			await pass();
			await pass();
			expect(new Set(given())).toEqual(new Set(asked));
			expect(given()).toHaveLength(asked.length);
		}
	);

	it('goes round once in a pass', async () => {
		const people = await Promise.all(
			Array.from({ length: 4 }, () => server.person())
		);
		const { team } = await server.addTeam(...people);
		const [a, b, c, d] = people.map((who) => server.ask(team, who).id);
		const refuse = (id: string, status: number) => {
			server.answer = (route) =>
				route.includes(`/${id}/`)
					? { status, body: { code: 'NO' } }
					: undefined;
		};
		const count = (part: string) =>
			server.log.filter((line) => line.includes(part)).length;
		refuse(b!, 429);
		await expect(pass()).rejects.toThrow('NO');
		refuse(c!, 409);
		server.log = [];
		await pass();
		expect(server.given.map(({ id }) => id)).toEqual([a, d, b]);
		expect(count(`/${c}/`)).toBe(1);
		// After a whole round the next one begins with the first again
		server.log = [];
		await pass();
		expect(count('?after=')).toBe(0);
		expect(count(`/${c}/`)).toBe(1);
	});

	it('costs four requests if the server goes and does not come back', async () => {
		const [ben, ...others] = await Promise.all(
			Array.from({ length: 5 }, () => server.person())
		);
		const { team } = await server.addTeam(ben!, ...others);
		await pass();
		await server.vouchFor(ben!.id, 1, ben!.key.publicKey, ben!.key);
		await server.giveOrgKey();
		for (const who of [ben!, ...others]) server.ask(team, who);
		server.log = [];
		server.answer = (route) =>
			/sync$|key-requests$/.test(route) ? undefined : 'lost';
		await expect(pass()).rejects.toThrow(Unreachable);
		const lost = server.log.filter((line) =>
			/vouches|^PUT|fulfill$/.test(line)
		);
		// The list of vouches, and three that wait
		expect(lost).toHaveLength(4);
		expect(lost.filter((line) => line.endsWith('/fulfill'))).toHaveLength(
			3
		);
	});

	it('is told once if it is the list of vouches', async () => {
		const ben = await server.person();
		await server.addTeam(ben);
		await pass();
		await server.vouchFor(ben.id, 2, key.publicKey, key);
		server.answer = (route) =>
			route.includes('/vouches')
				? { status: 500, body: { code: 'IE' } }
				: undefined;
		await pass();
		await pass();
		expect(lines).toEqual([
			'Ready: new members of a team get its key.',
			'Not read: who vouches for the new keys of others. The server refuses with IE (500). It is tried again.',
		]);
	});

	it('is told once if the server keeps refusing it', async () => {
		const ben = await server.person();
		const { team } = await server.addTeam(ben);
		server.ask(team, ben);
		server.answer = (route) =>
			route.endsWith('/fulfill')
				? { status: 409, body: { code: 'T-VER' } }
				: undefined;
		await pass();
		await pass();
		expect(lines).toEqual([
			'Ready: new members of a team get its key.',
			`Not given: the key of team ${team.id} to member ${ben.id}. The server refuses with T-VER (409). It is tried again.`,
		]);
	});
});

describe('the key of a team', () => {
	const swap = async (keyId: number) => {
		const ben = await server.person();
		const { team } = await server.addTeam(ben);
		server.ask(team, ben);
		await pass();
		const cat = await server.person();
		team.members.push(cat.id);
		await server.swapTeamKey(team, keyId);
		server.ask(team, cat, { teamKeyId: keyId });
		await pass();
		await pass();
		return { team, cat };
	};

	it.each([
		['another one under the same number', 2],
		['one from before', 1],
	])('is refused and told once: %s', async (_, keyId) => {
		server.firstTeamKey = 2;
		const { team } = await swap(keyId);
		expect(server.given).toHaveLength(1);
		expect(isRefused()).toEqual([
			`Refused: the server names another key for team ${team.id} than before. What to do is in docs/provisioner.md.`,
		]);
	});

	it('is pinned before anybody asks for it', async () => {
		const ben = await server.person();
		const { team } = await server.addTeam(ben);
		await pass();
		await server.swapTeamKey(team, 1);
		server.ask(team, ben);
		await pass();
		expect(server.given).toEqual([]);
		expect(isRefused()).toHaveLength(1);
	});

	it('may be a renewed one', async () => {
		await swap(2);
		expect(server.given).toHaveLength(2);
		expect(isRefused()).toEqual([]);
	});

	it('is read also by a list of pins from before', async () => {
		const { keyId, pair } = server.orgKey;
		pins = { org: { keyId, publicKey: pair.publicKey, confirmed: true } };
		await start();
		const ben = await server.person();
		const { team } = await server.addTeam(ben);
		server.ask(team, ben);
		await pass();
		expect(server.given).toHaveLength(1);
		expect(pins).toHaveProperty([`team:${team.id}`, 'keyId'], 1);
	});
});

describe('what has another form', () => {
	it.each(['id of a team', 'id of a request', 'challenge', 'token'])(
		'is no answer, and forges no line: %s',
		async (what) => {
			const ben = await server.person();
			const { team } = await server.addTeam(ben);
			const request = server.ask(team, ben);
			const bad = 'x\nReady: \u001b[2J';
			if (what === 'id of a team') team.id = bad;
			if (what === 'id of a request') request.id = bad;
			server.answer = (route) =>
				what === 'token' && route.endsWith('/session')
					? { status: 201, body: { token: bad } }
					: what === 'challenge' && route.endsWith('/challenge')
						? {
								status: 201,
								body: {
									...{ id: 'x', nonce: 'x' },
									serverPublicKey: 'A'.repeat(43),
								},
							}
						: undefined;
			await expect(pass()).rejects.toMatchObject({ code: 'invalid' });
			expect(server.given).toEqual([]);
			expect(lines.join()).not.toContain('\u001b');
		}
	);
});

describe('the session', () => {
	it('is used again, and renewed before it ends', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const sessions = () =>
				server.log.filter((line) => line.endsWith('/session')).length;
			await pass();
			await pass();
			expect(sessions()).toBe(1);
			vi.setSystemTime(Date.now() + 9 * 60_000);
			await pass();
			expect(sessions()).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it('that has ended is replaced by the next pass', async () => {
		await pass();
		server.session = null;
		await expect(pass()).rejects.toThrow(ApiError);
		await pass();
	});

	it('of a provisioner that was removed ends it', async () => {
		server.token = null;
		await expect(pass()).rejects.toThrow(Removed);
	});
});

describe('repeat', () => {
	const run = async (...outcomes: (Error | null)[]) => {
		const waits: number[] = [];
		const queue = [...outcomes, new Removed()];
		await repeat(
			async () => {
				const next = queue.shift();
				if (next) throw next;
			},
			10,
			(line) => lines.push(line),
			async (seconds) => waits.push(seconds)
		);
		return waits;
	};

	it('goes on after errors, and waits longer each time', async () => {
		const lost = new Unreachable();
		expect(
			await run(null, lost, lost, new ApiError('IE', 500), null, null)
		).toEqual([10, 10, 20, 40, 10, 10]);
		expect(lines).toEqual([
			'Next try in 10 seconds: the server does not answer.',
			'Next try in 20 seconds: the server does not answer.',
			'Next try in 40 seconds: the server refuses with IE (500).',
			'The server answers again.',
		]);
		const many = Array.from({ length: 20 }, () => lost);
		expect((await run(...many)).at(-1)).toBe(300);
	});

	it('waits as long as the server says', async () => {
		expect(await run(new ApiError('RL', 429, 33))).toEqual([33]);
	});

	it('does not print what a hostile server names as its code', async () => {
		await run(new ApiError('a secret\nline', 500));
		expect(lines).toEqual([
			'Next try in 10 seconds: the server refuses with an unknown code (500).',
		]);
	});

	it('ends with an error of its own', async () => {
		await expect(run(new TypeError('x'))).rejects.toThrow(TypeError);
	});
});
