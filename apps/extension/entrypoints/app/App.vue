<script lang="ts" setup>
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, Steps } from '@wirecore/wirelayer-vue';
	import StartState from '@@/components/StartState.vue';
	import SetupView from '@@/components/page/SetupView.vue';
	import UnlockForm from '@@/components/UnlockForm.vue';
	import PasskeyUnlock from '@@/components/PasskeyUnlock.vue';
	import RecoverForm from '@@/components/RecoverForm.vue';
	import AdminHelp from '@@/components/enter/AdminHelp.vue';
	import RecoveryKeyPanel from '@@/components/RecoveryKeyPanel.vue';
	import EntriesView from '@@/components/page/EntriesView.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useApp } from '@@/composables/useApp';
	import { useServer } from '@@/composables/useServer';
	import { report } from '@@/utils/report';
	import { StorageError } from '@@/utils/records';
	import { failureOf, type Failure } from '@@/utils/serverErrors';
	import type { SavingMethod, SetupStep } from '@@/types/items';

	const { t } = useI18n();
	const { state, savingMethod, completeSetup, lock } = useApp();
	const { pendingRecoveryKey, keyReplaced } = useAuth();
	const { login, signOut } = useServer();

	// app.html#recover, app.html#help and app.html#setup show instead of the lock
	// screen; other views show the entries
	const hash = ref(location.hash);
	window.addEventListener('hashchange', () => (hash.value = location.hash));
	const recovering = computed(() => hash.value === '#recover');
	const asking = computed(
		() => hash.value === '#help' && savingMethod.value === 'server'
	);
	// Another vault next to those which are there
	const adding = computed(
		() => hash.value === '#setup' && savingMethod.value !== 'server'
	);
	function showLocked(view: '#recover' | '#help' | '#setup' | '') {
		history.replaceState(null, '', view || location.pathname);
		hash.value = location.hash;
		failed.value = undefined;
	}

	// The setup runs in this page: its steps stay above the key
	const settingUp = ref<'first' | 'beside'>();
	const step = ref<SetupStep>('start');
	const busy = ref(false);
	const failed = ref<'full' | 'passwordUsed' | 'other' | Failure>();
	const exists = ref(false);
	// The vault has just come from the server
	const welcome = ref(false);

	async function create(method: SavingMethod, password: string) {
		const beside = state.value === 'locked';
		busy.value = true;
		settingUp.value = beside ? 'beside' : 'first';
		failed.value = undefined;
		try {
			const result = await completeSetup(
				method,
				password,
				t('setup.vaultName'),
				beside
			);
			exists.value = result === 'exists';
			if (result === 'passwordUsed') failed.value = result;
			if (result !== 'created') settingUp.value = undefined;
			// Another place was chosen after signing in at a server, also by
			// another window
			const isElsewhere =
				method !== 'server' && savingMethod.value !== 'server';
			if (!beside && isElsewhere && login.value)
				void signOut().catch(report);
		} catch (error) {
			if (method === 'server') failed.value = failureOf(error);
			else
				failed.value =
					error instanceof StorageError && error.code === 'full'
						? 'full'
						: 'other';
			settingUp.value = undefined;
		} finally {
			busy.value = false;
		}
	}

	watch([state, step], () => (failed.value = undefined));

	// From the popup, while there is no vault: app.html#signin starts with the server, and
	// app.html#setup with the first question
	watch(
		[state, hash],
		([value, view]) => {
			if (value !== 'setup' || !['#signin', '#setup'].includes(view))
				return;
			showLocked('');
			// With a login, SetupView goes on after it
			if (!login.value?.token)
				step.value = view === '#signin' ? 'server' : 'start';
		},
		{ immediate: true }
	);
	watch(state, (value, before) => {
		// SetupView forgets its input when it leaves, so its step does too
		if (value !== 'setup') step.value = 'start';
		welcome.value =
			value === 'locked' &&
			before === 'setup' &&
			savingMethod.value === 'server';
		if (value === 'setup' || value === 'open') exists.value = false;
		// A key shown after unlocking is resumed, not the one of this setup
		if (value !== 'recoveryKey') settingUp.value = undefined;
		// A new vault starts with its entries, not with the settings of the old
		if (value === 'setup' && location.hash) showLocked('');
	});
	// Neither waits for the next lock, also if the address changes while open
	watch([state, recovering, asking, adding], ([value]) => {
		if (
			(recovering.value || asking.value || adding.value) &&
			value !== 'loading' &&
			value !== 'locked'
		)
			showLocked('');
	});

	// app.html#passkey, from the popup: unlocking goes on here, and starts by itself.
	// Else, and once it is open, it is the normal page.
	const isFromPopup = ref(false);
	watch(
		[state, hash],
		([value, view]) => {
			// Not at the next lock screen
			if (value !== 'locked') isFromPopup.value = false;
			if (view !== '#passkey' || value === 'loading') return;
			isFromPopup.value = value === 'locked';
			showLocked('');
		},
		{ immediate: true }
	);

	const stepIndex = computed(() => {
		if (state.value === 'setup')
			return step.value === 'start'
				? 0
				: step.value === 'password'
					? 2
					: 1;
		if (state.value === 'locked') return adding.value ? 0 : null;
		return state.value === 'recoveryKey' && settingUp.value
			? steps.value.length - 1
			: null;
	});
	const steps = computed(() =>
		[
			// The place is that of the vaults which are there
			...(state.value === 'locked' || settingUp.value === 'beside'
				? []
				: ['setup.startStep', 'setup.location']),
			'password.label',
			'recover.key',
		].map((key) => ({ label: t(key) }))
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
			:class="
				state === 'setup' && (step === 'start' || step === 'place')
					? 'max-w-[560px]'
					: 'max-w-[480px]'
			"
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

			<SetupView
				v-else-if="adding"
				step="password"
				:busy="busy"
				:failed="failed"
				:beside="savingMethod!"
				@update:step="showLocked('')"
				@create="create"
			/>

			<AdminHelp v-else-if="asking" @leave="showLocked('')" />

			<template v-else-if="recovering">
				<div class="flex flex-col gap-1.5">
					<h1 class="text-[26px] font-semibold tracking-tight">
						{{ t('recover.title') }}
					</h1>
					<p class="text-muted text-[15px]">
						{{ t('recover.text') }}
					</p>
				</div>
				<RecoverForm @help="showLocked('#help')" />
				<Button
					variant="text"
					class="self-start"
					@click="showLocked('')"
				>
					{{ t('setup.back') }}
				</Button>
			</template>

			<UnlockForm
				v-else
				:notice="
					exists
						? t(
								savingMethod === 'server'
									? 'unlock.existsServer'
									: 'unlock.exists'
							)
						: undefined
				"
				:welcome="welcome && !exists"
				@recover="showLocked('#recover')"
				@help="showLocked('#help')"
				@create="showLocked('#setup')"
			>
				<template #default="{ isTyping }">
					<PasskeyUnlock
						:is-from-popup="isFromPopup"
						:is-typing="isTyping"
					/>
				</template>
			</UnlockForm>
		</main>
	</div>
</template>
