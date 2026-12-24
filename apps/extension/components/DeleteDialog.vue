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
	import { useApp } from '@@/composables/useApp';
	import { readable, descendantIds, titleOf } from '@@/utils/items';
	import type { Item } from '@@/types/items';

	const props = defineProps<{ item: Item }>();
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ deleted: [] }>();

	const { t } = useI18n();
	const { items: stored, load, remove } = useItems();
	const items = computed(() => readable(stored.value));
	const { savingMethod } = useApp();
	// As stored now: what did not open may be a folder after all
	const item = computed(
		() => stored.value.find((i) => i.id === props.item.id) ?? props.item
	);
	const title = computed(() =>
		item.value.type === 'unreadable'
			? t('unreadable.title')
			: titleOf(item.value)
	);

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
		let what = '';
		if (item.value.type === 'folder')
			what = count
				? t('delete.folder', { n: count }, count)
				: t('delete.emptyFolder');
		// Only the browser cloud has other devices
		else if (savingMethod.value === 'browsercloud')
			what = t('delete.entry');
		return `${what} ${t('delete.final')}`.trim();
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
	<Dialog
		v-model:open="open"
		role="alertdialog"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="t('delete.title', { title })"
			:description="description"
			:close-label="t('common.close')"
			:closable="!busy"
			size="sm"
			class="wrap-anywhere"
		>
			<Alert v-if="failed" status="danger">
				{{ t('delete.failed') }}
			</Alert>
			<template #footer>
				<Button variant="text" :disabled="busy" @click="open = false">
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
