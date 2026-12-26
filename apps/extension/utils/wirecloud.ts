// The sign-in through WireCloud, in a window of the browser. The server speaks to
// WireCloud; what comes back here is a code of the server.
import { ApiError, Unreachable } from '@wirelock/client';
import { randomId, toBase64Url } from '@wirelock/core';
import { storage } from 'wxt/utils/storage';
import { enter } from './enter';
import { StorageError } from './records';
import { report } from './report';
import { confirmFresh, loginItem, redeemCode, type Login } from './server';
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

// The attempt with a window which counts, in whatever page. Never the verifier.
const attemptItem = storage.defineItem<{ id: string; window?: number }>(
	'session:srv:attempt'
);

// Chrome allows one window at a time, and it outlives the page which opened it
async function endAttempt(): Promise<void> {
	const { window } = (await attemptItem.getValue()) ?? {};
	await attemptItem.removeValue();
	if (window !== undefined) await closeWindow(window);
}
// The user may have closed it
const closeWindow = (id: number) => browser.windows.remove(id).catch(() => {});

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

interface Pass {
	interactive: boolean;
	// Asked after each wait
	isWanted: () => Promise<boolean>;
	// Only for the login which is stored
	again?: boolean;
}

async function pass(
	origin: string,
	{ interactive, isWanted, again }: Pass
): Promise<void> {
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
	});
	const stopIfUnwanted = async () => {
		if (!(await isWanted())) throw new CloudError('cancelled');
	};
	await stopIfUnwanted();
	const back = await browser.identity
		.launchWebAuthFlow({
			url: `${origin}/api/v1/auth/wirecloud/start?${query}`,
			interactive,
		})
		.catch(async (error: unknown) => {
			await stopIfUnwanted();
			throw new CloudError(
				CLOSED.test(String(error)) ? 'cancelled' : 'failed'
			);
		});
	await stopIfUnwanted();
	const { email, token } = await redeemCode(
		origin,
		readCode(back, state),
		verifier
	).catch((error: unknown) => {
		throw error instanceof ApiError && error.code === 'WC-CD'
			? new CloudError('failed')
			: error;
	});
	await enter({ origin, email, token, cloud: true }, async (now, isMine) => {
		await stopIfUnwanted();
		// The user has signed out or in meanwhile
		if (!interactive && !isExpired(now)) throw new CloudError('cancelled');
		if (!again || isMine) return;
		// Without a click, the server has to know the copy as well
		if (now.email !== email || (!interactive && (await copyAccountId())))
			throw new StorageError('otherAccount');
	});
}

// Call in a click. `origin`: the server which the user saw. Ends an attempt which
// is still open. `signal`: the user does not wait any longer. `again`: only for
// the login which is stored.
export async function signInWithCloud(
	origin: string,
	{ signal, again }: { signal?: AbortSignal; again?: boolean } = {}
): Promise<void> {
	if ((await loginItem.getValue())?.origin !== origin)
		throw new Error('Not connected');
	const id = randomId();
	await endAttempt();
	await attemptItem.setValue({ id });
	const isWanted = async () =>
		!signal?.aborted && (await attemptItem.getValue())?.id === id;
	let recorded = Promise.resolve();
	const end = async () => {
		await recorded;
		if ((await attemptItem.getValue())?.id === id) await endAttempt();
	};
	const abort = () => void end().catch(report);
	const { onCreated } = browser.windows;
	const opened = (window: { id?: number; type?: string }) => {
		if (window.type !== 'popup') return;
		onCreated.removeListener(opened);
		recorded = attemptItem
			.getValue()
			.then(async (now) => {
				if (now?.id === id)
					await attemptItem.setValue({ id, window: window.id });
				// Overtaken before it was there
				else await closeWindow(window.id!);
			})
			.catch(report);
	};
	signal?.addEventListener('abort', abort);
	onCreated.addListener(opened);
	try {
		await pass(origin, { interactive: true, isWanted, again });
	} finally {
		onCreated.removeListener(opened);
		signal?.removeEventListener('abort', abort);
		await end();
	}
}

// As `confirmFresh`, for either way of signing in: through WireCloud there is
// nothing to type, but it has to be the same login again
export async function confirmLogin(
	origin: string,
	password: string,
	code?: string
): Promise<'done' | 'code'> {
	const login = await loginItem.getValue();
	if (!login?.cloud || login.origin !== origin)
		return confirmFresh(origin, password, code);
	await signInWithCloud(origin, { again: true });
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
	const isWanted = async () => (await attemptItem.getValue()) === null;
	await pass(origin, { interactive: false, isWanted, again: true });
	// `enter` asks the background, which does not hear itself
	await syncInUse();
}
