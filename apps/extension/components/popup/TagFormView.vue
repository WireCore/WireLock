<script lang="ts" setup>
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft } from '@lucide/vue';
	import { IconButton } from '@wirecore/wirelayer-vue';
	import TagForm from '@@/components/TagForm.vue';
	import type { Tag } from '@@/types/items';

	defineProps<{ vaultId: string; name: string }>();
	const emit = defineEmits<{ back: []; saved: [tag: Tag] }>();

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
		<h1 class="text-[15px] font-semibold">{{ t('tags.new') }}</h1>
	</header>
	<TagForm
		v-model:busy="busy"
		:vault-id="vaultId"
		:name="name"
		layout="popup"
		@saved="emit('saved', $event)"
		@cancel="emit('back')"
	/>
</template>
