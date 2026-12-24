<script lang="ts" setup>
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, Steps } from '@wirecore/wirelayer-vue';
	import StartState from '@@/components/StartState.vue';
	import SetupView from '@@/components/page/SetupView.vue';
	import UnlockForm from '@@/components/UnlockForm.vue';
	import RecoverForm from '@@/components/RecoverForm.vue';
	import RecoveryKeyPanel from '@@/components/RecoveryKeyPanel.vue';
	import EntriesView from '@@/components/page/EntriesView.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useApp } from '@@/composables/useApp';
	import { report } from '@@/utils/report';
	import { StorageError } from '@@/utils/records';
	import type { SavingMethod } from '@@/types/items';

	const { t } = useI18n();
	const { state, savingMethod, completeSetup, lock } = useApp();
	const { pendingRecoveryKey, keyReplaced } = useAuth();

	// app.html#recover; other views show the entries
	const hash = ref(location.hash);
	window.addEventListener('hashchange', () => (hash.value = location.hash));
	const recovering = computed(() => hash.value === '#recover');
	function showRecover(show: boolean) {
		history.replaceState(null, '', show ? '#recover' : location.pathname);
		hash.value = location.hash;
	}

	// The setup runs in this page: its steps stay above the key
	const settingUp = ref(false);
	const step = ref(0);
	const busy = ref(false);
	const failed = ref<'full' | 'other'>();
	const exists = ref(false);

	async function create(method: SavingMethod, password: string) {
		busy.value = settingUp.value = true;
		failed.value = undefined;
		try {
			exists.value =
				(await completeSetup(
					method,
					password,
					t('setup.vaultName')
				)) === 'exists';
			if (exists.value) settingUp.value = false;
		} catch (error) {
			failed.value =
				error instanceof StorageError && error.code === 'full'
					? 'full'
					: 'other';
			settingUp.value = false;
		} finally {
			busy.value = false;
		}
	}

	watch([state, step], () => (failed.value = undefined));

	watch(state, (value) => {
		// SetupView forgets its input when it leaves, so its step does too
		if (value !== 'setup') step.value = 0;
		if (value === 'setup' || value === 'open')
			settingUp.value = exists.value = false;
		// A key shown after unlocking is resumed, not the one of this setup
		if (value === 'locked') settingUp.value = false;
		// A new vault starts with its entries, not with the settings of the old
		if (
			(value === 'setup' && location.hash) ||
			(recovering.value && value !== 'loading' && value !== 'locked')
		)
			showRecover(false);
	});

	const stepIndex = computed(() => {
		if (state.value === 'setup') return step.value;
		return state.value === 'recoveryKey' && settingUp.value ? 2 : null;
	});
	const steps = computed(() =>
		['setup.location', 'password.label', 'recover.key'].map((key) => ({
			label: t(key),
		}))
	);
</script>

<template>
	<EntriesView
		v-if="state === 'open'"
		:saving-method="savingMethod!"
		@lock="lock().catch(report)"
	/>
	<div v-else class="bg-bg-2 text-fg flex min-h-screen flex-col items-center">
		<header
			class="flex w-full flex-wrap items-center justify-between gap-x-6 gap-y-3 px-7 py-5"
		>
			<span class="flex items-center gap-2.5 text-base font-bold">
				<img src="/icon/128.png" alt="" class="size-8" />
				{{ t('appName') }}
			</span>
			<Steps
				v-if="stepIndex !== null"
				:items="steps"
				:current="stepIndex"
				:label="t('setup.steps')"
			/>
		</header>

		<StartState v-if="state === 'loading'" />

		<main
			v-else
			class="border-line bg-card mx-4 mt-10 mb-12 flex w-[calc(100%-2rem)] flex-col gap-6 rounded-[20px] border p-8"
			:class="stepIndex === 0 ? 'max-w-[560px]' : 'max-w-[480px]'"
		>
			<SetupView
				v-if="state === 'setup'"
				v-model:step="step"
				:busy="busy"
				:failed="failed"
				@create="create"
			/>

			<RecoveryKeyPanel
				v-else-if="state === 'recoveryKey'"
				:key="pendingRecoveryKey!"
				:recovery-key="pendingRecoveryKey!"
				:replaced="keyReplaced"
				:resumed="!settingUp"
			/>

			<template v-else-if="recovering">
				<div class="flex flex-col gap-1.5">
					<h1 class="text-[26px] font-semibold tracking-tight">
						{{ t('recover.title') }}
					</h1>
					<p class="text-muted text-[15px]">
						{{ t('recover.text') }}
					</p>
				</div>
				<RecoverForm />
				<Button
					variant="text"
					class="self-start"
					@click="showRecover(false)"
				>
					{{ t('setup.back') }}
				</Button>
			</template>

			<UnlockForm
				v-else
				:notice="exists ? t('unlock.exists') : undefined"
				@recover="showRecover(true)"
			/>
		</main>
	</div>
</template>
