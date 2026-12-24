<script lang="ts" setup>
	import { ref, computed, onMounted, watch } from 'vue';
	import type { SavingMethod } from '@@/types/items';
	import SavingMethodSelector from '@@/components/SavingMethodSelector.vue';
	import UnlockView from '@@/components/UnlockView.vue';
	import RecoverView from '@@/components/RecoverView.vue';
	import RecoveryKeyView from '@@/components/RecoveryKeyView.vue';
	import MainView from '@@/components/MainView.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useApp } from '@@/composables/useApp';

	const { state, savingMethod, start, lock } = useApp();
	const { pendingRecoveryKey } = useAuth();

	// Stored only once a vault exists
	const chosenMethod = ref<SavingMethod | null>(null);
	const method = computed(() => savingMethod.value ?? chosenMethod.value);

	const recovering = ref(false);
	watch(state, (value) => {
		if (value !== 'locked') recovering.value = false;
	});

	onMounted(start);
</script>

<template>
	<div
		class="w-[400px] min-h-[260px] p-6 font-sans bg-white text-gray-900 dark:bg-neutral-900 dark:text-gray-100"
	>
		<div
			v-if="state === 'loading'"
			class="py-10 text-center text-gray-400 dark:text-neutral-400"
		>
			Laden…
		</div>

		<SavingMethodSelector
			v-else-if="state === 'setup' && !method"
			:model-value="method"
			@select="chosenMethod = $event"
		/>

		<template v-else-if="state === 'setup' || state === 'locked'">
			<RecoverView v-if="recovering" @back="recovering = false" />
			<UnlockView
				v-else
				:mode="state === 'setup' ? 'setup' : 'unlock'"
				:saving-method="method!"
				@forgot="recovering = true"
			/>
		</template>

		<RecoveryKeyView
			v-else-if="state === 'recoveryKey'"
			:recovery-key="pendingRecoveryKey!"
		/>

		<MainView v-else :key="method!" :saving-method="method!" @lock="lock" />
	</div>
</template>
