import { computed, ref, type Ref } from 'vue';
import type { SavingMethod } from '../types/items';
import { passkeysItem } from '../utils/passkey';
import { ACCOUNT, StorageError } from '../utils/records';
import { report } from '../utils/report';
import { SESSION_KEY } from '../utils/session';
import { runSync } from '../utils/syncRunner';
import {
	savingMethodItem,
	areaOf,
	storedMethod,
	watchArea,
	withVaultLock,
} from '../utils/vault';
import { useAuth, type Opened } from './useAuth';
import { useServer } from './useServer';
import { useSync } from './useSync';

export type AppState = 'loading' | 'setup' | 'locked' | 'recoveryKey' | 'open';

const TICK_MS = 15_000;
const INPUT_EVENTS = ['pointerdown', 'keydown', 'wheel'];

// Singletons per page
const _method = ref<SavingMethod | null>(null);
const _hasVault = ref(false);
const _loading = ref(true);
let started: Promise<void> | undefined;
let listening = false;
let settingUp = false;
let active = false;

export function useApp() {
	const auth = useAuth();
	const sync = useSync();
	const server = useServer();
	// The master password and the recovery key change on the server first
	// (signed out, their dialogs ask for the login password)
	const isCutOff = computed(
		() => _method.value === 'server' && server.state.value === 'offline'
	);

	const state = computed<AppState>(() => {
		if (_loading.value) return 'loading';
		if (auth.userKey.value)
			return auth.pendingRecoveryKey.value === null
				? 'open'
				: 'recoveryKey';
		return _method.value && _hasVault.value ? 'locked' : 'setup';
	});

	// Call inside the vault lock, so that no write is half done. Locks this
	// page if its account is gone.
	async function checkVaultLocked() {
		const area = areaOf(await storedMethod());
		_hasVault.value = await auth.hasVault(area);
		await auth.confirmVault(area);
		await auth.followPasskeys(area);
	}

	const checkVault = () => withVaultLock(checkVaultLocked);

	async function restore() {
		if (!_method.value || auth.userKey.value) return;
		// The session is only a convenience: if it fails, ask for the password
		await auth.restoreSession().catch(report);
	}

	async function follow(method: SavingMethod | null) {
		if (settingUp || !method || method === _method.value) return;
		_method.value = method;
		await checkVault();
		await restore();
	}

	function listen() {
		browser.storage.onChanged.addListener((changes, changedArea) => {
			if (changedArea !== 'session') return;
			// eslint-disable-next-line security/detect-object-injection -- a constant key
			const session = changes[SESSION_KEY];
			if (!session) return;
			if (session.newValue == null) auth.forget();
			else void restore();
		});
		watchArea(
			() => _method.value,
			(keys) => {
				if (settingUp || !keys.some((key) => key.startsWith(ACCOUNT)))
					return;
				void auth.followRecoveryKey().catch(report);
				// Another page may have opened a new account instead
				void checkVault().then(restore).catch(report);
			}
		);
		passkeysItem.watch(() => void checkVault().catch(report));
		savingMethodItem.watch((method) => void follow(method).catch(report));
		// The first input counts at once: a popup rarely lives until the tick,
		// which takes care of the input after it
		const onInput = () => {
			if (active || !auth.userKey.value) return;
			active = true;
			void auth.refreshSession().catch(report);
		};
		for (const type of INPUT_EVENTS) {
			window.addEventListener(type, onInput, {
				capture: true,
				passive: true,
			});
		}
		setInterval(() => {
			const wasActive = active;
			active = false;
			void auth.refreshSession(wasActive).catch(report);
		}, TICK_MS);
	}

	async function load() {
		if (!listening) {
			listen();
			listening = true;
		}
		_method.value = await savingMethodItem.getValue();
		if (_method.value) {
			await restore();
			await checkVault();
		}
		_loading.value = false;
		// Unlocking works without it
		void sync.start().catch(report);
	}

	// Once per page; after a failure it can be called again
	function start(): Promise<void> {
		started ??= load().catch((error: unknown) => {
			started = undefined;
			throw error;
		});
		return started;
	}

	// A vault which lies here has to be moved instead
	async function checkNoneHere() {
		const stored = await savingMethodItem.getValue();
		if (
			stored &&
			stored !== 'server' &&
			(await auth.hasVault(areaOf(stored)))
		)
			throw new StorageError('occupied');
	}

	// After signing in on a device without a vault: fetches what the server has.
	// 'empty': `completeSetup` follows. Else there is a vault to unlock.
	const openServer = () => fetchFromServer();

	// `opened`: this page has just made the vault, and unlocks it at once
	async function fetchFromServer(
		opened?: Opened | null
	): Promise<'found' | 'empty'> {
		await checkNoneHere();
		const result = await runSync();
		// Signed out meanwhile
		if (!result) throw new StorageError('locked');
		return withVaultLock(async () => {
			// Another window may have made one meanwhile
			await checkNoneHere();
			if (!(await auth.hasVault(areaOf('server')))) return 'empty';
			await savingMethodItem.setValue('server');
			if (opened) await auth.enter(opened);
			_method.value = 'server';
			await checkVaultLocked();
			return 'found';
		});
	}

	// The keys are made here and stored there. If what follows fails, the next
	// attempt finds them: 'exists', and the password entered now opens them.
	async function setUpOnServer(
		password: string,
		vaultName: string
	): Promise<'created' | 'exists'> {
		await checkNoneHere();
		settingUp = true;
		try {
			const opened = await auth.createOnServer(password, vaultName);
			if ((await fetchFromServer(opened)) === 'empty')
				throw new Error('No keys on the server');
			return opened ? 'created' : 'exists';
		} finally {
			settingUp = false;
		}
	}

	// Creates nothing next to a vault that is already there: the browser cloud
	// of a second device may arrive after its setup screen was opened.
	// `beside`: next to the vaults which are there, wherever they are now.
	async function completeSetup(
		chosen: SavingMethod,
		password: string,
		vaultName: string,
		beside = false
	): Promise<'created' | 'exists' | 'passwordUsed'> {
		const before = await savingMethodItem.getValue();
		if (chosen === 'server' || (beside && before === 'server')) {
			// A login has one account
			if (beside) throw new StorageError('occupied');
			return setUpOnServer(password, vaultName);
		}
		const result = await withVaultLock(async () => {
			const stored = await savingMethodItem.getValue();
			const method = (beside && stored) || chosen;
			if (
				stored &&
				stored !== method &&
				(await auth.hasVault(areaOf(stored)))
			)
				return { other: stored };

			const store = () => savingMethodItem.setValue(method);
			let done: Awaited<ReturnType<typeof auth.setup>>;
			settingUp = true;
			try {
				_method.value = method;
				// Unlocks only once the method is stored
				done = await auth.setup(
					password,
					method,
					vaultName,
					store,
					beside
				);
				if (done === 'exists') await store();
			} catch (error) {
				// The method may be stored already, with a vault to unlock
				_method.value = await savingMethodItem.getValue();
				if (_method.value) await checkVaultLocked().catch(report);
				throw error;
			} finally {
				settingUp = false;
			}
			await checkVaultLocked();
			return done;
		});
		if (typeof result === 'string') return result;
		// Outside the vault lock, which following takes itself
		await follow(result.other);
		return 'exists';
	}

	async function lock(): Promise<void> {
		await auth.lock();
	}

	return {
		state,
		savingMethod: _method as Readonly<Ref<SavingMethod | null>>,
		isCutOff,
		start,
		// The method has changed. Call outside the vault lock.
		follow,
		openServer,
		completeSetup,
		lock,
	};
}
