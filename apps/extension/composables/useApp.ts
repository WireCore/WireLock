import { computed, ref, type Ref } from 'vue';
import type { SavingMethod } from '../types/items';
import {
	PASSWORD_WRAP_KEY,
	RECOVERY_PENDING_KEY,
	VERIFICATION_KEY,
	INDEX_KEY,
	savingMethodItem,
	areaName,
	areaOf,
	storedArea,
	isVaultData,
	withVaultLock,
	withItemsLock,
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

// The method as stored; another page may have changed it just now
export async function storedMethod(): Promise<SavingMethod | null> {
	return (await savingMethodItem.getValue()) ?? _method.value;
}

async function vaultData(method: SavingMethod | null) {
	const all = await areaOf(method).get<Record<string, unknown>>(null);
	return Object.fromEntries(
		Object.entries(all).filter(([key]) => isVaultData(key))
	);
}

// What marks vault data as a vault
const vaultMark = (data: Record<string, unknown>) =>
	data['auth:vaultKey:password'] ??
	data['auth:verification'] ??
	data['auth:vaultKey:recovery'];

// The keys which the area still holds exactly as `data` has them
async function asWritten(
	method: SavingMethod,
	data: Record<string, unknown>
): Promise<string[]> {
	const now = await areaOf(method).get<Record<string, unknown>>(
		Object.keys(data)
	);
	const stored = new Map(Object.entries(now));
	return Object.entries(data)
		.filter(
			([key, value]) =>
				JSON.stringify(stored.get(key)) === JSON.stringify(value)
		)
		.map(([key]) => key);
}

export const report = (error: unknown) =>
	// eslint-disable-next-line no-console -- only trace of a failed background update or lock; the page stays locked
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

	// Call inside the vault lock, so that no write is half done. Locks this
	// page if its vault is gone or another one has taken its place.
	async function checkVaultLocked() {
		const area = await storedArea(areaOf(_method.value));
		_hasVault.value = await auth.hasVault(area);
		await auth.confirmVault(area);
	}

	const checkVault = () => withVaultLock(checkVaultLocked);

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
			if (settingUp || changedArea !== areaName(_method.value)) return;
			if (RECOVERY_PENDING_KEY in changes)
				void auth.followRecoveryKey(area()).catch(report);
			if (PASSWORD_WRAP_KEY in changes || VERIFICATION_KEY in changes)
				void checkVault().catch(report);
		});
		savingMethodItem.watch((method) => void follow(method).catch(report));
		// The first input counts at once: a popup rarely lives until the tick,
		// which takes care of the input after it
		const onInput = () => {
			if (active || !auth.vaultKey.value) return;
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

	// Older versions kept the method in sync storage, for all devices at once.
	// Without an own one it is taken over, if there is a vault where it points.
	// The old key stays as it is: another device may still use it.
	function ownMethod(): Promise<SavingMethod | null> {
		return withVaultLock(async () => {
			const own = await savingMethodItem.getValue();
			if (own) return own;
			const { savingMethod: synced } = await browser.storage.sync.get<{
				savingMethod?: SavingMethod;
			}>('savingMethod');
			if (!synced || !(await auth.hasVault(areaOf(synced)))) return null;
			await savingMethodItem.setValue(synced);
			return synced;
		});
	}

	async function load() {
		if (!listening) {
			listen();
			listening = true;
		}
		_method.value = await ownMethod();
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

	// Never overwrites a vault: the browser cloud of a second device may
	// arrive after its setup screen was opened
	async function completeSetup(
		method: SavingMethod,
		password: string
	): Promise<'created' | 'exists'> {
		const result = await withVaultLock(async () => {
			const stored = await savingMethodItem.getValue();
			if (
				stored &&
				stored !== method &&
				(await auth.hasVault(areaOf(stored)))
			)
				return { other: stored };

			const store = () => savingMethodItem.setValue(method);
			let created: boolean;
			settingUp = true;
			try {
				_method.value = method;
				// Unlocks only once the method is stored
				created = await auth.setup(password, areaOf(method), store);
				if (!created) await store();
			} catch (error) {
				// The method may be stored already, with a vault to unlock
				_method.value = await savingMethodItem.getValue();
				if (_method.value) await checkVaultLocked().catch(report);
				throw error;
			} finally {
				settingUp = false;
			}
			await checkVaultLocked();
			return created ? ('created' as const) : ('exists' as const);
		});
		if (typeof result === 'string') return result;
		// Outside the vault lock, which following takes itself
		await follow(result.other);
		return 'exists';
	}

	async function move(method: SavingMethod) {
		const current = await storedMethod();
		if (method === current) return;
		const source = await vaultData(current);
		const target = await vaultData(method);
		const keys = Object.keys(source);
		let copied: Record<string, unknown> = {};

		if (keys.length === 0) {
			// Nothing to move and nothing to switch to
			if (!(await auth.hasVault(areaOf(method)))) return;
		} else {
			// A copy of this vault (interrupted move) has the same password wrap
			const password = target['auth:vaultKey:password'];
			const legacy = target['auth:verification'];
			const copy = password
				? password === source['auth:vaultKey:password']
				: legacy && legacy === source['auth:verification'];
			if (vaultMark(target) && !copy) throw new Error('TARGET_HAS_VAULT');

			// Entries that only the target lists stay listed
			const ids = [source, target].flatMap(
				(data) => (data['items:index'] as string[] | undefined) ?? []
			);
			copied = {
				...source,
				...(ids.length > 0 && { [INDEX_KEY]: [...new Set(ids)] }),
			};
		}

		try {
			if (keys.length > 0) {
				await areaOf(method).set(copied);
				if (!(RECOVERY_PENDING_KEY in source))
					await areaOf(method).remove(RECOVERY_PENDING_KEY);
				const written = await asWritten(method, copied);
				if (written.length !== Object.keys(copied).length)
					throw new Error('COPY_DIFFERS');
			}
			// Other pages switch over before the source disappears
			await savingMethodItem.setValue(method);
		} catch (error) {
			// Without a vault there before, the copy must not stay. Only what is
			// still as written: anything else may come from another device.
			if (!vaultMark(target))
				await asWritten(method, copied)
					.then(async (written) => {
						// What the target held before, e.g. its index, goes back
						// first: a failure must not leave the key missing
						await areaOf(method).set(
							Object.fromEntries(
								Object.entries(target).filter(([key]) =>
									written.includes(key)
								)
							)
						);
						await areaOf(method).remove(
							written.filter((key) => !(key in target))
						);
					})
					.catch(report);
			throw error;
		}
		_method.value = method;
		// The move is done; what stays behind shows in the settings
		if (keys.length > 0) await areaOf(current).remove(keys).catch(report);
		await checkVaultLocked();
	}

	// No save may happen between reading the source and removing it
	async function changeMethod(method: SavingMethod): Promise<void> {
		await withVaultLock(() => withItemsLock(() => move(method)));
	}

	// An old copy left by an interrupted move, or another vault: only on the
	// user's request, and never the one in use
	async function deleteVaultAt(method: SavingMethod): Promise<void> {
		await withVaultLock(async () => {
			if (method === (await storedMethod()))
				throw new Error('AREA_IN_USE');
			await areaOf(method).remove(Object.keys(await vaultData(method)));
		});
	}

	// The area not in use, if it holds a vault. Waits for a running move.
	function vaultElsewhere(): Promise<SavingMethod | null> {
		return withVaultLock(async () => {
			const other =
				(await storedMethod()) === 'local' ? 'browsercloud' : 'local';
			return vaultMark(await vaultData(other)) ? other : null;
		});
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
		deleteVaultAt,
		vaultElsewhere,
		lock,
	};
}
