<script lang="ts" setup>
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, Copy, Trash2 } from '@lucide/vue';
	import { Button, IconButton } from '@wirecore/wirelayer-vue';
	import EntryForm from '@@/components/EntryForm.vue';
	import { useItems } from '@@/composables/useItems';
	import { copyText } from '@@/utils/clipboard';
	import { vFocus } from '@@/utils/focus';
	import type { Place, ReadableItem, Note } from '@@/types/items';

	const props = defineProps<{ item?: Note; place: Place }>();
	const emit = defineEmits<{
		back: [];
		delete: [];
		saved: [item: ReadableItem];
	}>();

	const busy = ref(false);
	const dirty = defineModel<boolean>('dirty', { default: false });
	const { t } = useI18n();
	const { mayIn } = useItems();
	// As it was opened: a form with typed text stays when the right goes
	const isReadOnly = !!props.item && !mayIn(props.item.vaultId);
</script>

<template>
	<header
		class="border-line flex h-[52px] shrink-0 items-center gap-2 border-b px-2.5"
	>
		<IconButton
			v-focus="isReadOnly"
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
			v-if="item && mayIn(item.vaultId)"
			:icon="Trash2"
			:label="t('entry.delete')"
			:disabled="busy"
			variant="text"
			size="sm"
			@click="emit('delete')"
		/>
	</header>
	<template v-if="item && isReadOnly">
		<main
			class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3.5 wrap-anywhere"
		>
			<h2 v-if="item.title" class="text-xl font-semibold tracking-tight">
				{{ item.title }}
			</h2>
			<p class="text-[15px] leading-relaxed whitespace-pre-wrap">
				{{ item.content }}
			</p>
		</main>
		<footer
			v-if="item.content"
			class="border-line flex shrink-0 border-t p-2.5"
		>
			<Button
				class="flex-1"
				variant="soft"
				:leading-icon="Copy"
				@click="
					copyText(
						item.content,
						t('entry.copied'),
						t('entry.copyFailed')
					)
				"
			>
				{{ t('entry.copy') }}
			</Button>
		</footer>
	</template>
	<EntryForm
		v-else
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
