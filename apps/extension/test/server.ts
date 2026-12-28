import { expect, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { toBase64Url, type AccountRecord } from '@wirelock/core';
import type { SyncAnswer } from '@wirelock/client';
import type { SeenAccount } from '../utils/server';
import { FakeServer } from '../../../packages/client/test/fakeServer.ts';

export const ORIGIN = 'https://lock.example.com';
export const LOGIN = { email: 'a@example.com', password: 'login password' };
export const CODE = '123456';

interface Call {
	method: string;
	origin: string;
	path: string;
	body: unknown;
	headers: Headers;
}

const challengeOf = async (verifier: string) =>
	toBase64Url(
		new Uint8Array(
			await crypto.subtle.digest(
				'SHA-256',
				new TextEncoder().encode(verifier)
			)
		)
	);

// The server of the tests of the client, with one login and its keys. The browser
// tests have the real one.
export class TestServer {
	readonly data = new FakeServer();
	readonly calls: Call[] = [];
	isDown = false;
	needsCode = false;
	authMode: 'local' | 'wirecloud' = 'local';
	// Called before each answer; what it returns is the answer instead
	intercept: (call: Call) => Response | undefined | void = () => {};
	// Called after a request was handled: throws to lose the answer, or holds it
	after: (call: Call) => unknown = () => {};
	// By code: who signs in at WireCloud, and for which `challenge`
	readonly cloudCodes = new Map<
		string,
		{ id: string; email: string; challenge: string }
	>();
	private tokens = new Map<string, { fresh: boolean; proven: boolean }>();
	private count = 0;
	// What waits for the person, as the sync tells it
	recovery: () => SyncAnswer['recovery'] = () => undefined;

	constructor() {
		vi.stubGlobal('fetch', this.fetch);
	}

	token(fresh = true): string {
		const token = `token${++this.count}`;
		this.tokens.set(token, { fresh, proven: false });
		return token;
	}

	// Every session is over
	expire = () => this.tokens.clear();
	endAllBut = (token: string) =>
		[...this.tokens.keys()].forEach(
			(other) => other !== token && this.tokens.delete(other)
		);
	session = (token: string) => this.tokens.get(token);
	age = () => this.tokens.forEach((session) => (session.fresh = false));

	paths = () => this.calls.map(({ path }) => path);

	fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const { method = 'GET', body } = init;
		const call = {
			method,
			origin: new URL(url).origin,
			path: new URL(url).pathname,
			body: body ? (JSON.parse(body as string) as unknown) : undefined,
			headers: new Headers(init.headers),
		};
		if (this.isDown) throw new TypeError('Failed to fetch');
		this.calls.push(call);
		const response = this.intercept(call) ?? (await this.handle(call));
		await this.after(call);
		return response;
	};

	private async handle(call: Call): Promise<Response> {
		const { method, path, body, headers } = call;
		const answer = (status: number, body?: unknown, token?: object) =>
			new Response(body === undefined ? null : JSON.stringify(body), {
				status,
				headers: { ...token },
			});
		const bearer = headers.get('authorization')?.slice('Bearer '.length);
		const session = this.tokens.get(bearer ?? '');
		const signedIn = () => ({ 'set-auth-token': this.token() });
		if (path === '/api/v1/instance')
			return answer(200, {
				wirelock: 'server',
				version: '0.2.0',
				authMode: this.authMode,
				registration: this.authMode === 'local' ? 'invite' : 'closed',
				mail: false,
			});
		if (path === '/api/auth/sign-in/email') {
			const { email, password } = body as typeof LOGIN;
			if (email !== LOGIN.email || password !== LOGIN.password)
				return answer(401, { code: 'INVALID_EMAIL_OR_PASSWORD' });
			return this.needsCode
				? answer(
						200,
						{ twoFactorRedirect: true },
						{ 'set-two-factor-token': 'challenge' }
					)
				: answer(200, {}, signedIn());
		}
		if (path === '/api/auth/two-factor/verify-totp')
			return !headers.has('authorization') &&
				headers.get('x-two-factor-token') === 'challenge' &&
				(body as { code: string }).code === CODE
				? answer(200, {}, signedIn())
				: answer(401, { code: 'INVALID_CODE' });
		if (path === '/api/v1/auth/wirecloud/token') {
			const { code, verifier } = body as Record<string, string>;
			const found = this.cloudCodes.get(code);
			this.cloudCodes.delete(code);
			return found && (await challengeOf(verifier)) === found.challenge
				? answer(200, { id: found.id, email: found.email }, signedIn())
				: answer(401, { code: 'WC-CD' });
		}
		if (!session) return answer(401, { code: 'A-UA' });
		if (path === '/api/auth/sign-out') {
			this.tokens.delete(bearer!);
			return answer(200, { success: true });
		}
		if (path === '/api/v1/sync' || path === '/api/v1/changes') {
			const result = this.data.handle(path.split('/').at(-1)!, body);
			const recovery = path.endsWith('/sync') && this.recovery();
			const more = recovery && { recovery };
			return answer(result.status, {
				...(result.body as object),
				...more,
			});
		}
		return this.keys(method, path, body, session, answer);
	}

	private isAsSeen({ revision, vaults }: SeenAccount): boolean {
		const { data } = this.data;
		const live = [...data.vaults.values()].filter((v) => v.key !== null);
		const seen = new Map(Object.entries(vaults));
		return (
			data.keys!.revision === revision &&
			live.length === seen.size &&
			live.every(
				({ id, seq, epoch }) =>
					seen.get(id)?.seq === seq && seen.get(id)?.epoch === epoch
			)
		);
	}

	private keys(
		method: string,
		path: string,
		body: unknown,
		session: { fresh: boolean; proven: boolean },
		answer: (status: number, body?: unknown) => Response
	): Response {
		const { data } = this.data;
		const known = body as { revision: number };
		if (path.endsWith('/proof/challenge'))
			return answer(201, {
				id: 'challenge',
				// A point which X25519 takes, and any 32 bytes
				serverPublicKey: `CQ${'A'.repeat(41)}`,
				nonce: 'A'.repeat(43),
			});
		if (path.endsWith('/proof')) {
			session.proven = true;
			return answer(204);
		}
		if (method === 'POST') {
			const { accountId, record, vaults, again } = body as {
				accountId: string;
				record: AccountRecord;
				again?: true;
				vaults: { id: string; key: string; name: string }[];
			};
			if (data.keys) return answer(409, { code: 'K-EX' });
			if (data.resets.has(accountId) && !again)
				return answer(409, { code: 'K-RS' });
			data.resets.delete(accountId);
			const revision = Math.max(1, this.data.seconds);
			data.keys = { accountId, record, revision };
			for (const { id, key, name } of vaults)
				this.data.handle('changes', {
					epochs: {},
					changes: [{ kind: 'vault', id, revision: 0, key, name }],
				});
			return answer(201, { revision });
		}
		if (!data.keys) return answer(404, { code: 'K-NF' });
		if (method === 'GET') return answer(200, data.keys);
		if (method === 'DELETE') {
			if (!session.fresh) return answer(403, { code: 'A-RA' });
			if (body && !this.isAsSeen(body as SeenAccount))
				return answer(409, { code: 'S-CF' });
			data.resets.add(data.keys.accountId);
			data.keys = null;
			data.vaults.clear();
			data.items.clear();
			return answer(204);
		}
		const isPending = path.endsWith('/pending');
		if (!isPending && !session.fresh) return answer(403, { code: 'A-RA' });
		if (!isPending && !session.proven) return answer(403, { code: 'K-PR' });
		if (known.revision !== data.keys.revision)
			return answer(409, { code: 'S-CF' });
		session.proven = false;
		const { change } = body as { change?: Partial<AccountRecord> };
		const record = { ...data.keys.record, ...change };
		if (isPending || (change?.recovery && !change.pending))
			delete record.pending;
		const revision = Math.max(data.keys.revision + 1, this.data.seconds);
		data.keys = { ...data.keys, record, revision };
		return answer(200, { revision });
	}
}

