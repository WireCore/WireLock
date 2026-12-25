// The server of `playwright.config.ts`, as the browsers of a test reach it
import { expect, type Page } from '@playwright/test';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApi } from '@wirelock/client';
import {
	createAccount,
	createVault,
	randomId,
	sealItem,
	type ItemContent,
	type UserKey,
} from '@wirelock/core';
import { PASSWORD } from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const PORT = 8100;
const LOGIN_PASSWORD = 'the login password';
const byte = () => Math.floor(Math.random() * 254) + 1;

// Stands between the browsers and the server: with an address of its own, as the
// limits of the server count by address, and it can be cut
class Line {
	readonly origin: string;
	private isCut = false;

	private constructor(private readonly server: Server) {
		const { port } = server.address() as AddressInfo;
		this.origin = `http://localhost:${port}`;
	}

	static async open(): Promise<Line> {
		const address = `10.${byte()}.${byte()}.${byte()}`;
		const server = createServer((incoming, answer) => {
			if (line.isCut) {
				incoming.socket.destroy();
				return;
			}
			const { method, url: path, headers } = incoming;
			const outgoing = request(
				{
					host: '127.0.0.1',
					port: PORT,
					method,
					path,
					headers: { ...headers, 'x-forwarded-for': address },
				},
				(response) => {
					answer.writeHead(response.statusCode!, response.headers);
					response.pipe(answer);
				}
			);
			outgoing.on('error', () => incoming.socket.destroy());
			incoming.pipe(outgoing);
		});
		await new Promise<void>((done) =>
			server.listen(0, '127.0.0.1', () => done())
		);
		const line = new Line(server);
		return line;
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
		private readonly userKey: UserKey,
		private readonly vaultKey: CryptoKey,
		private readonly token: string
	) {}

	static async create(): Promise<ServerAccount> {
		const line = await Line.open();
		const email = `${crypto.randomUUID()}@example.com`;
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

	// As after the sign-in on a device without a vault. Nothing in the interface
	// leads there yet.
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

	// Writes new entries as another device
	async add(contents: ItemContent[]): Promise<void> {
		const api = createApi(this.line.origin, async () => this.token);
		const { accountId, vaultId } = this;
		const { vaults } = await api.sync({ accountId, keys: 0, vaults: {} });
		const epochs = { [vaultId]: vaults[0].epoch };
		for (let i = 0; i < contents.length; i += 200) {
			const changes = await Promise.all(
				contents.slice(i, i + 200).map(async (content) => {
					const id = randomId();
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

async function signIn(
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
