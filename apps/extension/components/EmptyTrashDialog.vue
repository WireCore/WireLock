<script lang="ts" setup>
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import { useApp } from '@@/composables/useApp';
	import { useItems } from '@@/composables/useItems';
	import { finalText } from '@@/composables/useTrashList';
	import { titleOf } from '@@/utils/items';
	import { trashGroup, trashRoots } from '@@/utils/trash';
	import type { Trashed } from '@@/types/items';

	// Deletes for good: `item`, else all of the trash
	const props = defineProps<{ item?: Trashed }>();
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ done: [] }>();

	const { t, locale } = useI18n();
	const { trash, load, emptyTrash } = useItems();
	const { savingMethod } = useApp();

	// What the question names, and only that goes
	const shown = ref<Trashed[]>([]);
	const failed = ref(false);
	const busy = ref(false);

	function finish() {
		open.value = false;
		emit('done');
	}

	watch(
		open,
		(value) => {
			if (!value) return;
			failed.value = false;
			shown.value = [];
			load().then(
				() => {
					shown.value = trashRoots(trash.value).filter(
						(i) => !props.item || i.id === props.item.id
					);
					// Another window was faster
					if (shown.value.length === 0) finish();
				},
				() => (failed.value = true)
			);
		},
		{ immediate: true }
	);

	const inside = (id: string) => trashGroup(trash.value, id).length - 1;
	const title = computed(() => {
		const { item } = props;
		if (!item) return t('trash.emptyTitle');
		return t('delete.title', {
			title:
				item.type === 'unreadable'
					? t('unreadable.title')
					: titleOf(item),
		});
	});
	const description = computed(() => {
		const list = shown.value;
		if (list.length === 0) return undefined;
		if (props.item)
			return finalText(
				t,
				savingMethod.value,
				list[0],
				inside(list[0].id)
			);
		const folders = list.filter((i) => i.type === 'folder');
		const entries = list.length - folders.length;
		const what = new Intl.ListFormat(locale.value).format([
			...(entries ? [t('trash.entries', { n: entries }, entries)] : []),
			...folders.map(({ id, name }) => {
				const n = inside(id);
				return t('trash.folderNamed', { name, n }, n);
			}),
		]);
		return t(
			'trash.emptying',
			{ what: what.charAt(0).toUpperCase() + what.slice(1) },
			entries + folders.length
		);
	});

	async function submit() {
		if (busy.value) return;
		failed.value = false;
		busy.value = true;
		try {
			await emptyTrash(shown.value.map((i) => i.id));
			finish();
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
			:title="title"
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
					:disabled="shown.length === 0"
					@click="submit"
				>
					{{ t('delete.submit') }}
				</Button>
			</template>
		</DialogContent>
	</Dialog>
</template>
