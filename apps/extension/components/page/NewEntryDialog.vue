<script lang="ts" setup>
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Dialog,
		DialogContent,
		SegmentedControl,
		SegmentedControlItem,
	} from '@wirecore/wirelayer-vue';
	import EntryForm from '@@/components/EntryForm.vue';
	import type { Item } from '@@/types/items';

	const props = defineProps<{
		type: 'bookmark' | 'note';
		parentId: string | null;
	}>();
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ saved: [item: Item] }>();

	const { t } = useI18n();
	const kind = ref(props.type);
	const busy = ref(false);

	function saved(item: Item) {
		open.value = false;
		emit('saved', item);
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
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
						:type="kind!"
						:parent-id="parentId"
						bare
						@saved="saved"
						@cancel="open = false"
					/>
				</KeepAlive>
			</div>
		</DialogContent>
	</Dialog>
</template>
