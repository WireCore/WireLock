import { computed, shallowRef, watch } from 'vue';
import { finishSync } from '../utils/afterSync';
import { report } from '../utils/report';
import {
	PENDING,
	conflictKey,
	mergingVaults,
	readPending,
	type Pending,
} from '../utils/serverArea';
import { askForSync, runSync, updateStatus } from '../utils/syncRunner';
import { storedMethod } from '../utils/vault';
import { useAuth } from './useAuth';
import { useServer } from './useServer';

const { userKey, accountId } = useAuth();
const { status, start: startServer } = useServer();

// Singletons per page
const _pending = shallowRef<Pending>({});
const _conflicts = shallowRef<string[]>([]);
let started: Promise<void> | undefined;
let finishing: Promise<void> | undefined;
let again = false;

const _count = computed(() => Object.keys(_pending.value).length);
// Those which a merge still needs come later: the same question would come back
const _toConfirm = computed(() => {
	const merging = mergingVaults(_pending.value);
	return (status.value.toConfirm ?? []).filter((id) => !merging.has(id));
});

async function readConflicts() {
	const names = new Map(
		Object.entries(_pending.value)
			.filter(([, { theirs }]) => theirs)
			.map(([key]) => [conflictKey(key), key])
	);
	const found = await browser.storage.local.get([...names.keys()]);
	_conflicts.value = Object.keys(found).map((name) => names.get(name)!);
}

const hasWork = () =>
	Object.values(_pending.value).some(({ theirs }) => theirs) ||
	Object.values(status.value.refused ?? {}).includes('EX') ||
	status.value.keys === 'missing';

// What needs the keys, once this page has them
function finish(): Promise<void> {
	if (finishing) {
		again = true;
		return finishing;
	}
	const run = async () => {
		do {
			again = false;
			if (!userKey.value || !accountId.value || !hasWork()) return;
			if ((await storedMethod()) !== 'server') return;
			const opened = {
				userKey: userKey.value,
				accountId: accountId.value,
			};
			await finishSync(opened);
		} while (again);
	};
	return (finishing = run()
		.catch(report)
		.finally(() => (finishing = undefined)));
}

async function load() {
	browser.storage.onChanged.addListener((changes, area) => {
		if (area !== 'local') return;
		if (PENDING in changes) {
			// eslint-disable-next-line security/detect-object-injection -- a constant key
			_pending.value = (changes[PENDING].newValue ?? {}) as Pending;
			void finish();
		}
		if (
			PENDING in changes ||
			Object.keys(changes).some((key) => key.startsWith('srv:conflict:'))
		)
			void readConflicts().catch(report);
	});
	watch([status, userKey], () => void finish());
	await startServer();
	_pending.value = await readPending();
	await readConflicts();
	void finish();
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

export function useSync() {
	return {
		start,
		// Changes which the server does not have yet
		pendingCount: _count,
		// `wl1:` keys of entries and vaults which only the user can merge
		conflicts: _conflicts as Readonly<typeof _conflicts>,
		// Ids of vaults deleted here which are back
		toConfirm: _toConfirm,
		dismissReturned,
		// Throws what `runSync` throws; `null`: nobody is signed in
		syncNow: () => runSync(),
	};
}
