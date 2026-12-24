<script lang="ts" setup>
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import { useItems } from '@@/composables/useItems';
	import { canMove, folderOptions } from '@@/utils/items';
	import type { Folder } from '@@/types/items';

	const props = defineProps<{ folder?: Folder; parentId: string | null }>();
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { items, load, save } = useItems();

	let id = '';
	const name = ref('');
	const chosen = ref<string | null>(null);
	const failed = ref(false);
	const busy = ref(false);

	watch(
		open,
		(value) => {
			if (!value) return;
			id = props.folder?.id ?? crypto.randomUUID();
			name.value = props.folder?.name ?? '';
			chosen.value = props.folder
				? props.folder.parentId
				: props.parentId;
			failed.value = false;
			load().catch((error: unknown) => {
				// eslint-disable-next-line no-console -- without folders the dialog still saves
				console.error('[WireLock]', error);
			});
		},
		{ immediate: true }
	);

	const folders = computed(() => [
		{ value: '', label: t('entry.noFolder') },
		...folderOptions(items.value, props.folder?.id),
	]);
	const parent = computed({
		get: () =>
			folders.value.some((f) => f.value === chosen.value)
				? chosen.value!
				: '',
		set: (value: string) => (chosen.value = value || null),
	});

	async function submit() {
		if (busy.value || !name.value.trim()) return;
		failed.value = false;
		busy.value = true;
		try {
			await save({
				id,
				type: 'folder',
				name: name.value.trim(),
				// Another window may have moved the parent into this folder
				parentId: canMove(items.value, id, chosen.value)
					? chosen.value
					: null,
				createdAt: props.folder?.createdAt ?? Date.now(),
			});
			open.value = false;
		} catch {
			failed.value = true;
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog v-model:open="open">
		<DialogContent
			:title="t(folder ? 'folder.rename' : 'folder.new')"
			:close-label="t('common.close')"
			size="sm"
			closable
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<Field :label="t('folder.name')">
					<Input v-model="name" autocomplete="off" />
				</Field>
				<Field :label="t('folder.parent')">
					<NativeSelect v-model="parent" :items="folders" />
				</Field>
				<Alert v-if="failed" status="danger">
					{{ t('entry.saveFailed') }}
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="text" @click="open = false">
						{{ t('common.cancel') }}
					</Button>
					<Button
						type="submit"
						:loading="busy"
						:disabled="!name.trim()"
					>
						{{ t(folder ? 'common.save' : 'folder.create') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
