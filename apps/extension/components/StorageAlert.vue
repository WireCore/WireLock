<script lang="ts" setup>
	import { computed, inject, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import CloudUsage from '@@/components/CloudUsage.vue';
	import { report } from '@@/composables/useApp';
	import { openPage } from '@@/utils/pages';
	import { StorageError } from '@@/utils/records';

	// Why something could not be saved
	const props = defineProps<{ error: unknown }>();

	const { t } = useI18n();
	const code = computed(() =>
		props.error instanceof StorageError ? props.error.code : undefined
	);
	const message = computed(() => {
		if (code.value === 'itemTooLarge') return 'settings.itemLimit';
		return code.value === 'cycle' ? 'folder.cycle' : 'entry.saveFailed';
	});
	// The full page provides its own way, which asks about unsaved input
	const toMove = inject('toMove', () => void openPage('settings'));

	// Not every browser can tell how full its cloud is
	const used = ref<number>();
	onMounted(() => {
		const { sync } = browser.storage;
		if (code.value !== 'full' || typeof sync.getBytesInUse !== 'function')
			return;
		sync.getBytesInUse(null).then((bytes) => (used.value = bytes), report);
	});
</script>

<template>
	<Alert status="danger">
		<div v-if="code === 'full'" class="flex flex-col items-start gap-2">
			<span class="font-semibold">{{ t('storage.full') }}</span>
			<span>{{ t('storage.fullText') }}</span>
			<CloudUsage v-if="used !== undefined" :used="used" class="w-full" />
			<Button variant="link" @click="toMove">
				{{ t('settings.move') }}
			</Button>
		</div>
		<template v-else>{{ t(message) }}</template>
	</Alert>
</template>
