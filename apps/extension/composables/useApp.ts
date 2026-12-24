import { computed, ref, type Ref } from 'vue';
import { storage } from 'wxt/utils/storage';
import type { SavingMethod } from '../types/items';
import { useAuth } from './useAuth';

export type AppState = 'loading' | 'setup' | 'locked' | 'recoveryKey' | 'open';

const savingMethodItem = storage.defineItem<SavingMethod>('sync:savingMethod');

const PASSWORD_WRAP_KEY = 'auth:vaultKey:password';
const VERIFICATION_KEY = 'auth:verification';
const RECOVERY_PENDING_KEY = 'auth:recoveryPending';
const INDEX_KEY = 'items:index';

const TICK_MS = 15_000;
const INPUT_EVENTS = ['pointerdown', 'keydown', 'wheel'];

// Singletons per page
const _method = ref<SavingMethod | null>(null);
const _hasVault = ref(false);
const _loading = ref(true);
let started: Promise<void> | undefined;
let settingUp = false;
let active = false;

export const areaName = (method: SavingMethod | null) =>
	method === 'browsercloud' ? 'sync' : 'local';
export const areaOf = (method: SavingMethod | null) =>
	method === 'browsercloud' ? browser.storage.sync : browser.storage.local;

// The method as stored; another page may have changed it just now
export async function storedMethod(): Promise<SavingMethod | null> {
	return (await savingMethodItem.getValue()) ?? _method.value;
}

function isVaultKey(key: string): boolean {
	return (
		key === INDEX_KEY || key.startsWith('item:') || key.startsWith('auth:')
	);
}

async function vaultData(method: SavingMethod | null) {
	const all = await areaOf(method).get<Record<string, unknown>>(null);
	return Object.fromEntries(
		Object.entries(all).filter(([key]) => isVaultKey(key))
	);
}

const report = (error: unknown) =>
	// eslint-disable-next-line no-console -- only trace of a failed background update; the page stays locked
	console.error('[WireLock]', error);

export function useApp() {
	const auth = useAuth();

	const state = computed<AppState>(() => {
		if (_loading.value) return 'loading';
		if (auth.vaultKey.value)
			return auth.pendingRecoveryKey.value === null
				? 'open'
				: 'recoveryKey';
		return _method.value && _hasVault.value ? 'locked' : 'setup';
	});

	function area() {
		return areaOf(_method.value);
	}

	// A vault that disappeared (reset elsewhere) locks this page
	async function checkVault() {
		_hasVault.value = await auth.hasVault(area());
		if (!_hasVault.value && auth.vaultKey.value) await auth.lock();
	}

	async function restore() {
		if (!_method.value || auth.vaultKey.value) return;
		// The session is only a convenience: if it fails, ask for the password
		await auth.restoreSession(area()).catch(report);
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
				const session = changes['session:vaultKey'];
				if (!session) return;
				if (session.newValue == null) auth.forget();
				else void restore();
				return;
			}
			if (
				!settingUp &&
				changedArea === areaName(_method.value) &&
				(changes[PASSWORD_WRAP_KEY] || changes[VERIFICATION_KEY])
			)
				void checkVault().catch(report);
		});
		savingMethodItem.watch((method) => void follow(method).catch(report));
		for (const type of INPUT_EVENTS) {
			window.addEventListener(type, () => (active = true), {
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

	// Once per page
	function start(): Promise<void> {
		started ??= (async () => {
			listen();
			_method.value = await savingMethodItem.getValue();
			if (_method.value) {
				await restore();
				await checkVault();
			}
			_loading.value = false;
		})();
		return started;
	}

	// Never overwrites a vault: the browser cloud of a second device may
	// arrive after its setup screen was opened
	async function completeSetup(
		method: SavingMethod,
		password: string
	): Promise<'created' | 'exists'> {
		return navigator.locks.request('wirelock-vault', async () => {
			const stored = await savingMethodItem.getValue();
			if (
				stored &&
				stored !== method &&
				(await auth.hasVault(areaOf(stored)))
			) {
				await follow(stored);
				return 'exists';
			}

			const previous = _method.value;
			let created: boolean;
			settingUp = true;
			try {
				_method.value = method;
				created = await auth.setup(password, areaOf(method));
				await savingMethodItem.setValue(method);
			} catch (error) {
				_method.value = previous;
				throw error;
			} finally {
				settingUp = false;
			}
			await checkVault();
			return created ? 'created' : 'exists';
		});
	}

	async function move(method: SavingMethod) {
		const current = await storedMethod();
		if (method === current) return;
		const source = await vaultData(current);
		const target = await vaultData(method);

		if (Object.keys(source).length > 0) {
			// A copy of this vault (interrupted move) shares a wrapped key
			const wraps = (data: typeof source) =>
				[
					data['auth:vaultKey:password'],
					data['auth:vaultKey:recovery'],
					data['auth:verification'],
				].filter(Boolean);
			const own = new Set(wraps(source));
			const theirs = wraps(target);
			if (theirs.length > 0 && !theirs.some((wrap) => own.has(wrap)))
				throw new Error('TARGET_HAS_VAULT');

			// Entries that only the target lists stay listed
			const ids = [source, target].flatMap(
				(data) => (data['items:index'] as string[] | undefined) ?? []
			);
			await areaOf(method).set({
				...source,
				...(ids.length > 0 && { [INDEX_KEY]: [...new Set(ids)] }),
			});
			if (!(RECOVERY_PENDING_KEY in source))
				await areaOf(method).remove(RECOVERY_PENDING_KEY);
		}

		// Other pages switch over before the source disappears
		await savingMethodItem.setValue(method);
		_method.value = method;
		const keys = Object.keys(source);
		if (keys.length > 0) await areaOf(current).remove(keys);
		await checkVault();
	}

	// No save may happen between reading the source and removing it
	async function changeMethod(method: SavingMethod): Promise<void> {
		await navigator.locks.request('wirelock-vault', () =>
			navigator.locks.request('wirelock-items', () => move(method))
		);
	}

	async function lock(): Promise<void> {
		await auth.lock();
	}

	return {
		state,
		savingMethod: _method as Readonly<Ref<SavingMethod | null>>,
		area,
		start,
		completeSetup,
		changeMethod,
		lock,
	};
}
