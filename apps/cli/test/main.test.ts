import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, chmod } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	fingerprint,
	importUserKey,
	provisionerTag,
	readAccess,
} from '@wirelock/core';
import { readKeyFile } from '../src/keyfile.ts';
import { FakeServer } from './server.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

let fake: FakeServer;
let http: Server;
let origin: string;
let folder: string;
let path: string;
let started: { child: ChildProcess; code: Promise<number | null> }[] = [];
beforeEach(async () => {
	fake = await FakeServer.create();
	http = createServer((request, response) => {
		void (async () => {
			const { method, url, headers } = request;
			const body = headers['content-type']
				? ((await json(request)) as Record<string, unknown>)
				: undefined;
			const answer = fake.handle(
				...([`${method} ${url}`, body] as const),
				headers.authorization ?? null
			);
			if (answer === 'lost') return void request.socket.destroy();
			response.writeHead(answer.status, answer.headers);
			response.end(
				answer.body === undefined ? '' : JSON.stringify(answer.body)
			);
		})();
	});
	await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
	origin = `http://localhost:${(http.address() as AddressInfo).port}`;
	folder = await mkdtemp(join(tmpdir(), 'wirelock-'));
	path = join(folder, 'key.json');
});
afterEach(async () => {
	// A failed test leaves them running.
	for (const { child, code } of started) {
		child.kill('SIGKILL');
		await code;
	}
	started = [];
	http.closeAllConnections();
	http.close();
	await rm(folder, { recursive: true });
});

function start(args: string[], input = '') {
	const child = spawn(process.execPath, [MAIN, ...args]);
	child.stdin.end(input);
	const found = { output: '' };
	for (const stream of [child.stdout, child.stderr])
		stream.on('data', (data: Buffer) => (found.output += data.toString()));
	const code = new Promise<number | null>((done) => child.on('close', done));
	started.push({ child, code });
	return { child, code, found };
}
async function run(args: string[], input?: string) {
	const { code, found } = start(args, input);
	return { code: await code, output: found.output };
}
const init = (access: string, server = origin) =>
	run(['provision', 'init', '--server', server, '--key-file', path], access);
const provision = ['provision', '--key-file', '', '--interval', '1'];
const running = () => {
	provision[2] = path;
	return start(provision);
};

