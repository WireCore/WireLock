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
	const { trash, load, emptyTrash, mayIn } = useItems();
	const { savingMethod } = useApp();

	// What the question names, and only that goes. `inside`: of a folder
	const shown = ref<{ item: Trashed; inside: number }[]>([]);
	const insideOf = (id: string) => trashGroup(trash.value, id).length - 1;
	// What arrives in a folder goes with it. The last count stays while the
	// dialog closes.
	watch(trash, () => {
		for (const entry of shown.value)
			if (trash.value.some((i) => i.id === entry.item.id))
				entry.inside = insideOf(entry.item.id);
	});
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
					shown.value = trashRoots(trash.value)
						.filter((i) =>
							props.item
								? i.id === props.item.id
								: (i.type !== 'unreadable' || !i.noVault) &&
									mayIn(i.vaultId, 'manage')
						)
						.map((item) => ({
							item,
							inside: insideOf(item.id),
						}));
					// Another window was faster
					if (shown.value.length === 0) finish();
				},
				() => (failed.value = true)
			);
		},
		{ immediate: true }
	);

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
		if (props.item) {
			const [{ item, inside }] = list;
			return finalText(t, savingMethod.value, item, inside);
		}
		const folders = list.flatMap(({ item, inside }) =>
			item.type === 'folder' ? [{ name: item.name, n: inside }] : []
		);
		const broken = list.filter((i) => i.item.type === 'unreadable').length;
		const entries = list.length - folders.length - broken;
		const what = new Intl.ListFormat(locale.value).format([
			...(entries ? [t('trash.entries', { n: entries }, entries)] : []),
			...folders.map((f) => t('trash.folderNamed', f, f.n)),
			...(broken ? [t('trash.unreadable', { n: broken }, broken)] : []),
		]);
		return t(
			'trash.emptying',
			{ what: what.charAt(0).toUpperCase() + what.slice(1) },
			list.length
		);
	});

	async function submit() {
		if (busy.value) return;
		failed.value = false;
		busy.value = true;
		try {
			await emptyTrash(shown.value.map(({ item }) => item.id));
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
