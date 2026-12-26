// The sign-in through WireCloud, in a window of the browser. The server speaks to
// WireCloud; what comes back here is a code of the server.
import { ApiError, Unreachable } from '@wirelock/client';
import { randomId, toBase64Url } from '@wirelock/core';
import { storage } from 'wxt/utils/storage';
import { enter } from './enter';
import { StorageError } from './records';
import { report } from './report';
import {
	ConnectError,
	confirmFresh,
	loginItem,
	readInstance,
	redeemCode,
	type Login,
} from './server';
import { copyAccountId } from './serverArea';
import { syncInUse } from './syncRunner';

const REASONS = [
	'no_grant',
	'app_not_available',
	'subscription_required',
	'mfa_required',
	'account_suspended',
	'unknown_audience',
	'email_conflict',
	'access_denied',
	'failed',
] as const;
// `cancelled`: the window was closed, or a later attempt counts
export type CloudReason = (typeof REASONS)[number] | 'cancelled';

export class CloudError extends Error {
	constructor(readonly code: CloudReason) {
		super(code);
		this.name = 'CloudError';
	}
}

// The attempt with a window which counts, in whatever page, and its window. Never
// the verifier.
interface Note {
	id: string;
	at: number;
	window?: number;
}
const noteItem = storage.defineItem<Note>('session:srv:attempt');
// The server gives an attempt no longer
const NOTE_MS = 10 * 60_000;

// Returns what was there
const changeNote = (
	change: (now: Note | null) => Note | null
): Promise<Note | null> =>
	navigator.locks.request('wirelock-attempt', async () => {
		const now = await noteItem.getValue();
		const next = change(now);
		if (next !== now) await noteItem.setValue(next);
		return now;
	});

// The popup for a page to save is a window like that, too
async function isOwnPage(windowId: number): Promise<boolean> {
	const own = browser.runtime.getURL('/');
	const tabs = await browser.tabs.query({ windowId });
	return tabs.some(({ url, pendingUrl }) =>
		[url, pendingUrl].some((address) => address?.startsWith(own))
	);
}

async function closeWindow(id: number | undefined): Promise<void> {
	if (id === undefined || (await isOwnPage(id))) return;
	// The user may have closed it
	await browser.windows.remove(id).catch(() => {});
}

// What the browsers say of a closed window. Everything else is a failure.
const CLOSED = /did not approve access|cancelled or denied access/i;

function readCode(back: string | undefined, state: string): string {
	const url = URL.parse(back ?? '');
	const own = browser.identity.getRedirectURL();
	const query = url?.searchParams;
	if (
		!url ||
		url.origin + url.pathname !== own ||
		query?.get('state') !== state
	)
		throw new CloudError('failed');
	const code = query.get('code');
	const error = query.get('error');
	if (error === null && code) return code;
	throw new CloudError(
		REASONS.find((reason) => reason === error) ?? 'failed'
	);
}

// Another flow still runs, whose page is gone. Chrome says so. Firefox ends both and
// leaves the window of the earlier one open.
const BUSY = /only one web auth flow/i;
const WAIT_MS = 30_000;
const PAUSE_MS = 250;

const isLeft = async (id: string): Promise<boolean> => {
	const now = await noteItem.getValue();
	if (now?.id !== id || now.window === undefined) return false;
	const isOpen = await browser.windows.get(now.window).then(
		() => true,
		() => false
	);
	return isOpen && !(await isOwnPage(now.window));
};

interface Pass {
	// None for the silent one
	id?: string;
	// Asked after each wait
	isWanted: () => Promise<boolean>;
	signal?: AbortSignal;
	// Only for the person of the login which is stored
	again?: boolean;
	// WireCloud asks which account. Otherwise it takes the one it remembers.
	other?: boolean;
}

const stopUnless = async (isWanted: Pass['isWanted']) => {
	if (!(await isWanted())) throw new CloudError('cancelled');
};

