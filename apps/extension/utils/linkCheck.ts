// Whether the pages of bookmarks still answer. Only `useLinkCheck.ts` asks them.
import { storage } from 'wxt/utils/storage';
import { ITEM } from './records';

export type LinkState = 'ok' | 'gone' | 'silent';
export interface LinkAnswer {
	state: LinkState;
	status?: number;
}
export type LinkResult = LinkAnswer & { at: number };

const TIMEOUT = 15_000;

// By the id of the entry, never with an address or a title
export const linksItem = storage.defineItem<Record<string, LinkResult>>(
	'local:links',
	{ fallback: {} }
);
// For each change of it. The entries are locked inside, never the other way round.
export const withLinksLock = <T>(task: () => Promise<T>): Promise<T> =>
	navigator.locks.request('wirelock-links', task);

// What is asked for: a login in the address stays here, and `fetch` would refuse it
export function addressOf(url: string): string {
	const address = new URL(url);
	address.username = address.password = address.hash = '';
	return address.href;
}

function isPublicIPv4(host: string): boolean {
	const [a, b] = host.split('.').map(Number);
	return !(
		[0, 10, 127].includes(a) ||
		(a === 100 && b >= 64 && b < 128) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b < 32) ||
		(a === 192 && b === 168) ||
		a >= 224
	);
}

// What answers only at home is not asked: a request could do something there
export function isPublic(url: string): boolean {
	// `URL` writes every form of an IP address in the same way
	const { protocol = '', hostname = '' } = URL.parse(url) ?? {};
	if (!/^https?:$/.test(protocol)) return false;
	const host = hostname.replace(/\.$/, '');
	// All public addresses begin with 2 or 3
	if (host.startsWith('[')) return /^\[[23][\da-f]{3}:/.test(host);
	if (/^[\d.]+$/.test(host)) return isPublicIPv4(host);
	return (
		host.includes('.') &&
		!/\.(localhost|local|internal|lan)$|(^|\.)(home\.arpa|fritz\.box)$/.test(
			host
		)
	);
}

// These the browser closes to every extension, whatever access it has: they would look
// silent. The default of `extensions.webextensions.restrictedDomains` in Firefox, and in
// Chromium `CreateCorsOriginAccessBlockList`, which also counts for subdomains.
const CLOSED_IN_FIREFOX = [
	'accounts-static.cdn.mozilla.net',
	'accounts.firefox.com',
	'addons.cdn.mozilla.net',
	'addons.mozilla.org',
	'api.accounts.firefox.com',
	'content.cdn.mozilla.net',
	'discovery.addons.mozilla.org',
	'oauth.accounts.firefox.com',
	'profile.accounts.firefox.com',
	'support.mozilla.org',
	'sync.services.mozilla.com',
];
function isClosed(url: string): boolean {
	const host = new URL(url).hostname.replace(/\.$/, '');
	return import.meta.env.CHROME
		? /(^|\.)(chrome|chromewebstore)\.google\.com$/.test(host)
		: CLOSED_IN_FIREFOX.includes(host);
}

export const canCheck = (url: string): boolean =>
	isPublic(url) && !isClosed(url);

// Some servers know only GET
const ASK_AGAIN = [404, 405, 410, 501];

// Rejects only once `signal` ends it
export async function checkUrl(
	url: string,
	signal: AbortSignal
): Promise<LinkAnswer> {
	async function ask(method: 'HEAD' | 'GET'): Promise<number | undefined> {
		const answered = new AbortController();
		try {
			const { status } = await fetch(addressOf(url), {
				method,
				// Where the extension has no access after all this sends nothing. `cors`
				// would send its origin there, in Firefox a lasting id of this browser.
				mode: 'same-origin',
				credentials: 'omit',
				referrerPolicy: 'no-referrer',
				cache: 'no-store',
				redirect: 'follow',
				signal: AbortSignal.any([
					signal,
					answered.signal,
					AbortSignal.timeout(TIMEOUT),
				]),
			});
			return status;
		} catch {
			signal.throwIfAborted();
			return undefined;
		} finally {
			// Its body may never end
			answered.abort();
		}
	}
	let status = await ask('HEAD');
	if (status === undefined || ASK_AGAIN.includes(status))
		status = await ask('GET');
	if (status === undefined) return { state: 'silent' };
	return { state: [404, 410].includes(status) ? 'gone' : 'ok', status };
}

// For the background, which hears of every change, also by the popup or a sync. It
// cannot tell a new address from a new title: either way the result goes.
export async function dropResults(
	changes: Record<string, { oldValue?: unknown; newValue?: unknown }>
): Promise<void> {
	const contentOf = (record: unknown) =>
		(record as { d?: string } | null | undefined)?.d;
	const changed = Object.entries(changes)
		.filter(
			([key, { oldValue, newValue }]) =>
				[ITEM, `srv:${ITEM}`].some((start) => key.startsWith(start)) &&
				oldValue &&
				contentOf(oldValue) !== contentOf(newValue)
		)
		.map(([key]) => key.slice(key.lastIndexOf(':') + 1));
	if (changed.length === 0) return;
	const ids = new Set(changed);
	await withLinksLock(async () => {
		const results = Object.entries(await linksItem.getValue());
		const left = results.filter(([id]) => !ids.has(id));
		if (left.length < results.length)
			await linksItem.setValue(Object.fromEntries(left));
	});
}
