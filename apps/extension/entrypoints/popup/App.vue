<script lang="ts" setup>
	import { ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft } from '@lucide/vue';
	import { Button, IconButton } from '@wirecore/wirelayer-vue';
	import StartState from '@@/components/StartState.vue';
	import StartView from '@@/components/popup/StartView.vue';
	import UnlockForm from '@@/components/UnlockForm.vue';
	import RecoverForm from '@@/components/RecoverForm.vue';
	import EntriesView from '@@/components/popup/EntriesView.vue';
	import { useApp } from '@@/composables/useApp';
	import { report } from '@@/utils/report';
	import { openPage } from '@@/utils/pages';
	import { takeQuickSave, type QuickSave } from '@@/utils/quickSave';

	const { t } = useI18n();
	const { state, savingMethod, lock } = useApp();

	// What the context menu or the shortcut wants saved. Unlocking goes on with
	// it, locking drops it.
	const quickSave = ref<QuickSave | null>(null);
	void takeQuickSave().then((page) => (quickSave.value = page));

	const recovering = ref(false);
	watch(state, (value, before) => {
		if (value !== 'locked') recovering.value = false;
		if (before === 'open') quickSave.value = null;
	});
</script>

<template>
	<div class="bg-bg text-fg flex h-[600px] w-[380px] flex-col">
		<StartState v-if="state === 'loading'" />

		<EntriesView
			v-else-if="state === 'open'"
			:saving-method="savingMethod!"
			:quick-save="quickSave"
			@lock="lock().catch(report)"
		/>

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
			<UnlockForm
				:page="quickSave ?? undefined"
				@recover="recovering = true"
			/>
		</main>
	</div>
</template>
