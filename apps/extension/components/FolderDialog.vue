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
	import { randomId } from '@wirelock/core';
	import { StorageError } from '@@/utils/records';
	import { useItems } from '@@/composables/useItems';
	import { readable, folderOptions } from '@@/utils/items';
	import type { Folder } from '@@/types/items';

	const props = defineProps<{ folder?: Folder; parentId: string | null }>();
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { items: stored, vaults, load, save } = useItems();
	const items = computed(() => readable(stored.value));

	let id = '';
	const name = ref('');
	const chosen = ref<string | null>(null);
	const failed = ref('');
	const busy = ref(false);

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

	watch(
		open,
		(value) => {
			if (!value) return;
			id = props.folder?.id ?? randomId();
			name.value = props.folder?.name ?? '';
			chosen.value = props.folder
				? props.folder.parentId
				: props.parentId;
			failed.value = '';
			load().then(
				// A parent which the field cannot offer is none
				() => (chosen.value = parent.value || null),
				// eslint-disable-next-line no-console -- without folders the dialog still saves
				(error: unknown) => console.error('[WireLock]', error)
			);
		},
		{ immediate: true }
	);

	async function submit() {
		if (busy.value || !name.value.trim()) return;
		failed.value = '';
		busy.value = true;
		try {
			await save({
				id,
				vaultId: props.folder?.vaultId ?? vaults.value[0]?.id ?? '',
				type: 'folder',
				name: name.value.trim(),
				parentId: chosen.value,
				createdAt: props.folder?.createdAt ?? Date.now(),
			});
			open.value = false;
		} catch (error) {
			const cycle =
				error instanceof StorageError && error.code === 'cycle';
			// The field shows none by now; keep it that way
			if (cycle) chosen.value = null;
			failed.value = cycle ? 'folder.cycle' : 'entry.saveFailed';
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="!busy"
	>
		<DialogContent
			:title="t(folder ? 'folder.rename' : 'folder.new')"
			:close-label="t('common.close')"
			size="sm"
			:closable="!busy"
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<Field :label="t('folder.name')">
					<Input v-model="name" data-autofocus autocomplete="off" />
				</Field>
				<Field :label="t('folder.parent')">
					<NativeSelect v-model="parent" :items="folders" />
				</Field>
				<Alert v-if="failed" status="danger">
					{{ t(failed) }}
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="busy"
						@click="open = false"
					>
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
