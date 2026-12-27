<script lang="ts" setup>
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft } from '@lucide/vue';
	import { Alert, IconButton } from '@wirecore/wirelayer-vue';
	import EntryForm from '@@/components/EntryForm.vue';
	import type { Place, ReadableItem } from '@@/types/items';

	defineProps<{
		preset: { title: string; url: string };
		place: Place;
		submitNow?: boolean;
		// The vault of the default folder is gone, or only for reading now
		isMissing?: boolean;
	}>();
	const emit = defineEmits<{ back: []; saved: [item: ReadableItem] }>();

	const busy = ref(false);
	const { t } = useI18n();
</script>

<template>
	<header
		class="border-line flex h-[52px] shrink-0 items-center gap-2 border-b px-2.5"
	>
		<IconButton
			:icon="ArrowLeft"
			:label="t('common.back')"
			:disabled="busy"
			variant="text"
			size="sm"
			@click="emit('back')"
		/>
		<h1 class="text-[15px] font-semibold">{{ t('popup.savePage') }}</h1>
	</header>
	<Alert v-if="isMissing" status="info" class="m-3.5 mb-0">
		{{ t('quickSave.missing') }}
	</Alert>
	<EntryForm
		v-model:busy="busy"
		type="bookmark"
		:preset="preset"
		:place="place"
		:submit-now="submitNow"
		@saved="emit('saved', $event)"
		@cancel="emit('back')"
	/>
</template>
