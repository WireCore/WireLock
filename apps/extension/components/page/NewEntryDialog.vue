<script lang="ts" setup>
	import { reactive, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Dialog,
		DialogContent,
		SegmentedControl,
		SegmentedControlItem,
	} from '@wirecore/wirelayer-vue';
	import EntryForm from '@@/components/EntryForm.vue';
	import type { ReadableItem } from '@@/types/items';

	const props = defineProps<{
		type: 'bookmark' | 'note';
		parentId: string | null;
	}>();
	const open = defineModel<boolean>('open', { required: true });
	// Escape and × only ask to close; the parent decides
	const emit = defineEmits<{ saved: [item: ReadableItem]; close: [] }>();
	const dirty = defineModel<boolean>('dirty', { required: true });

	const { t } = useI18n();
	const kind = ref(props.type);
	const busy = ref(false);
	// Each kind keeps its own input
	const changed = reactive({ bookmark: false, note: false });
	watch(
		() => changed.bookmark || changed.note,
		(value) => (dirty.value = value)
	);

	function saved(item: ReadableItem) {
		open.value = false;
		emit('saved', item);
	}
</script>

<template>
	<Dialog
		:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
		@update:open="!$event && emit('close')"
	>
		<DialogContent
			:title="t('page.newEntry')"
			:close-label="t('common.close')"
			:closable="!busy"
			size="lg"
		>
			<div class="flex flex-col gap-5">
				<SegmentedControl
					v-model="kind"
					:label="t('page.kind')"
					:disabled="busy"
					class="self-start"
				>
					<SegmentedControlItem
						value="bookmark"
						:label="t('page.bookmark')"
					/>
					<SegmentedControlItem
						value="note"
						:label="t('entry.note')"
					/>
				</SegmentedControl>
				<!-- Kept alive: switching the kind loses no input -->
				<KeepAlive>
					<EntryForm
						:key="kind!"
						v-model:busy="busy"
						v-model:dirty="changed[kind!]"
						:type="kind!"
						:parent-id="parentId"
						bare
						no-focus
						@saved="saved"
						@cancel="open = false"
					/>
				</KeepAlive>
			</div>
		</DialogContent>
	</Dialog>
</template>
