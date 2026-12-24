<script lang="ts" setup>
	import { ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft } from '@lucide/vue';
	import { Button, IconButton } from '@wirecore/wirelayer-vue';
	import StartState from '@@/components/StartState.vue';
	import StartView from '@@/components/popup/StartView.vue';
	import UnlockForm from '@@/components/UnlockForm.vue';
	import RecoverForm from '@@/components/RecoverForm.vue';
	import MainView from '@@/components/MainView.vue';
	import { useApp } from '@@/composables/useApp';
	import { openPage } from '@@/utils/pages';

	const { t } = useI18n();
	const { state, savingMethod, lock } = useApp();

	const recovering = ref(false);
	watch(state, (value) => {
		if (value !== 'locked') recovering.value = false;
	});
</script>

<template>
	<!-- MainView keeps its old frame until the entries view replaces it -->
	<div
		v-if="state === 'open'"
		class="min-h-[260px] w-[400px] bg-white p-6 font-sans text-gray-900 dark:bg-neutral-900 dark:text-gray-100"
	>
		<MainView
			:key="savingMethod!"
			:saving-method="savingMethod!"
			@lock="lock"
		/>
	</div>

	<div v-else class="bg-bg text-fg flex h-[600px] w-[380px] flex-col">
		<StartState v-if="state === 'loading'" />

		<StartView v-else-if="state === 'setup'" />

		<main
			v-else-if="state === 'recoveryKey'"
			class="flex flex-1 flex-col justify-center gap-6 px-7 text-center"
		>
			<h1 class="text-[22px] font-semibold tracking-tight text-balance">
				{{ t('recoveryKey.pending') }}
			</h1>
			<Button block @click="openPage()">{{ t('page.open') }}</Button>
		</main>

		<template v-else-if="recovering">
			<header
				class="border-line flex h-[52px] shrink-0 items-center gap-2 border-b px-2.5"
			>
				<IconButton
					:icon="ArrowLeft"
					:label="t('setup.back')"
					variant="text"
					size="sm"
					@click="recovering = false"
				/>
				<h1 class="text-[15px] font-semibold">
					{{ t('recover.key') }}
				</h1>
			</header>
			<main class="flex flex-col gap-4 overflow-y-auto p-3.5">
				<p class="text-muted text-pretty">
					{{ t('recover.popupText') }}
				</p>
				<RecoverForm />
			</main>
		</template>

		<main v-else class="flex flex-1 flex-col justify-center px-7">
			<UnlockForm @recover="recovering = true" />
		</main>
	</div>
</template>
