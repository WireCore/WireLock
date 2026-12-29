// The check of the links, in this page. It asks nothing unless the user has switched it on,
// which is the access to all sites itself, and starts a run.
import { computed, ref, shallowRef, watch } from 'vue';
import type { Bookmark } from '../types/items';
import { byOrder } from '../utils/items';
import {
	addressOf,
	checkUrl,
	isPublic,
	linksItem,
	withLinksLock,
	type LinkAnswer,
	type LinkResult,
} from '../utils/linkCheck';
import { report } from '../utils/report';
import { permissionOf } from '../utils/server';
import { askForSync } from '../utils/syncRunner';
import { _items, load } from './itemStore';
import { useAuth } from './useAuth';
import { useServer } from './useServer';

const EVERYWHERE = { origins: ['http://*/*', 'https://*/*'] };
const AT_ONCE = 6;

// `elsewhere`: another page is at it
type Outcome = 'done' | 'offline' | 'stopped' | 'elsewhere' | 'failed';

const { accountId } = useAuth();
const { login, start: startServer } = useServer();

// Singletons per page: a run goes on in another view
const isOn = ref(false);
const isServerCut = ref(false);
const progress = shallowRef<{ done: number; total: number } | null>(null);
const outcome = ref<Outcome>();
const stored = shallowRef<Record<string, LinkResult>>({});
let running: AbortController | undefined;
let started: Promise<void> | undefined;

const bookmarks = computed(() =>
	_items.value.filter((i): i is Bookmark => i.type === 'bookmark')
);
const checkable = computed(() =>
	bookmarks.value.filter((i) => isPublic(i.url))
);
const skipped = computed(() => bookmarks.value.length - checkable.value.length);
const results = computed(() => {
	const byId = new Map(Object.entries(stored.value));
	return checkable.value
		.flatMap((item) => {
			const result = byId.get(item.id);
			return result ? [{ item, ...result }] : [];
		})
		.sort((a, b) => byOrder(a.item, b.item));
});
// New or changed since the last run
const unchecked = computed(() => checkable.value.length - results.value.length);
const checkedAt = computed(() =>
	results.value.reduce((last, { at }) => Math.max(last, at), 0)
);

const stop = () => running?.abort();
watch(accountId, stop, { flush: 'sync' });
watch(isOn, (on) => !on && stop(), { flush: 'sync' });

async function refresh() {
	const server = login.value && permissionOf(login.value.origin);
	isOn.value = await browser.permissions.contains(EVERYWHERE);
	isServerCut.value =
		!!server && !(await browser.permissions.contains(server));
}

async function listen() {
	await startServer();
	const change = () => void refresh().catch(report);
	browser.permissions.onAdded.addListener(change);
	browser.permissions.onRemoved.addListener(change);
	watch(login, change);
	linksItem.watch((value) => (stored.value = value ?? {}));
	stored.value = await linksItem.getValue();
}

// For each look at the view: the user can take the access back in the browser
async function start() {
	await (started ??= listen());
	await refresh();
}

// Call these three first thing in a click, before any `await`: else the browser does
// not ask
const turnOn = () => browser.permissions.request(EVERYWHERE).then(refresh);

// Chromium takes the access to the server along with that to all sites, also if it was
// given before, and Firefox does not keep one which was given meanwhile. So it is asked
// for again, in the same click and after the other one has gone.
async function turnOff() {
	stop();
	const removed = browser.permissions.remove(EVERYWHERE);
	const kept = login.value && allowServer();
	await removed.finally(() => kept);
	await refresh();
}

async function allowServer() {
	await browser.permissions
		.request(permissionOf(login.value!.origin))
		.catch(report);
	await refresh();
	if (!isServerCut.value) void askForSync(true);
}

const isOffline = () => navigator.onLine === false;

async function check(signal: AbortSignal): Promise<Outcome> {
	const byAddress = Map.groupBy(checkable.value, ({ url }) => addressOf(url));
	const found = new Map<string, LinkAnswer>();
	const show = () =>
		(progress.value = { done: found.size, total: byAddress.size });
	show();
	// One worker at a time has a host, so it gets one request after the other
	const hosts = [
		...Map.groupBy(
			byAddress.keys(),
			(address) => new URL(address).hostname
		).values(),
	];
	let wentOffline = isOffline();
	async function work() {
		for (let next = hosts.shift(); next; next = hosts.shift())
			for (const address of next) {
				if ((wentOffline ||= isOffline())) return;
				found.set(address, await checkUrl(address, signal));
				show();
			}
	}
	await Promise.all(Array.from({ length: AT_ONCE }, work));
	const answers = [...found.values()];
	if (
		wentOffline ||
		isOffline() ||
		(answers.length > 0 && answers.every((i) => i.state === 'silent'))
	)
		return 'offline';
	await withLinksLock(async () => {
		// What has changed since is not what was asked. What changes from here on drops
		// its result after this one is written: `dropResults`.
		await load();
		signal.throwIfAborted();
		const at = Date.now();
		const checked = checkable.value.flatMap(({ id, url }) => {
			const answer = found.get(addressOf(url));
			return answer ? [[id, { ...answer, at }] as const] : [];
		});
		stored.value = {
			...(await linksItem.getValue()),
			...Object.fromEntries(checked),
		};
		await linksItem.setValue(stored.value);
	});
	return 'done';
}

async function run() {
	if (running) return;
	const { signal } = (running = new AbortController());
	outcome.value = undefined;
	progress.value = { done: 0, total: 0 };
	try {
		await refresh();
		if (!isOn.value) return;
		outcome.value = await navigator.locks.request(
			'wirelock-linkrun',
			{ ifAvailable: true },
			async (lock) => (lock ? check(signal) : 'elsewhere')
		);
	} catch (error) {
		outcome.value = signal.aborted ? 'stopped' : 'failed';
		if (!signal.aborted) report(error);
	} finally {
		running = undefined;
		progress.value = null;
	}
}

export const useLinkCheck = () => ({
	start,
	isOn,
	isServerCut,
	progress,
	outcome,
	results,
	checkedAt,
	skipped,
	unchecked,
	turnOn,
	turnOff,
	allowServer,
	run,
	stop,
});