// Notes the window of the attempt `id` as soon as it is there, or closes it if
// another one counts by then. Returns what ends that.
function watchWindows(id: string): () => Promise<void> {
	let noted = Promise.resolve();
	const note = async (window: number) => {
		if (await isOwnPage(window)) return;
		const known = (await noteItem.getValue())?.window;
		const isFree = known === undefined || (await isOwnPage(known));
		const now = await changeNote((now) =>
			now?.id === id && isFree ? { ...now, window } : now
		);
		if (now?.id !== id) await closeWindow(window);
	};
	const opened = (window: { id?: number; type?: string }) => {
		if (window.type === 'popup')
			noted = noted.then(() => note(window.id!)).catch(report);
	};
	browser.windows.onCreated.addListener(opened);
	return () => {
		browser.windows.onCreated.removeListener(opened);
		return noted;
	};
}

// One at a time, in all pages and the background: the browsers and the cookie of
// the server allow no more. The one before ends as soon as its window can be closed.
async function launch(
	url: string,
	{ id, isWanted, signal }: Pass
): Promise<string | undefined> {
	const until = AbortSignal.timeout(WAIT_MS);
	const waits = signal ? AbortSignal.any([signal, until]) : until;
	const run = async () => {
		await stopUnless(isWanted);
		if (id === undefined)
			return browser.identity.launchWebAuthFlow({
				url,
				interactive: false,
				// A click may wait for it
				timeoutMsForNonInteractive: 10_000,
			});
		const unwatch = watchWindows(id);
		try {
			for (;;) {
				await stopUnless(isWanted);
				try {
					const back = await browser.identity.launchWebAuthFlow({
						url,
						interactive: true,
					});
					await unwatch();
					// Closed by the browser: what is noted now is another one
					await changeNote((now) =>
						now?.id === id ? { id, at: now.at } : now
					);
					return back;
				} catch (error) {
					// A window which the user has closed is gone by then
					await new Promise((done) => setTimeout(done, PAUSE_MS));
					const isClash =
						BUSY.test(String(error)) ||
						(import.meta.env.BROWSER === 'firefox' &&
							CLOSED.test(String(error)) &&
							(await isLeft(id)));
					if (!isClash || until.aborted) throw error;
				}
				const old = await changeNote((now) =>
					now?.id === id ? { id, at: now.at } : now
				);
				if (old?.id === id) await closeWindow(old.window);
			}
		} finally {
			await unwatch();
		}
	};
	return navigator.locks.request('wirelock-window', { signal: waits }, run);
}

async function pass(origin: string, options: Pass): Promise<void> {
	const { isWanted, again, other } = options;
	const newSecret = () =>
		toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
	const [verifier, state] = [newSecret(), newSecret()];
	const hash = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(verifier)
	);
	const query = new URLSearchParams({
		redirect_uri: browser.identity.getRedirectURL(),
		challenge: toBase64Url(new Uint8Array(hash)),
		state,
		...(other && { prompt: 'select_account' }),
	});
	const back = await launch(
		`${origin}/api/v1/auth/wirecloud/start?${query}`,
		options
	).catch(async (error: unknown) => {
		await stopUnless(isWanted);
		throw new CloudError(
			CLOSED.test(String(error)) ? 'cancelled' : 'failed'
		);
	});
	await stopUnless(isWanted);
	const { id, email, token } = await redeemCode(
		origin,
		readCode(back, state),
		verifier
	).catch((error: unknown) => {
		throw error instanceof ApiError && error.code === 'WC-CD'
			? new CloudError('failed')
			: error;
	});
	await enter({ origin, id, email, token, cloud: true }, async (now) => {
		await stopUnless(isWanted);
		// The user has signed out or in meanwhile
		if (options.id === undefined && !isExpired(now))
			throw new CloudError('cancelled');
		if (now.id === id) return;
		// With the same address it is the same person: a server which was restored
		// from an old backup gives them a new id
		const isOther = now.id && now.email !== email;
		if (again || (isOther && (await copyAccountId())))
			throw new StorageError('otherAccount');
	});
}