// Signed in, without anything of it on this device
export async function signIn(server: TestServer): Promise<void> {
	const { email } = LOGIN;
	const login = { origin: ORIGIN, email, token: server.token() };
	await browser.storage.local.set({ 'srv:session': login });
}

export const REDIRECT = 'https://extension.example.org/';

// The windows of the browser with WireCloud in it, one at a time as in Chrome. The
// server of the tests stands for both.
export class CloudWindow {
	id = 'person-1';
	email = LOGIN.email;
	// The browser is still signed in there: no window is needed
	remembers = false;
	readonly opened: { query: URLSearchParams; interactive?: boolean }[] = [];
	readonly closed: number[] = [];
	// In every window which is open
	readonly pages = new Map<number, string>();
	// A second window ends both attempts, and the first one stays open
	isFirefox = false;
	// What comes back instead
	answer?: (query: URLSearchParams) => string;
	// Called before the window is there, while its page loads
	loads: (count: number) => unknown = () => {};
	// Called while the window is open
	during: () => unknown = () => {};
	private readonly waiting = new Map<number, (error: Error) => void>();
	private readonly left = new Set<number>();
	private running?: { interactive?: boolean; spoiled?: boolean };

	constructor(private readonly server: TestServer) {
		server.authMode = 'wirecloud';
		Object.assign(fakeBrowser.identity, {
			getRedirectURL: () => REDIRECT,
			launchWebAuthFlow: this.launch,
		});
		Object.assign(fakeBrowser.windows, {
			remove: this.close,
			get: async (id: number) => {
				if (!this.pages.has(id)) throw new Error('No window');
				return { id };
			},
		});
		Object.assign(fakeBrowser.tabs, {
			query: async ({ windowId }: { windowId: number }) =>
				this.pages.has(windowId)
					? [{ windowId, url: this.pages.get(windowId) }]
					: [],
		});
	}

