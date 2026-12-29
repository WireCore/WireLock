import { computed, effectScope, ref, shallowRef, watch } from 'vue';
import { withoutLogin } from '../utils/enter';
import { report } from '../utils/report';
import { askForSync } from '../utils/syncRunner';
import { useApp } from './useApp';
import { useItems } from './useItems';
import { useRecovery } from './useRecovery';
import { useServer } from './useServer';
import { useStorageMove } from './useStorageMove';
import { useSync } from './useSync';

export type Notice =
	// Deleted on the server, with something here which was never sent
	| 'stopped'
	| 'signedOut'
	| 'offline'
	// The user has taken the access to it back in the browser
	| 'noAccess'
	| 'otherAccount'
	// It has another key after a recovery, and only the new password opens that
	| 'recovered'
	// The account there is empty, and stays so by itself
	| 'noVaults'
	| 'deviceFull'
	| 'accountFull'
	| 'failing'
	| 'older'
	// A vault which was deleted, here or on another device
	| 'returned'
	| 'lostVault'
	// No access any more to a vault of an organisation
	| 'lostAccess'
	// Its right was lowered, and changes wait
	| 'noRight'
	// Sealed to a key from before a recovery
	| 'oldKey'
	// What was removed for good is back, or a move has left the entry
	| 'undone'
	| 'unmoved'
	// A key of an organisation is not the known one, or does not open
	| 'keys'
	// Only keys which an admin has given back after a recovery: usual after one
	| 'released'
	// The user has to choose between two versions
	| 'conflict'
	| 'refused'
	// Something waits until the user has compared a key
	| 'compare'
	// To or from the server, not finished
	| 'move';

// A shorter disturbance is none
const QUIET_MS = 10_000;
// The next try of the background comes too late to tell
const ASK_MS = 8_000;

