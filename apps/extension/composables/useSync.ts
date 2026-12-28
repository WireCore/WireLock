import { computed, shallowRef, triggerRef, watch } from 'vue';
import {
	finishSync,
	restoredVaults,
	sendMissingKeys,
	sortMerges,
} from '../utils/afterSync';
import {
	orgReportItem,
	retryRenewal,
	syncOrgKeys,
	type OrgKeyReport,
} from '../utils/orgKeys';
import { VAULT, StorageError } from '../utils/records';
import { restoreLater } from '../utils/recovery';
import { report } from '../utils/report';
import {
	changedMarks,
	changedRecords,
	conflictKey,
	createReplicaStore,
	discardChanges,
	hiddenChanges,
	mergingVaults,
	readPending,
	serverArea,
	type Pending,
} from '../utils/serverArea';
import { askForSync, syncInUse, updateStatus } from '../utils/syncRunner';
import { storedMethod } from '../utils/vault';
import { useAuth, type Opened } from './useAuth';
import { useServer } from './useServer';

const { userKey, accountId } = useAuth();
const { status, start: startServer } = useServer();

// Singletons per page
const _pending = shallowRef<Pending>({});
const _conflicts = shallowRef<string[]>([]);
const _report = shallowRef<OrgKeyReport | null>(null);
const _stale = computed(() => _report.value?.stale ?? []);
const _warnings = computed(() => _report.value?.warnings ?? []);
const _waiting = computed(() => _report.value?.waiting ?? []);
const _unproven = computed(() => _report.value?.unproven ?? []);
// By this page, right now
const _renewing = shallowRef<{ vault: string; done: number; all: number }>();
let started: Promise<void> | undefined;

// By `wl1:` key: changes in vaults without access any more, as of the last sync
const _found = shallowRef<string[]>([]);
const _hidden = computed(() =>
	_found.value.filter((key) => Object.hasOwn(_pending.value, key))
);
const _count = computed(
	() => Object.keys(_pending.value).length - _hidden.value.length
);
const _shownConflicts = computed(() =>
	_conflicts.value.filter((key) => !_hidden.value.includes(key))
);
// By `wl1:` key: changes which wait for a higher right
const _refused = computed(() =>
	Object.entries(status.value.refused ?? {}).flatMap(([key, code]) =>
		code === 'A-NATR' && Object.hasOwn(_pending.value, key) ? [key] : []
	)
);
// Those which a merge still needs come later: the same question would come back
const _here = shallowRef(new Set<string>());
const _merging = computed(() => mergingVaults(_pending.value));
const settledVaults = (ids: string[] = [], merging = _merging.value) =>
	ids.filter((id) => _here.value.has(id) && !merging.has(id));
const _toConfirm = computed(() => settledVaults(status.value.toConfirm));
const _lostVaults = computed(() => {
	const { lostVaults = [] } = status.value;
	// The version of a vault which the server has no more is no question
	const others = Object.entries(_pending.value).filter(
		([key]) => !lostVaults.some((id) => key === VAULT + id)
	);
	return settledVaults(lostVaults, mergingVaults(Object.fromEntries(others)));
});

// Those of the last sync which are still here: one may be deleted since
async function readVaults() {
	const { toConfirm = [], lostVaults = [] } = status.value;
	const keys = [...toConfirm, ...lostVaults].map((id) => VAULT + id);
	const stored = await serverArea.get(keys);
	_here.value = new Set(
		Object.keys(stored).map((key) => key.slice(VAULT.length))
	);
}

async function readConflicts() {
	const names = new Map(
		Object.entries(_pending.value)
			.filter(([, { theirs }]) => theirs)
			.map(([key]) => [conflictKey(key), key])
	);
	const found = await browser.storage.local.get([...names.keys()]);
	const open = Object.keys(found).map((name) => names.get(name)!);
	// One which was deleted here since is no question: the next sync decides
	const stored = await serverArea.get(open);
	_conflicts.value = open.filter((key) => key in stored);
}

let lastHidden = 0;
async function readHidden() {
	const turn = ++lastHidden;
	const found = await hiddenChanges(_pending.value);
	if (turn === lastHidden) _found.value = found;
}

// By `wl1:` key. Only once the server was emptied: before that, a sync may
// still bring what they need.
const _notOpening = shallowRef<string[]>([]);
let lastRead = 0;
async function readNotOpening() {
	const turn = ++lastRead;
	let found: string[] = [];
	if (status.value.stopped && userKey.value && accountId.value)
		({ closed: found } = await sortMerges(
			await createReplicaStore().read(),
			{ userKey: userKey.value, accountId: accountId.value }
		));
	if (turn === lastRead) _notOpening.value = found;
}

const hasWork = () =>
	Object.values(_pending.value).some(({ theirs }) => theirs) ||
	Object.values(status.value.refused ?? {}).includes('EX') ||
	restoredVaults(status.value, new Map(Object.entries(_pending.value)))
		.length > 0 ||
	status.value.keys === 'missing';

// One at a time. Called meanwhile, it runs once more, and both calls wait for that.
function inTurn(task: (opened: Opened) => Promise<unknown>) {
	let running: Promise<void> | undefined;
	let again = false;
	const run = async () => {
		do {
			again = false;
			if (!userKey.value) return;
			if ((await storedMethod()) !== 'server') return;
			if (!userKey.value || !accountId.value) return;
			await task({ userKey: userKey.value, accountId: accountId.value });
		} while (again);
	};
	return (): Promise<void> => {
		if (running) again = true;
		return (running ??= run()
			.catch(report)
			.finally(() => (running = undefined)));
	};
}

