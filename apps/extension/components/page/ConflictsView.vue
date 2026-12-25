<script lang="ts" setup>
	// app.html#conflicts: what a sync has left for the user to choose
	import { onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button } from '@wirecore/wirelayer-vue';
	import ConflictView from './ConflictView.vue';
	import { useSync } from '@@/composables/useSync';
	import { vFocus } from '@@/utils/focus';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const emit = defineEmits<{ leave: [] }>();

	const { t } = useI18n();
	const { start, syncNow } = useSync();

	// Merges first what needs no question
	const isReady = ref(false);
	onMounted(async () => {
		await start().catch(report);
		isReady.value = true;
	});

	const isSyncing = ref(false);
	async function sync() {
		if (isSyncing.value) return;
		isSyncing.value = true;
		// Why it fails is in the notice above
		await syncNow().catch(report);
		isSyncing.value = false;
	}

	function leave(some: boolean) {
		if (some) notify({ title: t('conflict.allDone'), type: 'success' });
		emit('leave');
	}
</script>

<template>
	<section
		:aria-label="t('conflict.heading')"
		class="mx-auto w-full max-w-[944px] px-8 py-10 max-[760px]:px-4"
	>
		<ConflictView
			v-if="isReady"
			:mine="t('conflict.mine')"
			:theirs="t('conflict.theirs')"
			@settled="leave"
		>
			<template #waiting>
				<div class="flex flex-col items-start gap-4">
					<h1
						v-focus
						tabindex="-1"
						class="text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
					>
						{{ t('conflict.waiting') }}
					</h1>
					<p class="text-muted max-w-[620px] text-[15px] text-pretty">
						{{ t('conflict.waitingText') }}
					</p>
					<Button :loading="isSyncing" @click="sync">
						{{ t('conflict.sync') }}
					</Button>
				</div>
			</template>
		</ConflictView>
	</section>
</template>