function create() {
	const { savingMethod } = useApp();
	const { state, status, login, isServerCut, checkAccess } = useServer();
	const {
		pendingCount,
		conflicts: merges,
		notOpening,
		toConfirm,
		lostVaults,
		dismissReturned,
		uploadVaults,
		hidden,
		refused: withoutRight,
		dismiss,
		discard,
		warnings,
	} = useSync();
	const { openMove, isMoving } = useStorageMove();
	const { vaults, closedVaults, isLoaded } = useItems();
	const { start: startRecovery, alarm, isOpenHere } = useRecovery();
	void startRecovery();

	const isOffline = ref(false);
	let began: number | undefined;
	let timers: ReturnType<typeof setTimeout>[] = [];
	watch(
		() =>
			savingMethod.value === 'server' && state.value === 'offline'
				? (status.value.offlineSince ?? Infinity)
				: undefined,
		(since) => {
			timers.forEach(clearTimeout);
			timers = [];
			if (since === undefined) {
				began = undefined;
				isOffline.value = false;
				return;
			}
			began = Math.min(began ?? Date.now(), since);
			const left = began + QUIET_MS - Date.now();
			isOffline.value = left <= 0;
			if (left <= 0) return;
			timers.push(setTimeout(() => (isOffline.value = true), left));
			const ask = began + ASK_MS - Date.now();
			if (ask > 0 && navigator.onLine !== false)
				timers.push(setTimeout(() => void askForSync(true), ask));
		},
		{ immediate: true, flush: 'sync' }
	);

	// Waits behind a warning about a key: the view of the keys shows it all the same
	const isCutOff = computed(() => isOffline.value && isServerCut.value);

	// Each try changes the status
	watch([status, login], () => void checkAccess().catch(report), {
		immediate: true,
	});

	// Usually an unlocked page creates them again at once
	const isEmpty = ref(false);
	let wait: ReturnType<typeof setTimeout> | undefined;
	watch(
		() => status.value.keys === 'missing',
		(value) => {
			clearTimeout(wait);
			isEmpty.value = false;
			if (value)
				wait = setTimeout(() => (isEmpty.value = true), QUIET_MS);
		},
		{ immediate: true, flush: 'sync' }
	);

	// By `wl1:` key. During a move there the server is not in use yet.
	const conflicts = computed(
		() =>
			new Set(
				savingMethod.value === 'server'
					? merges.value.filter(
							(key) => !notOpening.value.includes(key)
						)
					: []
			)
	);
	// `keepHere` leaves these versions behind
	const notKept = computed(() => notOpening.value.length > 0);

	// By `wl1:` key: the changes put off until this page is opened again
	const later = shallowRef(new Set<string>());
	const isNew = (keys: string[]) => keys.some((key) => !later.value.has(key));

	// Somebody wants a new access to the account. It shows beside the notice, as a server
	// can invent one, and must not hide anything with it. Another one is new.
	const alarmKey = computed(() => `asked ${alarm.value?.publicKey}`);
	const asksAccess = computed(
		() =>
			savingMethod.value === 'server' &&
			!!alarm.value &&
			isNew([alarmKey.value])
	);
	const putOffAccess = () =>
		void (later.value = new Set([...later.value, alarmKey.value]));

	// Each names its key, so another one for the same person is new
	const toCheck = computed(() => {
		const isNewOne = (warning: object) =>
			!later.value.has(JSON.stringify(warning));
		const open = warnings.value.filter(isNewOne);
		return {
			keys: open.filter(({ reason }) => reason !== 'confirm'),
			compare: open.filter(({ reason }) => reason === 'confirm'),
		};
	});

	// The old access still opens these, and what was never sent is only here
	const lostClosed = computed(() =>
		lostVaults.value.filter((id) => closedVaults.value.includes(id))
	);
	// One which does not open may do so once the keys of the organisations are settled
	const lostHere = computed(() => {
		// Which of them open is not known yet
		if (!isLoaded.value) return [];
		const isSettled = warnings.value.every(
			({ reason }) => reason === 'confirm' || reason === 'closedVault'
		);
		return lostVaults.value.filter(
			(id) =>
				!closedVaults.value.includes(id) &&
				(isSettled || vaults.value.some((vault) => vault.id === id))
		);
	});

	// The one which matters most: first what keeps everything from getting
	// through, then a whole vault, then single entries. A conflict comes before a refused
	// one, as it can be solved at once.
	const notice = computed<Notice | undefined>(() => {
		if (savingMethod.value !== 'server')
			return openMove.value && !isMoving.value ? 'move' : undefined;
		if (status.value.stopped) return 'stopped';
		if (state.value === 'signedOut') return 'signedOut';
		const hasKeyWarning = toCheck.value.keys.some(
			({ reason }) => reason !== 'released'
		);
		if (isOffline.value) {
			if (!isCutOff.value) return 'offline';
			return hasKeyWarning ? 'keys' : 'noAccess';
		}
		const { keys, error, failures = 0, refused = {} } = status.value;
		const { lost = [], undone = [], unmoved = [] } = status.value;
		const codes = Object.values(refused);
		if (keys === 'other') return 'otherAccount';
		if (keys === 'recovered') return 'recovered';
		if (isEmpty.value) return 'noVaults';
		if (error === 'deviceFull') return 'deviceFull';
		if (codes.includes('S-FL')) return 'accountFull';
		// The first may be over with the next try, and `RL` always is
		if (error && error !== 'RL' && error !== 'A-UA' && failures > 1)
			return 'failing';
		if (keys === 'older') return 'older';
		if (toConfirm.value.length > 0) return 'returned';
		if (lostHere.value.length > 0) return 'lostVault';
		const hasLostClosed =
			lostClosed.value.length > 0 &&
			isNew(['oldKey', ...lostClosed.value]);
		if (toCheck.value.keys.length > 0) {
			// Never hides a real warning
			if (hasKeyWarning) return 'keys';
			return hasLostClosed ? 'oldKey' : 'released';
		}
		if (conflicts.value.size > 0) return 'conflict';
		if (codes.includes('V-IP')) return 'refused';
		if (lost.length > 0 || isNew(hidden.value)) return 'lostAccess';
		if (isNew(withoutRight.value)) return 'noRight';
		if (
			((codes.includes('S-SL') && !isOpenHere.value) ||
				closedVaults.value.length > 0) &&
			isNew(['oldKey', ...lostClosed.value])
		)
			return 'oldKey';
		if (undone.length > 0) return 'undone';
		if (unmoved.length > 0) return 'unmoved';
		if (toCheck.value.compare.length > 0) return 'compare';
		return undefined;
	});

	// About a key: the sync itself works
	const isAboutKeys = computed(() =>
		['keys', 'released', 'compare', 'oldKey'].includes(notice.value ?? '')
	);

	// Whether the server has everything, also while there is nothing to tell
	// Also what waits where the user has no access any more
	const unsentCount = computed(
		() => pendingCount.value + hidden.value.length
	);
	const isInSync = computed(
		() => unsentCount.value === 0 && !status.value.keys
	);

	// The changes which `giveUp` discards
	const waiting = computed(() =>
		notice.value === 'lostAccess'
			? hidden.value
			: notice.value === 'noRight'
				? withoutRight.value
				: []
	);
	const giveUp = async () => {
		await discard(waiting.value);
		await dismiss('lost');
	};
	async function seen() {
		const { value } = notice;
		const { keys, compare } = toCheck.value;
		const checks =
			value === 'keys' || value === 'released'
				? keys
				: value === 'compare'
					? compare
					: [];
		later.value = new Set([
			...later.value,
			...waiting.value,
			...checks.map((warning) => JSON.stringify(warning)),
		]);
		if (value === 'oldKey')
			later.value = new Set([
				...later.value,
				...['oldKey', ...lostClosed.value],
			]);
		if (value === 'lostAccess') await dismiss('lost');
		else if (value === 'undone' || value === 'unmoved')
			await dismiss(value);
	}
	const unmoved = computed(() => status.value.unmoved ?? []);
	const unmovedText = computed(() => {
		const reasons = new Set(
			unmoved.value.map(({ reason }) =>
				['A-NATR', 'lost'].includes(reason) ? reason : 'changed'
			)
		);
		if (reasons.size > 1) return 'sync.unmovedMixed';
		if (reasons.has('A-NATR')) return 'sync.unmovedRight';
		return reasons.has('lost') ? 'sync.unmovedLost' : 'sync.unmovedText';
	});

	// The id of the one which the notice is about
	const vault = computed(() =>
		notice.value === 'returned'
			? toConfirm.value[0]
			: notice.value === 'lostVault'
				? lostHere.value[0]
				: undefined
	);

	// Until the storage has answered: the question must not flash up
	const isWithoutLogin = ref(true);
	withoutLogin.watch((value) => (isWithoutLogin.value = value));
	void withoutLogin
		.getValue()
		.catch((error: unknown) => {
			report(error);
			return false;
		})
		.then((value) => (isWithoutLogin.value = value));
	const goOn = () => withoutLogin.setValue(true);

	return {
		notice,
		isCutOff,
		isAboutKeys,
		alarm,
		asksAccess,
		putOffAccess,
		toCheck,
		vault,
		lostClosed,
		dismissReturned,
		uploadVaults,
		waiting,
		giveUp,
		seen,
		unmoved,
		unmovedText,
		conflicts,
		notKept,
		pendingCount,
		unsentCount,
		isInSync,
		isWithoutLogin,
		goOn,
	};
}

let shared: ReturnType<typeof create> | undefined;
// Once per page: what the user has to know about the sync with the server
export const useSyncNotice = () => (shared ??= effectScope(true).run(create)!);