// What needs the keys, once this page has them
const finish = inTurn(async (opened) => {
	if (hasWork()) await finishSync(opened);
});
// Apart from it: a renewal can take minutes, and no merge has to wait for that
const passKeys = inTurn((opened) => {
	// It has to be the same unlock all the time
	const isOpen = () => userKey.value === opened.userKey;
	return syncOrgKeys(opened, isOpen, (vault, done, all) => {
		_renewing.value = { vault, done, all };
	}).finally(() => (_renewing.value = undefined));
});
// Neither has to wait for the other
const restoreOld = inTurn((opened) =>
	restoreLater(opened, () => userKey.value === opened.userKey)
);
const goOn = () =>
	finish().then(() => {
		void restoreOld();
		return passKeys();
	});
// A sync with what follows from it, but not the pass over the keys
const syncAll = () => syncInUse().then(finish);

// The server has no keys, and the user wants this account to get the vaults
async function uploadVaults(): Promise<void> {
	if (!userKey.value || !accountId.value) throw new StorageError('locked');
	const opened = { userKey: userKey.value, accountId: accountId.value };
	await sendMissingKeys(createReplicaStore(), opened, true);
}

// Tries to renew the stale keys of an organisation again, whatever they wait for. Ends
// once that is done.
async function renewNow(org: string): Promise<void> {
	if (!userKey.value || !accountId.value) throw new StorageError('locked');
	const opened = { userKey: userKey.value, accountId: accountId.value };
	await retryRenewal(opened, org);
	await refreshKeys();
}
// What follows from a change in an organisation comes with a sync. The pass over the
// keys goes on by itself, and what it finds comes with its report.
async function refresh(): Promise<void> {
	await syncAll();
	void passKeys();
}
// Ends with the pass, which can take minutes: nothing may wait for this which the
// user cannot leave
const refreshKeys = () => syncAll().then(passKeys);

// Writes them into what is known: with thousands of them, a sync changes only a
// few at a time
function follow(marks: ReturnType<typeof changedMarks>) {
	for (const [key, mark] of marks)
		if (mark) Reflect.set(_pending.value, key, mark);
		else Reflect.deleteProperty(_pending.value, key);
	triggerRef(_pending);
}

async function load() {
	// What comes while the queue is read for the first time
	let early: ReturnType<typeof changedMarks> | undefined = [];
	browser.storage.onChanged.addListener((changes, area) => {
		if (area !== 'local') return;
		const marks = changedMarks(changes);
		if (marks.length > 0) {
			early?.push(...marks);
			follow(marks);
			void goOn();
		}
		if (
			marks.length > 0 ||
			Object.keys(changes).some((key) =>
				key.startsWith('srv:conflict:')
			) ||
			changedRecords(changes).some((key) =>
				_conflicts.value.includes(key)
			)
		)
			void readConflicts().catch(report);
		if (changedRecords(changes).some((key) => key.startsWith(VAULT)))
			void readVaults().catch(report);
	});
	orgReportItem.watch((now) => (_report.value = now));
	_report.value = await orgReportItem.getValue();
	watch([status, userKey], () => void goOn());
	watch(status, () => void readVaults().catch(report));
	// Not with each change of the queue: only a sync takes a vault away
	watch(status, () => void readHidden().catch(report));
	watch(
		[_pending, status, userKey],
		() => void readNotOpening().catch(report)
	);
	await startServer();
	_pending.value = await readPending();
	follow(early);
	early = undefined;
	await Promise.all([readConflicts(), readVaults(), readHidden()]);
	void goOn();
}

// Once per page. Also asks the background for a sync, as a page opens.
function start(): Promise<void> {
	return (started ??= load().then(async () => {
		if ((await storedMethod()) === 'server') void askForSync();
	}));
}

// The user has seen that a vault deleted here is back, whatever comes next
const dismissReturned = (vaultId: string): Promise<void> =>
	updateStatus((now) => ({
		...now,
		toConfirm: now.toConfirm?.filter((id) => id !== vaultId),
	}));

// The user has seen what the sync has told
const dismiss = (told: 'lost' | 'unmoved' | 'undone'): Promise<void> =>
	updateStatus((now) => ({ ...now, [told]: [] }));

// Gives them up. A sync may bring back a vault whose id waited for that.
async function discard(keys: string[]): Promise<void> {
	await discardChanges(keys);
	void askForSync(true);
}

export function useSync() {
	return {
		start,
		// Changes which the server does not have yet
		pendingCount: _count,
		// `wl1:` keys of entries and vaults which only the user can merge
		conflicts: _shownConflicts,
		hidden: _hidden,
		refused: _refused,
		dismiss,
		discard,
		// Those with a version of another device which will never open here
		notOpening: _notOpening as Readonly<typeof _notOpening>,
		// Ids of vaults deleted here which are back
		toConfirm: _toConfirm,
		dismissReturned,
		// Ids of vaults which the server has no more, with something in them here
		// that is never sent
		lostVaults: _lostVaults,
		// Merges what needs no user, as after each sync
		finish,
		uploadVaults,
		// Keys of organisations which are not renewed yet: `hintOf`
		stale: _stale,
		// What the user has to look at, and the ids of the organisations where somebody
		// else has to pass on a key
		warnings: _warnings,
		waitingOrgs: _waiting,
		unproven: _unproven,
		refresh,
		refreshKeys,
		renewing: _renewing as Readonly<typeof _renewing>,
		renewNow,
		// Throws what `runSync` throws; `null` as in `syncInUse`
		syncNow: syncInUse,
	};
}
