<script lang="ts" setup>
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, Copy, Trash2 } from '@lucide/vue';
	import { Button, IconButton } from '@wirecore/wirelayer-vue';
	import EntryForm from '@@/components/EntryForm.vue';
	import { copyText } from '@@/utils/clipboard';
	import type { Place, ReadableItem, Note } from '@@/types/items';

	defineProps<{ item?: Note; place: Place }>();
	const emit = defineEmits<{
		back: [];
		delete: [];
		saved: [item: ReadableItem];
	}>();

	const busy = ref(false);
	const dirty = defineModel<boolean>('dirty', { default: false });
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
		<h1 class="flex-1 text-[15px] font-semibold">
			{{ t(item ? 'entry.note' : 'popup.newNote') }}
		</h1>
		<IconButton
			v-if="item"
			:icon="Trash2"
			:label="t('entry.delete')"
			:disabled="busy"
			variant="text"
			size="sm"
			@click="emit('delete')"
		/>
	</header>
	<EntryForm
		v-model:busy="busy"
		v-model:dirty="dirty"
		:item="item"
		type="note"
		:place="item ?? place"
		@saved="emit('saved', $event)"
		@cancel="emit('back')"
	>
		<template v-if="item" #secondary="{ content }">
			<Button
				variant="text"
				:leading-icon="Copy"
				:disabled="!content"
				@click="
					copyText(content, t('entry.copied'), t('entry.copyFailed'))
				"
			>
				{{ t('entry.copy') }}
			</Button>
		</template>
	</EntryForm>
</template>
