// The server of `playwright.config.ts`, as the browsers of a test reach it
import { expect, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import {
	createServer,
	request,
	type IncomingMessage,
	type Server,
} from 'node:http';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { text as readAll } from 'node:stream/consumers';
import { promisify } from 'node:util';
import { createApi, type MemberDto, type Right } from '@wirelock/client';
import {
	createAccount,
	createSharedVault,
	createTeamKey,
	createVault,
	fingerprint,
	openMembershipKey,
	openPins,
	openVaultKey,
	proofTag,
	proveGrant,
	randomId,
	sealItem,
	sealPins,
	wrapTeamKey,
	wrapVaultKey,
	type ItemContent,
	type UserKey,
} from '@wirelock/core';
import { PASSWORD } from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const PORT = 8100;
// The other server: with invitations and mails
export const MAIL_PORT = 8104;
export const LOGIN_PASSWORD = 'the login password';
// Of the account which `first.setup.ts` makes
export const ADMIN = 'admin@example.com';
const byte = () => Math.floor(Math.random() * 254) + 1;

// Stands between the browsers and the server: with an address of its own, as the
// limits of the server count by address, and it can be cut
export class Line {
	readonly origin: string;
	private isCut = false;
	// The server does what is asked, but its answer does not arrive
	losesAnswer?: RegExp;
	// The connection ends with this request, which does not arrive
	cutsAt?: { path: RegExp; count: number };
	private held?: { path: RegExp; released: Promise<void> };
	// These requests do not arrive
	refuses?: RegExp;
	// What was asked for
	readonly paths: string[] = [];
	// Of a hostile server: what arrives instead of its answers in JSON
	rewrites?: (path: string, answer: unknown) => unknown;
	// What was sent, while there is `rewrites`
	readonly bodies: string[] = [];

	private constructor(private readonly server: Server) {
		const { port } = server.address() as AddressInfo;
		this.origin = `http://localhost:${port}`;
	}

	static async open(to = PORT): Promise<Line> {
		const address = `10.${byte()}.${byte()}.${byte()}`;
		const server = createServer((incoming, answer) => {
			const { method, url: path, headers } = incoming;
			if (line.cutsAt?.path.test(path!) && --line.cutsAt.count === 0)
				line.cut();
			if (line.isCut || line.refuses?.test(path!)) {
				incoming.socket.destroy();
				return;
			}
			line.paths.push(path!);
			const { rewrites } = line;
			if (rewrites) {
				delete headers['accept-encoding'];
				void readAll(incoming).then(
					(body) => line.bodies.push(body),
					() => {}
				);
			}
			const outgoing = request(
				{
					host: '127.0.0.1',
					port: to,
					method,
					path,
					headers: { ...headers, 'x-forwarded-for': address },
				},
				(response) => void hand(response)
			);
			async function hand(response: IncomingMessage) {
				if (line.held?.path.test(path!)) await line.held.released;
				if (line.losesAnswer?.test(path!)) {
					incoming.socket.destroy();
					return;
				}
				const type = response.headers['content-type'];
				if (rewrites && type?.includes('json')) {
					const real: unknown = JSON.parse(await readAll(response));
					const body = JSON.stringify(rewrites(path!, real));
					const length = String(Buffer.byteLength(body));
					answer.writeHead(response.statusCode!, {
						...response.headers,
						'content-length': length,
					});
					answer.end(body);
					return;
				}
				answer.writeHead(response.statusCode!, response.headers);
				response.pipe(answer);
			}
			outgoing.on('error', () => incoming.socket.destroy());
			incoming.pipe(outgoing);
		});
		await new Promise<void>((done) =>
			server.listen(0, '127.0.0.1', () => done())
		);
		const line = new Line(server);
		return line;
	}

	// Keeps the answers back until the returned function is called
	hold(path: RegExp): () => void {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.held = { path, released: promise };
		return resolve;
	}

	cut() {
		this.isCut = true;
		this.server.closeAllConnections();
	}

	mend() {
		this.isCut = false;
	}

	close() {
		this.server.closeAllConnections();
		this.server.close();
	}
}

// An account of the server with one vault, made by a device which is not here
export class ServerAccount {
	private constructor(
		readonly line: Line,
		readonly email: string,
		readonly accountId: string,
		readonly vaultId: string,
		readonly userKey: UserKey,
		private readonly vaultKey: CryptoKey,
		private readonly token: string
	) {}

	static async create(
		email = `${crypto.randomUUID()}@example.com`
	): Promise<ServerAccount> {
		const line = await Line.open();
		const token = await signIn(line.origin, 'sign-up', email);
		const { id, record, userKey } = await createAccount(PASSWORD);
		// Its recovery key has been written down
		const seen = { ...record };
		delete seen.pending;
		const vault = await createVault(id, userKey, 'Privat');
		const answer = await fetch(`${line.origin}/api/v1/keys/me`, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${token}`,
				'content-type': 'application/json',
			},
			body: JSON.stringify({
				accountId: id,
				record: seen,
				vaults: [
					{
						id: vault.id,
						key: vault.record.key,
						name: vault.record.name,
					},
				],
			}),
		});
		expect(answer.ok).toBe(true);
		return new ServerAccount(
			line,
			email,
			id,
			vault.id,
			userKey,
			vault.key,
			token
		);
	}

	signIn = () => signIn(this.line.origin, 'sign-in', this.email);

	api = () => createApi(this.line.origin, async () => this.token);

	// A request as another device of this account
	async ask(method: string, path: string, body?: object): Promise<unknown> {
		const answer = await fetch(`${this.line.origin}/api/v1/${path}`, {
			method,
			headers: {
				authorization: `Bearer ${this.token}`,
				...(body && { 'content-type': 'application/json' }),
			},
			body: body && JSON.stringify(body),
		});
		const text = await answer.text();
		expect(answer.ok, `${method} ${path}: ${text}`).toBe(true);
		return text ? (JSON.parse(text) as unknown) : undefined;
	}

	async org(id: string) {
		const { accountId } = this;
		const known = { accountId, keys: 0, vaults: {} };
		const { orgs = [] } = await this.api().sync(known);
		return orgs.find((org) => org.id === id)!;
	}

	// As after the sign-in on a device without a vault, which `server-setup.spec.ts`
	// goes through
	async connect(page: Page): Promise<void> {
		await this.useToken(page, await this.signIn());
		await page.evaluate(() =>
			chrome.storage.local.set({ savingMethod: 'server' })
		);
		await page.reload();
		await page.getByLabel('Master-Passwort').fill(PASSWORD);
		await page.getByRole('button', { name: 'Entsperren' }).click();
		await expect(
			page.getByRole('button', { name: 'Sperren' })
		).toBeVisible();
	}

	async useToken(page: Page, token: string): Promise<void> {
		const { email } = this;
		const { origin } = this.line;
		await page.evaluate(
			(login) => chrome.storage.local.set({ 'srv:session': login }),
			{ origin, email, token }
		);
	}

	// Another device deletes the vaults there
	async erase(): Promise<void> {
		const answer = await fetch(`${this.line.origin}/api/v1/keys/me`, {
			method: 'DELETE',
			headers: { authorization: `Bearer ${this.token}` },
		});
		expect(answer.ok).toBe(true);
	}

	// Makes empty vaults as another device
	async addVaults(count: number): Promise<void> {
		const api = createApi(this.line.origin, async () => this.token);
		const changes = await Promise.all(
			Array.from({ length: count }, async (_, n) => {
				const { id, record } = await createVault(
					this.accountId,
					this.userKey,
					`Tresor ${n}`
				);
				const { key, name } = record;
				return { kind: 'vault' as const, id, revision: 0, key, name };
			})
		);
		const results = await api.changes({ epochs: {}, changes });
		expect(results.every(({ ok }) => ok)).toBe(true);
	}

	// Writes new entries as another device
	async add(contents: ItemContent[], ids: string[] = []): Promise<void> {
		const api = createApi(this.line.origin, async () => this.token);
		const { accountId, vaultId } = this;
		const { vaults } = await api.sync({ accountId, keys: 0, vaults: {} });
		const epochs = { [vaultId]: vaults[0].epoch };
		for (let i = 0; i < contents.length; i += 200) {
			const changes = await Promise.all(
				contents.slice(i, i + 200).map(async (content, n) => {
					const id = ids.at(i + n) ?? randomId();
					const { k, d } = await sealItem(
						vaultId,
						this.vaultKey,
						id,
						content
					);
					return {
						kind: 'item' as const,
						id,
						revision: 0,
						v: vaultId,
						k,
						d,
						t: null,
					};
				})
			);
			const results = await api.changes({ epochs, changes });
			expect(results.every(({ ok }) => ok)).toBe(true);
		}
	}
}

// What the owner of an organisation does there as another device. The keys come from
// their browser: open it first.
export class ServerOrg {
	private constructor(
		private readonly owner: ServerAccount,
		readonly id: string,
		private readonly memberId: string
	) {}

	static async create(
		owner: ServerAccount,
		name = 'Firma'
	): Promise<ServerOrg> {
		const joined = await owner.ask('POST', 'orgs', { name });
		const { id, memberId } = joined as { id: string; memberId: string };
		return new ServerOrg(owner, id, memberId);
	}

	// The one which `owner` has made in their browser
	static async of(owner: ServerAccount): Promise<ServerOrg> {
		const { accountId } = owner;
		const known = { accountId, keys: 0, vaults: {} };
		const { id, memberId } = (await owner.api().sync(known)).orgs![0];
		return new ServerOrg(owner, id, memberId);
	}

	async invite(email: string, teamId?: string): Promise<string> {
		const body = { email, role: 'member', teamId };
		const path = `orgs/${this.id}/invites`;
		const invite = await this.owner.ask('POST', path, body);
		return (invite as { code: string }).code;
	}
	async add(person: ServerAccount): Promise<void> {
		const code = await this.invite(person.email);
		await person.ask('POST', `org-invites/${code}/accept`);
	}

	// The server names another public key for this person from now on
	async swapKey(person: ServerAccount | { id: string }): Promise<string> {
		const { id } =
			person instanceof ServerAccount
				? await this.memberOf(person)
				: person;
		const { publicKey } = await createTeamKey();
		await sql(
			`UPDATE MembershipKey SET publicKey = '${publicKey}' WHERE memberId = '${id}'`
		);
		return fingerprint(publicKey);
	}

	// People who have never opened WireLock
	fill = async (count: number): Promise<void> => {
		const digits = Array.from({ length: 10 }, (_, n) => `SELECT ${n} n`);
		const all = `(SELECT a.n + 10 * b.n + 100 * c.n n FROM ${['a', 'b', 'c']
			.map((name) => `(${digits.join(' UNION ')}) ${name}`)
			.join(', ')}) t WHERE n < ${count}`;
		const email = `CONCAT('p', LPAD(n, 3, '0'), '-${this.id}@example.com')`;
		const name = `CONCAT('Person ', LPAD(n, 3, '0'))`;
		await sql(
			`INSERT INTO User (id, name, email, emailVerified, updatedAt) SELECT UUID(), ${name}, ${email}, 1, NOW() FROM ${all}`
		);
		await sql(
			`INSERT INTO Member (id, organizationId, userId, role) SELECT LEFT(REPLACE(UUID(), '-', ''), 22), '${this.id}', id, 'member' FROM User WHERE email LIKE 'p___-${this.id}@%'`
		);
	};

	members = () =>
		this.owner.ask('GET', `orgs/${this.id}/members`) as Promise<
			MemberDto[]
		>;
	private memberOf = async (person: ServerAccount) =>
		(await this.members()).find(({ email }) => email === person.email)!;

	// As the server has it now, with the own membership key
	private async state() {
		const org = await this.owner.org(this.id);
		const { userId } = await this.memberOf(this.owner);
		const me = await openMembershipKey(
			...([userId, this.id, org.key!, this.owner.userKey] as const)
		);
		return { me, from: me.publicKey, orgKey: org.orgKey! };
	}

	private async prove(): Promise<void> {
		const { owner } = this;
		const challenge = await owner.ask('POST', 'keys/me/proof/challenge');
		const { id, serverPublicKey, nonce } = challenge as Record<
			'id' | 'serverPublicKey' | 'nonce',
			string
		>;
		const tag = await proofTag(owner.userKey, serverPublicKey, nonce);
		await owner.ask('POST', 'keys/me/proof', { id, tag });
	}

	// Admins can restore access from now on
	async allowRecovery(): Promise<void> {
		await this.prove();
		const path = `orgs/${this.id}/policy`;
		await this.owner.ask('PATCH', path, { recovery: true });
	}

	// The same one, as somebody else in it works with it
	as = async (person: ServerAccount): Promise<ServerOrg> =>
		new ServerOrg(person, this.id, (await this.memberOf(person)).id);

	async makeAdmin(person: ServerAccount): Promise<void> {
		const { id } = await this.memberOf(person);
		const path = `orgs/${this.id}/members/${id}`;
		await this.owner.ask('PATCH', path, { role: 'admin' });
	}

	// With one note in it. `team`: as `addTeam` returns it. `forOrg`: the key which the
	// organisation gets it for, if that is not its own
	async share(
		name: string,
		note: string,
		to?: ServerAccount | { id: string; publicKey: string },
		right: Right = 'read',
		forOrg?: string
	): Promise<string> {
		await this.prove();
		const { me, from, orgKey } = await this.state();
		const vault = await createSharedVault(name);
		const { id } = vault;
		const grant = async (publicKey: string) => ({
			...{ keyId: 1, keyVersion: 1, from },
			wrap: await wrapVaultKey(id, 1, vault.raw, me, publicKey),
		});
		const shared = async (
			type: 'member' | 'team',
			granteeId: string,
			publicKey: string
		) => ({
			...{ granteeType: type, granteeId, ...(await grant(publicKey)) },
			proof: await proveGrant(id, 1, vault.key, {
				...{ type, id: granteeId, publicKey },
			}),
		});
		const own = {
			...(await shared('member', this.memberId, from)),
			right: 'manage',
		};
		const org = {
			...{ granteeType: 'org', granteeId: this.id },
			...(await grant(forOrg ?? orgKey.publicKey)),
		};
		const body = { id, name: vault.name, grants: [own, org] };
		const created = await this.owner.ask(
			...(['POST', `orgs/${this.id}/vaults`, body] as const)
		);
		if (to) {
			const isPerson = to instanceof ServerAccount;
			const member = isPerson ? await this.memberOf(to) : undefined;
			const team = isPerson ? undefined : to;
			const given = member
				? await shared('member', member.id, member.key!.publicKey)
				: await shared('team', team!.id, team!.publicKey);
			const path = `vaults/${id}/grants`;
			await this.owner.ask('POST', path, { ...given, right });
		}
		const { epoch } = created as { epoch: string };
		await writeNote(this.owner, note, { ...vault, epoch, version: 1 });
		return id;
	}

	// The owner has compared the key of `person`, on another device
	async confirm(person: ServerAccount): Promise<void> {
		await this.prove();
		const { me } = await this.state();
		const { userId } = await this.memberOf(this.owner);
		const { id, key } = await this.memberOf(person);
		const { keyId, publicKey } = key!;
		const org = await this.owner.org(this.id);
		const about = [userId, this.id] as const;
		const pins = await openPins(...about, org.pins!, me);
		const pin = { keyId, publicKey, confirmed: true as const };
		await this.owner.ask('PUT', `orgs/${this.id}/membership-key/pins`, {
			revision: org.pinsRevision,
			pins: await sealPins(...about, { ...pins, [id]: pin }, me),
		});
	}

	// With the grant of their own
	private async openAs(person: ServerAccount, id: string) {
		const { accountId } = person;
		const known = { accountId, keys: 0, vaults: {} };
		const { vaults, orgs } = await person.api().sync(known);
		const { userId } = await this.memberOf(person);
		const me = await openMembershipKey(
			...([userId, this.id, orgs![0].key!, person.userKey] as const)
		);
		const { key, epoch, shared } = vaults.find((one) => one.id === id)!;
		const { from, version } = shared!;
		const vault = await openVaultKey(id, { from, key, version }, me);
		return { ...vault, id, epoch, version, me };
	}

	async grant(id: string, person: ServerAccount): Promise<void> {
		await this.prove();
		const opened = await this.openAs(this.owner, id);
		const { me, version, raw } = opened;
		const { id: granteeId, key } = await this.memberOf(person);
		const { keyId, publicKey } = key!;
		await this.owner.ask('POST', `vaults/${id}/grants`, {
			...{ granteeType: 'member', granteeId, right: 'read' },
			...{ keyId, keyVersion: version, from: me.publicKey },
			wrap: await wrapVaultKey(id, version, raw, me, publicKey),
			proof: await proveGrant(id, version, opened.key, {
				...{ type: 'member', id: granteeId, publicKey },
			}),
		});
	}

	// Without `right`: no access any more
	async setRight(
		id: string,
		person: ServerAccount,
		right?: Right
	): Promise<void> {
		const member = await this.memberOf(person);
		const path = `vaults/${id}/grants/${member.id}`;
		if (right) await this.owner.ask('PATCH', path, { right });
		else await this.owner.ask('DELETE', path);
	}

	// As if only the server said that this person, or team, has a grant
	async dropProof(
		id: string,
		to: ServerAccount | { id: string }
	): Promise<void> {
		const isPerson = to instanceof ServerAccount;
		const { id: granteeId } = isPerson ? await this.memberOf(to) : to;
		await sql(
			`UPDATE VaultGrant SET proof = NULL WHERE vaultId = '${id}' AND granteeId = '${granteeId}'`
		);
	}

	// As another device of somebody. `isDamaged`: with an item key which does not open
	async write(
		person: ServerAccount,
		id: string,
		note: string,
		isDamaged = false
	): Promise<void> {
		const vault = await this.openAs(person, id);
		const { key } = isDamaged ? await createSharedVault('') : vault;
		await writeNote(person, note, { ...vault, key });
	}

	// Many entries at once, by id
	async fillVault(
		id: string,
		contents: [id: string, content: ItemContent][]
	): Promise<void> {
		const { epoch, version: kv, key } = await this.openAs(this.owner, id);
		for (let at = 0; at < contents.length; at += 200) {
			const changes = await Promise.all(
				contents.slice(at, at + 200).map(async ([item, content]) => ({
					...{ kind: 'item' as const, id: item, revision: 0, v: id },
					...(await sealItem(id, key, item, content, kv)),
					...{ t: null, kv },
				}))
			);
			const results = await this.owner
				.api()
				.changes({ epochs: { [id]: epoch }, changes });
			expect(results.every(({ ok }) => ok)).toBe(true);
		}
	}

	// The membership ends, and with it all access
	async remove(person: ServerAccount): Promise<void> {
		const { id } = await this.memberOf(person);
		await this.owner.ask('DELETE', `orgs/${this.id}/members/${id}`);
	}

	// As after somebody has gone who could open it
	async markKey(person: ServerAccount): Promise<void> {
		const { id } = await this.memberOf(person);
		await sql(
			`UPDATE MembershipKey SET stale = 1 WHERE memberId = '${id}'`
		);
	}

	// As after somebody has gone who could read it
	markVault = (id: string) =>
		sql(
			`UPDATE Vault SET keyStale = 1, revision = revision + 1, seq = seq + 1 WHERE id = '${id}'`
		);

	// With the owner in it
	async addTeam(name: string): Promise<{ id: string; publicKey: string }> {
		await this.prove();
		const { me, from, orgKey } = await this.state();
		const id = randomId();
		const key = await createTeamKey();
		const grant = async (
			granteeType: 'member' | 'org',
			granteeId: string,
			publicKey: string
		) => ({
			...{ granteeType, granteeId, keyId: 1, from },
			wrap: await wrapTeamKey(
				...([id, 1, { type: granteeType, id: granteeId }] as const),
				...([key, me, publicKey] as const)
			),
		});
		const { publicKey } = key;
		const grants = [
			await grant('member', this.memberId, from),
			await grant('org', this.id, orgKey.publicKey),
		];
		const body = { id, name, key: { publicKey, grants } };
		await this.owner.ask('POST', `orgs/${this.id}/teams`, body);
		return { id, publicKey };
	}

	async addToTeam(id: string, person: ServerAccount): Promise<void> {
		const member = await this.memberOf(person);
		await this.owner.ask('POST', `teams/${id}/members/${member.id}`);
	}
}

async function writeNote(
	person: ServerAccount,
	title: string,
	vault: { id: string; epoch: string; version: number; key: CryptoKey }
): Promise<void> {
	const { id: v, epoch, version: kv } = vault;
	const id = randomId();
	const { k, d } = await sealItem(
		...([v, vault.key, id] as const),
		{
			...{ type: 'note', title, content: '' },
			...{ parentId: null, createdAt: Date.now() },
		},
		kv
	);
	const results = await person.api().changes({
		epochs: { [v]: epoch },
		changes: [{ kind: 'item', id, revision: 0, v, k, d, t: null, kv }],
	});
	expect(results).toMatchObject([{ ok: true }]);
}

export async function signIn(
	origin: string,
	way: 'sign-in' | 'sign-up',
	email: string
): Promise<string> {
	const answer = await fetch(`${origin}/api/auth/${way}/email`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ email, password: LOGIN_PASSWORD }),
	});
	expect(answer.status).toBe(200);
	return answer.headers.get('set-auth-token')!;
}

export async function endToken(origin: string, token: string): Promise<void> {
	const answer = await fetch(`${origin}/api/auth/sign-out`, {
		method: 'POST',
		headers: { authorization: `Bearer ${token}` },
	});
	expect(answer.ok).toBe(true);
}

const post = async (
	origin: string,
	path: string,
	token: string,
	body: object
): Promise<Response> => {
	const answer = await fetch(`${origin}/api/${path}`, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
		},
		body: JSON.stringify(body),
	});
	expect(answer.ok).toBe(true);
	return answer;
};

// Runs in the place of the server, with its database and secret
async function runServer(
	args: string[],
	more: Record<string, string> = {}
): Promise<string> {
	const { stdout } = await promisify(execFile)('npx', ['tsx', ...args], {
		cwd: resolve(import.meta.dirname, '../../server'),
		env: {
			...process.env,
			PUBLIC_URL: 'http://localhost:8100',
			BETTER_AUTH_SECRET: 'e2e-only-secret-0123456789abcdef0123456789',
			...more,
		},
	});
	return stdout;
}

// The code which the admin gets from the script, as printed
export async function codeOfAdmin(email: string): Promise<string> {
	const printed = await runServer(['src/scripts/reset-password.ts', email]);
	return /^(\d{6}) \(valid for 10 minutes\)$/m.exec(printed)![1];
}

// In the database of the tests, for what no test can wait for. All in one session.
export async function sql(...statements: string[]): Promise<void> {
	const script = `Promise.all([import('./src/database.ts'), import('./test/helpers/testDb.ts')]).then(async ([db, { testDatabase }]) => {
		testDatabase(process.env.DATABASE_URL);
		await db.default.$transaction(JSON.parse(process.env.STATEMENTS).map((one) => db.default.$executeRawUnsafe(one)));
		process.exit();
	})`;
	await runServer(['-e', script], { STATEMENTS: JSON.stringify(statements) });
}

// The server then wants the login password before a change of the account
export const ageSessions = (email: string) =>
	sql(
		`UPDATE Session SET createdAt = createdAt - INTERVAL 1 HOUR WHERE userId = (SELECT id FROM User WHERE email = '${email}')`
	);

// Of either server. On the one with mails the admin has no confirmed address.
export async function createInvite(): Promise<string> {
	const line = await Line.open();
	const token = await signIn(line.origin, 'sign-in', ADMIN);
	const answer = await post(line.origin, 'v1/invites', token, {});
	line.close();
	return ((await answer.json()) as { code: string }).code;
}

// The code which an authenticator app shows for `uri`
export function totp(uri: string): string {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
	const bits = [...new URL(uri).searchParams.get('secret')!]
		.map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0'))
		.join('');
	const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
	const counter = Buffer.alloc(8);
	counter.writeUInt32BE(Math.floor(Date.now() / 30_000), 4);
	const mac = createHmac('sha1', key).update(counter).digest();
	const number = mac.readUInt32BE(mac.readUInt8(19) & 15) & 0x7fffffff;
	return String(number % 1_000_000).padStart(6, '0');
}

// Switches the second factor on for the account of `token`
export async function enableTwoFactor(
	origin: string,
	token: string
): Promise<{ uri: string; backupCodes: string[] }> {
	const answer = await post(origin, 'auth/two-factor/enable', token, {
		password: LOGIN_PASSWORD,
	});
	const { totpURI, backupCodes } = (await answer.json()) as {
		totpURI: string;
		backupCodes: string[];
	};
	await post(origin, 'auth/two-factor/verify-totp', token, {
		code: totp(totpURI),
	});
	return { uri: totpURI, backupCodes };
}

// Receives the mails of the second server. One per run at a time.
export async function openMailbox() {
	const mails: { to: string; text: string }[] = [];
	const server = createTcpServer((socket) => {
		let to = '';
		let mail: string | undefined;
		let rest = '';
		const say = (line: string) => socket.write(`${line}\r\n`);
		say('220 mailbox');
		socket.on('error', () => {});
		socket.on('data', (data) => {
			const lines = (rest + data.toString()).split('\r\n');
			rest = lines.pop()!;
			for (const line of lines) {
				if (mail !== undefined) {
					if (line === '.') {
						mails.push({ to, text: mail });
						mail = undefined;
						say('250 ok');
					} else mail += `${line}\n`;
				} else if (/^data/i.test(line)) {
					mail = '';
					say('354 go on');
				} else if (/^quit/i.test(line)) socket.end('221 bye\r\n');
				else {
					to = /^rcpt to:<(.*)>/i.exec(line)?.[1] ?? to;
					say('250 ok');
				}
			}
		});
	});
	await new Promise<void>((done) =>
		server.listen(8125, '127.0.0.1', () => done())
	);
	return {
		// The code of the mail number `count` to that address
		async codeOf(email: string, count = 1): Promise<string> {
			const all = () => mails.filter(({ to }) => to === email);
			await expect.poll(() => all().length).toBe(count);
			const { text } = all().at(-1)!;
			const body = text.slice(text.indexOf('\n\n'));
			return /\b\d{6}\b/.exec(body)![0];
		},
		close: () => new Promise((done) => server.close(done)),
	};
}
