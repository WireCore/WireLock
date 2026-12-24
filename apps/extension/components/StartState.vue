<script lang="ts" setup>
	import { onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import { useApp } from '@@/composables/useApp';

	const { t } = useI18n();
	const { start } = useApp();
	const failed = ref(false);

	async function load() {
		failed.value = false;
		try {
			await start();
		} catch (error) {
			// eslint-disable-next-line no-console -- only trace of the cause
			console.error('[WireLock]', error);
			failed.value = true;
		}
	}
	onMounted(load);
</script>

<template>
	<div class="flex flex-col items-center gap-4 p-10 text-center">
		<template v-if="failed">
			<Alert status="danger">{{ t('start.error') }}</Alert>
			<Button @click="load">{{ t('start.retry') }}</Button>
		</template>
		<p v-else class="text-muted">{{ t('loading') }}</p>
	</div>
</template>
