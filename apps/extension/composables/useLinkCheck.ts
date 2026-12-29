// The check of the links, in this page. It asks nothing unless the user has switched it on,
// which is the access to all sites itself, and starts a run.
import { computed, ref, shallowRef, watch } from 'vue';
import type { Bookmark } from '../types/items';
import { byOrder } from '../utils/items';
import {
	addressOf,
	canCheck,
	checkUrl,
	linksItem,
	withLinksLock,
	type LinkAnswer,
	type LinkResult,
} from '../utils/linkCheck';
import { report } from '../utils/report';
import { _items, load } from './itemStore';
import { useAuth } from './useAuth';
import { useServer } from './useServer';

const EVERYWHERE = { origins: ['http://*/*', 'https://*/*'] };
const AT_ONCE = 6;
// So often a run stores what it has, as WireLock may lock itself meanwhile. By time, as
// each step reads all entries again: the work stays small with many, the loss as well.
const STEP = 10_000;

// `elsewhere`: another page is at it. `lost`: something has answered, but not all the time.
type Outcome =
	| 'done'
	| 'offline'
	| 'unanswered'
	| 'lost'
	| 'stopped'
	| 'elsewhere'
	| 'failed';

const { accountId, refreshSession } = useAuth();
const { login, start: startServer, checkAccess, allowServer } = useServer();

// Singletons per page: a run goes on in another view
const isOn = ref(false);
const progress = shallowRef<{ done: number; total: number } | null>(null);
const outcome = ref<Outcome>();
const stored = shallowRef<Record<string, LinkResult>>({});
let running: AbortController | undefined;
let started: Promise<void> | undefined;

