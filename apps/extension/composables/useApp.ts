import { computed, ref, type Ref } from 'vue';
import type { SavingMethod } from '../types/items';
import { ACCOUNT } from '../utils/records';
import { report } from '../utils/report';
import { SESSION_KEY } from '../utils/session';
import {
	savingMethodItem,
	areaName,
	areaOf,
	storedMethod,
	withVaultLock,
} from '../utils/vault';
import { useAuth } from './useAuth';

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
			if (changedArea === 'session') {
				// eslint-disable-next-line security/detect-object-injection -- a constant key
				const session = changes[SESSION_KEY];
				if (!session) return;
				if (session.newValue == null) auth.forget();
				else void restore();
				return;
			}
			if (settingUp || changedArea !== areaName(_method.value)) return;
			if (!Object.keys(changes).some((key) => key.startsWith(ACCOUNT)))
				return;
			void auth.followRecoveryKey().catch(report);
			// Another page may have opened a new account instead
			void checkVault().then(restore).catch(report);
		});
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
	}

	// Once per page; after a failure it can be called again
	function start(): Promise<void> {
		started ??= load().catch((error: unknown) => {
			started = undefined;
			throw error;
		});
		return started;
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
		start,
		// The method has changed. Call outside the vault lock.
		follow,
		completeSetup,
		lock,
	};
}