	private launch = async (details: {
		url: string;
		interactive?: boolean;
	}): Promise<string> => {
		const { interactive } = details;
		if (this.isFirefox) return this.run(details);
		if (this.running?.interactive && interactive)
			throw new Error('Only one web auth flow is allowed at a time.');
		// The server keeps one attempt per browser: the one with a window loses
		if (this.running && !interactive) this.running.spoiled = true;
		const own: typeof this.running = {
			interactive,
			spoiled: !!this.running,
		};
		this.running = own;
		try {
			const back = await this.run(details);
			if (own.spoiled)
				throw new Error('Authorization page could not be loaded.');
			return back;
		} finally {
			if (this.running === own) this.running = undefined;
		}
	};

	private async run(details: { url: string; interactive?: boolean }) {
		const { origin, pathname, searchParams: query } = new URL(details.url);
		expect(origin + pathname).toBe(`${ORIGIN}/api/v1/auth/wirecloud/start`);
		const count = this.opened.push({
			query,
			interactive: details.interactive,
		});
		await this.loads(count);
		if (!details.interactive && !this.remembers)
			throw new Error('User interaction required.');
		if (details.interactive) {
			const id = 100 + count;
			if (this.waiting.size > 0) {
				const error = new Error('User cancelled or denied access.');
				for (const [other, reject] of this.waiting) {
					this.left.add(other);
					reject(error);
				}
				throw error;
			}
			const { promise, reject } = Promise.withResolvers<never>();
			this.waiting.set(id, reject);
			await this.open(id);
			try {
				await Promise.race([promise, this.during()]);
			} finally {
				this.waiting.delete(id);
				if (!this.left.has(id)) this.pages.delete(id);
			}
		} else await this.during();
		return (this.answer ?? this.signIn)(query);
	}

	open = (id: number, page = 'https://cloud.example.com/login') => {
		this.pages.set(id, page);
		return fakeBrowser.windows.onCreated.trigger({
			id,
			type: 'popup',
		} as never);
	};

	readonly signIn = (query: URLSearchParams): string => {
		const code = `code${this.opened.length}`;
		const challenge = query.get('challenge')!;
		const { id, email } = this;
		this.server.cloudCodes.set(code, { id, email, challenge });
		return backWith(query, { code });
	};

	private close = async (id: number): Promise<void> => {
		this.closed.push(id);
		this.pages.delete(id);
		// As Chrome says it
		this.waiting.get(id)?.(new Error('The user did not approve access.'));
	};
}

export const backWith = (
	query: URLSearchParams,
	params: Record<string, string>
) =>
	`${REDIRECT}?${new URLSearchParams({ ...params, state: query.get('state')! })}`;
