<script lang="ts" setup>
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import { StorageError } from '@@/utils/records';
	import { useItems } from '@@/composables/useItems';
	import { readable, folderOptions, titleOf } from '@@/utils/items';
	import type { ReadableItem } from '@@/types/items';

	const props = defineProps<{ item: ReadableItem }>();
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { items: stored, load, save } = useItems();
	const items = computed(() => readable(stored.value));

	const chosen = ref<string | null>(null);
	const failed = ref('');
	const busy = ref(false);
	// Moving needs the entry as stored now
	const loaded = ref(false);
	function read() {
		failed.value = '';
		load().then(
			() => {
				loaded.value = true;
				// A parent which the field cannot offer is none
				chosen.value = folder.value || null;
			},
			() => (failed.value = 'start.error')
		);
	}

	watch(
		open,
		(value) => {
			if (!value) return;
			chosen.value = props.item.parentId;
			loaded.value = false;
			read();
		},
		{ immediate: true }
	);

	// Only where `canMove` allows: never into itself
	const folders = computed(() => [
		{ value: '', label: t('entry.noFolder') },
		...folderOptions(items.value, props.item.id),
	]);
	const folder = computed({
		get: () =>
			folders.value.some((f) => f.value === chosen.value)
				? chosen.value!
				: '',
		set: (value: string) => (chosen.value = value || null),
	});

	async function submit() {
		if (busy.value || !loaded.value) return;
		const item = items.value.find((i) => i.id === props.item.id);
		// Deleted elsewhere: nothing to move
		if (!item) {
			open.value = false;
			return;
		}
		failed.value = '';
		busy.value = true;
		try {
			await save({ ...item, parentId: chosen.value });
			open.value = false;
		} catch (error) {
			const cycle =
				error instanceof StorageError && error.code === 'cycle';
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
			:title="t('page.moveTitle', { title: titleOf(item) })"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
			class="wrap-anywhere"
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<Field :label="t('entry.folder')">
					<NativeSelect
						v-model="folder"
						:items="folders"
						data-autofocus
					/>
				</Field>
				<Alert v-if="failed" status="danger">
					{{ t(failed) }}
					<Button v-if="!loaded" variant="link" @click="read">
						{{ t('start.retry') }}
					</Button>
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="busy"
						@click="open = false"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button type="submit" :loading="busy" :disabled="!loaded">
						{{ t('page.move') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