describe('init', () => {
	it('sets the provisioner up, and tells the fingerprint only', async () => {
		const text = await fake.accessText();
		const { code, output } = await init(`${text}\n`);
		expect([code, output]).toEqual([0, expect.any(String)]);
		const file = await readKeyFile(path);
		const key = await importUserKey(file.privateKey, file.publicKey);
		expect(output).toContain(await fingerprint(key.publicKey));
		const { secret, orgKeyHash } = await readAccess(text);
		const [setup] = fake.setups;
		expect(setup).toMatchObject({
			newToken: file.token,
			key: { publicKey: key.publicKey },
			tag: await provisionerTag(
				...([secret, fake.orgId, fake.memberId] as const),
				key.publicKey
			),
		});
		// The server gets neither the secret nor the hash
		expect(JSON.stringify(setup)).not.toContain(secret);
		expect(JSON.stringify(setup)).not.toContain(orgKeyHash);
		const values = [secret, text, file.token, file.privateKey, orgKeyHash];
		for (const value of values) expect(output).not.toContain(value);
	});

	it('takes only a whole access', async () => {
		const text = await fake.accessText();
		for (const wrong of ['', 'x', text.slice(0, -1), text.slice(4)])
			expect((await init(wrong)).code).toBe(1);
		expect(fake.log).toEqual([]);
		expect(await readdir(folder)).toEqual([]);
	});

	it.each([
		'http://lock.example.com',
		'ftp://localhost',
		'https://lock.example.com/path',
		'https://ann:secret@lock.example.com',
		'nothing',
	])('goes to no address like %s', async (server) => {
		const { code, output } = await init(await fake.accessText(), server);
		expect(code).toBe(1);
		expect(output).not.toContain(server);
	});

	it('leaves nothing behind if the access is refused', async () => {
		const text = await fake.accessText();
		fake.access = '';
		const { code, output } = await init(text);
		expect([code, output]).toEqual([1, expect.stringMatching(/24 hours/)]);
		// Somebody else can have used it
		expect(output).toContain('remove the provisioner');
		expect(await readdir(folder)).toEqual([]);
	});

	it('overwrites no key file, and leaves the access unused', async () => {
		const text = await fake.accessText();
		await init(text);
		const before = await readFile(path, 'utf8');
		fake.log = [];
		expect((await init(text)).code).toBe(2);
		expect(await readFile(path, 'utf8')).toBe(before);
		expect(fake.log).toEqual([]);
	});

	it('finds out whether a lost answer was a yes', async () => {
		const handle = fake.handle.bind(fake);
		fake.handle = (route, body, bearer) => {
			const answer = handle(route, body, bearer);
			return route.endsWith('/setup') ? 'lost' : answer;
		};
		expect((await init(await fake.accessText())).code).toBe(0);
	});

	const kept = ['key.json', 'key.json.pins'];
	it.each([
		['no answer', 'lost', 'lost'],
		['no answer, then 500', 'lost', 500],
		['no answer, then PV-IV', 'lost', 'PV-IV'],
		['500', 500, 'lost'],
		['500 with a code', 'IE', 'lost'],
		['a page of a proxy', 520, 520],
		['403 of a proxy', 403, 500],
	])(
		'keeps the key if the access may have been used: %s',
		async (_, first, then) => {
			const handle = fake.handle.bind(fake);
			const say = (what: string | number) =>
				what === 'lost'
					? ('lost' as const)
					: typeof what === 'string'
						? {
								status: what === 'IE' ? 500 : 403,
								body: { code: what },
							}
						: { status: what, body: 'x' };
			fake.handle = (route, ...rest) => {
				if (!route.endsWith('/setup')) return say(then);
				handle(route, ...rest);
				return say(first);
			};
			const { code, output } = await init(await fake.accessText());
			expect(code).toBe(1);
			expect(output).toContain('may have used the access');
			expect(output).toContain('code 3');
			expect(await readdir(folder)).toEqual(kept);
			// It is the one which the server has
			fake.handle = handle;
			expect((await readKeyFile(path)).token).toBe(fake.token);
		}
	);

	it.each([
		[403, 'PV-IV', 'Then make a new access'],
		[400, 'V-IP', 'refuses the setup (400)'],
		[429, 'RL', 'Try again later with the same access'],
	])('takes %s %s for a no', async (status, code, text) => {
		fake.answer = () => ({ status, body: { code } });
		const found = await init(await fake.accessText());
		expect(found.code).toBe(1);
		expect(found.output).toContain(text);
		expect(await readdir(folder)).toEqual([]);
	});
});

describe('provision', () => {
	it('gives a key, goes on without the server and ends with SIGTERM', async () => {
		await init(await fake.accessText());
		await fake.giveOrgKey();
		const ben = await fake.person();
		const { team } = await fake.addTeam(ben);
		fake.answer = (route) =>
			route.endsWith('/session') && fake.log.length < 2
				? 'lost'
				: undefined;
		fake.log = [];
		fake.ask(team, ben);
		const { child, code, found } = running();
		await vi.waitFor(() => expect(fake.given).toHaveLength(1), 10_000);
		child.kill('SIGTERM');
		expect(await code).toBe(0);
		expect(found.output).toContain('the server does not answer');
		const file = await readKeyFile(path);
		const secrets = [file.token, file.privateKey, fake.session!];
		for (const text of [...secrets, 'Acme', 'Sales', ben.key.publicKey])
			expect(found.output).not.toContain(text);
	});

	it('ends with 3 once it was removed', async () => {
		await init(await fake.accessText());
		fake.token = null;
		expect(await running().code).toBe(3);
	});

	it('ends with 2 for a bad key file', async () => {
		expect(await running().code).toBe(2);
		await init(await fake.accessText());
		await chmod(path, 0o640);
		const { code, found } = running();
		expect(await code).toBe(2);
		expect(found.output).toContain('chmod 600');
	});

	it.each([
		[],
		['provision'],
		['provision', '--key-file', 'x', '--interval', '0'],
		['provision', 'init', '--key-file', 'x'],
		['provision', '--key-file', 'x', '--server', 'https://a.example'],
		['other', '--key-file', 'x'],
		['provision', '--key-file', 'x', '--secret', 'y'],
	])('knows no other arguments: %s', async (...args) => {
		const { code, output } = await run(args);
		expect([code, output.slice(0, 6)]).toEqual([1, 'Usage:']);
	});
});
