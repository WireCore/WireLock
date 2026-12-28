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