const bookmarks = computed(() =>
	_items.value.filter((i): i is Bookmark => i.type === 'bookmark')
);
const checkable = computed(() =>
	bookmarks.value.filter((i) => canCheck(i.url))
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
// New, changed, or not reached yet
const unchecked = computed(() => checkable.value.length - results.value.length);
const checkedAt = computed(() =>
	results.value.reduce((last, { at }) => Math.max(last, at), 0)
);
// A run which has ended early leaves older results beside its own
const oldestAt = computed(() =>
	results.value.reduce((first, { at }) => Math.min(first, at), Infinity)
);

const stop = () => running?.abort();
watch(accountId, stop, { flush: 'sync' });
watch(isOn, (on) => !on && stop(), { flush: 'sync' });

async function refresh() {
	isOn.value = await browser.permissions.contains(EVERYWHERE);
	await checkAccess();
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

// Call these two first thing in a click, before any `await`: else the browser does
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

const isOffline = () => navigator.onLine === false;

// Call it for what is known to be true. Rejects without writing once `signal` ends the run.
async function store(found: Map<string, LinkAnswer>, signal: AbortSignal) {
	// Locks this page if the time is up, which ends the run, and never extends it
	await refreshSession(false);
	signal.throwIfAborted();
	await withLinksLock(async () => {
		// What has changed since is not what was asked. What changes from here on drops
		// its result after this one is written: `dropResults`.
		await load();
		const before = await linksItem.getValue();
		const at = Date.now();
		const checked = checkable.value.flatMap(({ id, url }) => {
			const answer = found.get(addressOf(url));
			return answer ? [[id, { ...answer, at }] as const] : [];
		});
		const after = { ...before, ...Object.fromEntries(checked) };
		// Nothing is awaited in between
		signal.throwIfAborted();
		await linksItem.setValue(after);
		stored.value = after;
	});
}

// What a run has heard and not stored yet. Silence counts only once something has answered
// after it: before that, the connection may be what is gone.
function listenTo(
	ask: (address: string, host: string) => Promise<LinkAnswer | undefined>,
	busy: Set<string>
) {
	const found = new Map<string, LinkAnswer>();
	const silent = new Map<string, LinkAnswer>();
	// The last address which has answered, of the last two hosts: one may close itself
	const answered = new Map<string, string>();
	// Questions which nobody has answered: the connection was gone
	let failures = 0;
	let isProving = false;

	function keep(address: string, answer: LinkAnswer) {
		if (answer.state === 'silent') {
			silent.set(address, answer);
			return;
		}
		for (const [before, silence] of silent) found.set(before, silence);
		silent.clear();
		found.set(address, answer);
		const { hostname } = new URL(address);
		answered.delete(hostname);
		answered.set(hostname, address);
		if (answered.size > 2) answered.delete([...answered.keys()][0]);
	}

	// Says whether it could ask, which it cannot offline
	async function hear(address: string, host: string): Promise<boolean> {
		const before = failures;
		const answer = await ask(address, host);
		if (!answer) return false;
		// Asked before a failure, so its silence may be that of the connection
		if (answer.state !== 'silent' || failures === before)
			keep(address, answer);
		return true;
	}

	// Is the connection still there? Says whether it has asked. A silence here is no result
	// of the address, as it has answered before.
	async function prove(): Promise<boolean> {
		if (silent.size === 0 || answered.size === 0 || isProving) return false;
		isProving = true;
		const [first] = silent.keys();
		const hosts = [...answered].reverse();
		let asked = 0;
		let unanswered = 0;
		for (const [host, address] of hosts) {
			// Another one has answered meanwhile, and is perhaps being stored
			if (!silent.has(first)) break;
			if (busy.has(host)) continue;
			asked++;
			const answer = await ask(address, host);
			if (answer?.state !== 'silent') {
				if (answer) keep(address, answer);
				break;
			}
			unanswered++;
		}
		isProving = false;
		// A later answer says nothing about what was asked until now
		if (unanswered === hosts.length && silent.has(first)) {
			failures++;
			silent.clear();
		}
		return asked > 0;
	}

	const outcome = (): Outcome => {
		if (silent.size === 0 && failures === 0) return 'done';
		return answered.size > 0 ? 'lost' : 'unanswered';
	};
	return { found, hear, prove, outcome };
}

async function check(signal: AbortSignal): Promise<Outcome> {
	const byId = new Map(Object.entries(stored.value));
	// First what has no result, then the oldest: a run goes on where the last one ended
	const queue = [...Map.groupBy(checkable.value, ({ url }) => addressOf(url))]
		.map(([address, items]) => ({
			address,
			host: new URL(address).hostname,
			at: Math.min(...items.map(({ id }) => byId.get(id)?.at ?? 0)),
		}))
		.sort((a, b) => a.at - b.at);
	const total = queue.length;
	let done = 0;
	const show = () => (progress.value = { done, total });
	show();

	let wentOffline = isOffline();
	const busy = new Set<string>();
	// Nothing if the browser is offline: then no silence counts
	async function ask(address: string, host: string) {
		busy.add(host);
		const answer = await checkUrl(address, signal);
		busy.delete(host);
		wentOffline ||= isOffline();
		return wentOffline ? undefined : answer;
	}
	const { found, hear, prove, outcome } = listenTo(ask, busy);

	let savedAt = Date.now();
	let saving = Promise.resolve();
	async function save() {
		const step = new Map(found);
		found.clear();
		if (step.size > 0) await store(step, signal);
		// With very many entries a step takes seconds itself
		savedAt = Date.now();
	}

	async function work() {
		for (;;) {
			// Nothing new is asked while the entries are locked
			await saving;
			if ((wentOffline ||= isOffline())) return;
			// Whoever has the host of the rest goes on with it
			const next = queue.findIndex(({ host }) => !busy.has(host));
			if (next < 0) return;
			const [{ address, host }] = queue.splice(next, 1);
			if (!(await hear(address, host))) return;
			done++;
			show();
			await saving;
			if (Date.now() - savedAt < STEP) continue;
			// Nothing but silence since the last step. If nobody could be asked, the next
			// one which gets here tries again.
			if (found.size === 0 && !(await prove())) continue;
			savedAt = Date.now();
			saving = saving.then(save);
		}
	}
	await Promise.all(Array.from({ length: AT_ONCE }, work));
	// Those which wait for 15 seconds often come last
	if (!wentOffline) await prove();
	if (wentOffline || isOffline()) return 'offline';
	await save();
	return outcome();
}

async function run() {
	if (running) return;
	const own = (running = new AbortController());
	const { signal } = own;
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
		// After a failure the others would go on asking
		own.abort();
		running = undefined;
		progress.value = null;
	}
}

export const useLinkCheck = () => ({
	start,
	isOn,
	progress,
	outcome,
	results,
	checkedAt,
	oldestAt,
	skipped,
	unchecked,
	turnOn,
	turnOff,
	run,
	stop,
});
