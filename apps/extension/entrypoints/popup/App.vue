<script lang="ts" setup>
	import { ref, onMounted, watch } from 'vue';
	import { storage } from 'wxt/utils/storage';
	import type { SavingMethod } from '@@/types/items';
	import SavingMethodSelector from '@@/components/SavingMethodSelector.vue';
	import UnlockView from '@@/components/UnlockView.vue';
	import RecoverView from '@@/components/RecoverView.vue';
	import RecoveryKeyView from '@@/components/RecoveryKeyView.vue';
	import MainView from '@@/components/MainView.vue';
	import { useAuth } from '@@/composables/useAuth';

	const savingMethodItem =
		storage.defineItem<SavingMethod>('sync:savingMethod');

	const savingMethod = ref<SavingMethod | null>(null);
	const loading = ref(true);
	const authMode = ref<'setup' | 'unlock' | 'recover' | null>(null);
	const {
		vaultKey,
		pendingRecoveryKey,
		hasVault,
		refreshSession,
		restoreSession,
		lock,
	} = useAuth();

	// Extend the session while the popup is open and unlocked, so the
	// configured time only starts when it is closed
	const SESSION_REFRESH_MS = 15_000;
	let sessionTimer: ReturnType<typeof setInterval> | undefined;
	watch(vaultKey, (key) => {
		clearInterval(sessionTimer);
		if (!key) return;
		void refreshSession();
		sessionTimer = setInterval(
			() => void refreshSession(),
			SESSION_REFRESH_MS
		);
	});

	function area() {
		if (!savingMethod.value) return null;
		return savingMethod.value === 'browsercloud'
			? browser.storage.sync
			: browser.storage.local;
	}

	onMounted(async () => {
		savingMethod.value = await savingMethodItem.getValue();
		if (savingMethod.value) {
			// The session is only a convenience: if it fails, ask for the password
			await restoreSession(area()!).catch((e) =>
				// eslint-disable-next-line no-console -- only trace of a failed session restore; the user just sees the unlock screen
				console.error('[WireLock] Could not restore the session:', e)
			);
			authMode.value = (await hasVault(area()!)) ? 'unlock' : 'setup';
		}
		loading.value = false;
	});

	async function selectMethod(method: SavingMethod) {
		await savingMethodItem.setValue(method);
		savingMethod.value = method;
		authMode.value = 'setup';
	}

	async function handleLock() {
		authMode.value = 'unlock';
		await lock();
	}

	async function handleMethodChanged(newMethod: SavingMethod) {
		await savingMethodItem.setValue(newMethod);
		savingMethod.value = newMethod;
	}
</script>

<template>
	<div
		class="w-[400px] min-h-[260px] p-6 font-sans bg-white text-gray-900 dark:bg-neutral-900 dark:text-gray-100"
	>
		<div
			v-if="loading"
			class="py-10 text-center text-gray-400 dark:text-neutral-400"
		>
			Laden…
		</div>

		<SavingMethodSelector
			v-else-if="!savingMethod"
			:model-value="savingMethod"
			@select="selectMethod"
		/>

		<template v-else-if="vaultKey === null && authMode">
			<RecoverView
				v-if="authMode === 'recover'"
				:saving-method="savingMethod"
				@back="authMode = 'unlock'"
				@reset="authMode = 'setup'"
			/>
			<UnlockView
				v-else
				:mode="authMode"
				:saving-method="savingMethod"
				@forgot="authMode = 'recover'"
			/>
		</template>

		<RecoveryKeyView
			v-else-if="pendingRecoveryKey !== null"
			:recovery-key="pendingRecoveryKey"
			:saving-method="savingMethod"
		/>

		<MainView
			v-else-if="vaultKey !== null"
			:key="savingMethod"
			:saving-method="savingMethod!"
			@method-changed="handleMethodChanged"
			@lock="handleLock"
		/>
	</div>
</template>
