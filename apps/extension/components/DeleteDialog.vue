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
	import { finalText } from '@@/composables/useTrashList';
	import { readable, descendantIds, titleOf } from '@@/utils/items';
	import { StorageError } from '@@/utils/records';
	import type { Item } from '@@/types/items';

	// Moves `item` to the trash, and only asks first for a folder with
	// something in it. What does not open, and what does not fit into the
	// trash, is deleted for good after a question.
	const props = defineProps<{ item: Item }>();
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{
		// `trashed` if it can be brought back
		deleted: [id: string, trashed?: string];
		openTrash: [];
	}>();

	const { t } = useI18n();
	const {
		items: stored,
		trash,
		vaults,
		load,
		remove,
		moveToTrash,
	} = useItems();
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
	// The others may still open it: for them it goes into the trash
	const isShared = computed(
		() => vaults.value.find((v) => v.id === item.value.vaultId)?.shared
	);
	const inside = computed(
		() => descendantIds(items.value, props.item.id).length - 1
	);

	const shown = ref(false);
	// Why it does not fit into the trash
	const refused = ref<'full' | 'itemTooLarge'>();
	const final = computed(
		() =>
			!!refused.value ||
			(item.value.type === 'unreadable' && !isShared.value)
	);
	const failed = ref(false);
	// The count must be right before it can be confirmed
	const loaded = ref(false);
	const busy = ref(false);

	watch(
		open,
		(value) => {
			if (!value) return;
			failed.value = loaded.value = false;
			refused.value = undefined;
			// At once where the list knows already: the focus returns to where it
			// is now
			shown.value =
				final.value ||
				(props.item.type === 'folder' && inside.value > 0);
			load().then(
				() => {
					loaded.value = true;
					if (final.value) shown.value = true;
					else if (item.value.type === 'folder' && inside.value)
						shown.value = true;
					else void submit();
				},
				() => (failed.value = shown.value = true)
			);
		},
		{ immediate: true }
	);

	const refusal = computed(() => {
		if (refused.value === 'full') return t('trash.full');
		return item.value.type === 'folder' && inside.value
			? t('trash.tooLargeInside')
			: t('trash.tooLarge');
	});

	const heading = computed(() => {
		if (final.value) return t('delete.title', { title: title.value });
		return item.value.type === 'folder'
			? t('trash.askFolderTitle', { name: title.value })
			: t('trash.askTitle', { title: title.value });
	});
	const description = computed(() => {
		if (!loaded.value) return undefined;
		if (final.value)
			return finalText(t, savingMethod.value, item.value, inside.value);
		return item.value.type === 'folder' && inside.value
			? t('trash.askFolder', { n: inside.value }, inside.value)
			: undefined;
	});

	async function submit() {
		if (busy.value) return;
		failed.value = false;
		busy.value = true;
		const { id } = props.item;
		// The list may lose it before the answer
		const named = title.value;
		const trashing = !final.value;
		try {
			let moved = false;
			if (trashing) moved = await moveToTrash(id);
			else await remove(id);
			open.value = false;
			emit('deleted', id, moved ? named : undefined);
		} catch (error) {
			shown.value = true;
			if (
				trashing &&
				error instanceof StorageError &&
				(error.code === 'full' || error.code === 'itemTooLarge')
			)
				refused.value = error.code;
			else failed.value = true;
		} finally {
			busy.value = false;
		}
	}

	function toTrash() {
		open.value = false;
		emit('openTrash');
	}
</script>

<template>
	<Dialog
		:open="open && shown"
		role="alertdialog"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
		@update:open="open = $event"
	>
		<DialogContent
			:title="heading"
			:description="description"
			:close-label="t('common.close')"
			:closable="!busy"
			size="sm"
			class="wrap-anywhere"
		>
			<Alert v-if="refused" status="warn">
				{{ refusal }}
			</Alert>
			<Alert v-if="failed" status="danger">
				{{ t('delete.failed') }}
			</Alert>
			<template #footer>
				<Button variant="text" :disabled="busy" @click="open = false">
					{{ t('common.cancel') }}
				</Button>
				<Button
					v-if="refused === 'full' && trash.length > 0"
					variant="soft"
					:disabled="busy"
					@click="toTrash"
				>
					{{ t('trash.open') }}
				</Button>
				<Button
					:variant="final ? 'danger' : 'primary'"
					:loading="busy"
					:disabled="!loaded"
					@click="submit"
				>
					{{ t(final ? 'delete.submit' : 'trash.move') }}
				</Button>
			</template>
		</DialogContent>
	</Dialog>
</template>