// Call in a click. `origin`: the server which the user saw. Ends an attempt which
// is still open. `signal`: the user does not wait any longer. `again`: only for
// the person of the login which is stored. `other`: WireCloud asks which account.
export async function signInWithCloud(
	origin: string,
	{
		signal,
		again,
		other,
	}: { signal?: AbortSignal; again?: boolean; other?: boolean } = {}
): Promise<void> {
	if ((await loginItem.getValue())?.origin !== origin)
		throw new Error('Not connected');
	const id = randomId();
	const before = await changeNote(() => ({ id, at: Date.now() }));
	await closeWindow(before?.window);
	const isWanted = async () =>
		!signal?.aborted && (await noteItem.getValue())?.id === id;
	const end = async () => {
		const now = await changeNote((now) => (now?.id === id ? null : now));
		if (now?.id === id) await closeWindow(now.window);
	};
	const abort = () => void end().catch(report);
	signal?.addEventListener('abort', abort);
	try {
		await pass(origin, { id, isWanted, signal, again, other });
	} finally {
		signal?.removeEventListener('abort', abort);
		await end();
	}
}

// As `confirmFresh`, for either way of signing in: through WireCloud there is
// nothing to type, but it has to be the same person again. `signal`: the user does
// not wait any longer for the window. `other` as in `signInWithCloud`.
export async function confirmLogin(
	origin: string,
	password: string,
	code?: string,
	signal?: AbortSignal,
	other?: boolean
): Promise<'done' | 'code'> {
	const login = await loginItem.getValue();
	if (!login?.cloud || login.origin !== origin)
		return confirmFresh(origin, password, code).catch((error: unknown) => {
			throw error instanceof ApiError && error.code === 'NF'
				? new ConnectError('otherWay')
				: error;
		});
	const { promise: stopped, reject } = Promise.withResolvers<never>();
	signal?.addEventListener('abort', () =>
		reject(new CloudError('cancelled'))
	);
	const signIn = async () => {
		// The window would only show that there is no such page
		if ((await readInstance(origin)).authMode !== 'wirecloud')
			throw new ConnectError('otherWay');
		signal?.throwIfAborted();
		await signInWithCloud(origin, { again: true, signal, other });
	};
	try {
		// The browser ends an attempt only once its window is there
		await Promise.race([signIn(), stopped]);
	} catch (error) {
		// Another window has signed out or connected elsewhere
		if ((await loginItem.getValue())?.origin !== origin)
			throw new ConnectError('changed');
		throw error;
	}
	return 'done';
}

const isExpired = (login: Login | null) =>
	!!login?.cloud && login.token === null;

// In the background: once the session is over, a single try without a window,
// which works while the browser is still signed in at WireCloud. A login which the
// user has ended is not there any more. Firefox never takes the cookies along.
export function startRenewing(): void {
	if (import.meta.env.BROWSER === 'firefox') return;
	loginItem.watch((now, old) => {
		if (!isExpired(now) || !old?.token || old.origin !== now!.origin)
			return;
		void renew(now!.origin).catch((error: unknown) => {
			const isKnown =
				error instanceof CloudError ||
				error instanceof ApiError ||
				error instanceof Unreachable ||
				error instanceof StorageError;
			if (!isKnown) report(error);
		});
	});
}

async function renew(origin: string): Promise<void> {
	// It would replace the attempt of an open window at the server
	const isWanted = async () => {
		const age = Date.now() - ((await noteItem.getValue())?.at ?? 0);
		// A page which was closed has left its note
		return age < 0 || age > NOTE_MS;
	};
	await pass(origin, { isWanted, again: true });
	// `enter` asks the background, which does not hear itself
	await syncInUse();
}
