<script lang="ts" setup>
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import { randomId } from '@wirelock/core';
	import StorageAlert from '@@/components/StorageAlert.vue';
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
	const failed = shallowRef<unknown>(null);
	const busy = ref(false);

	const dirty = computed(
		() =>
			name.value !== (props.folder?.name ?? '') ||
			chosen.value !==
				(props.folder ? props.folder.parentId : props.parentId)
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

	watch(
		open,
		(value) => {
			if (!value) return;
			id = props.folder?.id ?? randomId();
			name.value = props.folder?.name ?? '';
			chosen.value = props.folder
				? props.folder.parentId
				: props.parentId;
			failed.value = null;
			load().then(
				() => {
					// A parent which the field cannot offer is none; one which
					// has not arrived yet stays
					if (
						!parent.value &&
						items.value.some((i) => i.id === chosen.value)
					)
						chosen.value = null;
				},
				// eslint-disable-next-line no-console -- without folders the dialog still saves
				(error: unknown) => console.error('[WireLock]', error)
			);
		},
		{ immediate: true }
	);

	async function submit() {
		if (busy.value || !name.value.trim()) return;
		failed.value = null;
		busy.value = true;
		try {
			// The first load has failed or is not done
			if (vaults.value.length === 0) await load();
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
			// The field shows none by now; keep it that way
			if (error instanceof StorageError && error.code === 'cycle')
				chosen.value = null;
			failed.value = error;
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
				<StorageAlert v-if="failed" :error="failed" :dirty="dirty" />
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
