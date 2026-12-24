<script lang="ts" setup>
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft } from '@lucide/vue';
	import { IconButton } from '@wirecore/wirelayer-vue';
	import EntryForm from '@@/components/EntryForm.vue';
	import type { ReadableItem } from '@@/types/items';

	defineProps<{
		preset: { title: string; url: string };
		parentId: string | null;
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
	<EntryForm
		v-model:busy="busy"
		type="bookmark"
		:preset="preset"
		:parent-id="parentId"
		@saved="emit('saved', $event)"
		@cancel="emit('back')"
	/>
</template>
