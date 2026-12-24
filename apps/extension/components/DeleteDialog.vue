<script lang="ts" setup>
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import { useItems } from '@@/composables/useItems';
	import { descendantIds, titleOf } from '@@/utils/items';
	import type { Item } from '@@/types/items';

	const props = defineProps<{ item: Item }>();
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ deleted: [] }>();

	const { t } = useI18n();
	const { items, load, remove } = useItems();

	const failed = ref(false);
	// The count must be right before it can be confirmed
	const loaded = ref(false);
	const busy = ref(false);

	watch(
		open,
		(value) => {
			if (!value) return;
			failed.value = false;
			loaded.value = false;
			load().then(
				() => (loaded.value = true),
				() => (failed.value = true)
			);
		},
		{ immediate: true }
	);

	const description = computed(() => {
		if (!loaded.value) return undefined;
		const count = descendantIds(items.value, props.item.id).length - 1;
		const what =
			props.item.type !== 'folder'
				? t('delete.entry')
				: count === 0
					? t('delete.emptyFolder')
					: t('delete.folder', { n: count }, count);
		return `${what} ${t('delete.final')}`;
	});

	async function submit() {
		if (busy.value) return;
		failed.value = false;
		busy.value = true;
		try {
			await remove(props.item.id);
			open.value = false;
			emit('deleted');
		} catch {
			failed.value = true;
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog v-model:open="open" role="alertdialog">
		<DialogContent
			:title="t('delete.title', { title: titleOf(item) })"
			:description="description"
			size="sm"
			class="wrap-anywhere"
		>
			<Alert v-if="failed" status="danger">
				{{ t('delete.failed') }}
			</Alert>
			<template #footer>
				<Button variant="text" @click="open = false">
					{{ t('common.cancel') }}
				</Button>
				<Button
					variant="danger"
					:loading="busy"
					:disabled="!loaded"
					@click="submit"
				>
					{{ t('delete.submit') }}
				</Button>
			</template>
		</DialogContent>
	</Dialog>
</template>
