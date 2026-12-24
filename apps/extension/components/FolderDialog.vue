<script lang="ts" setup>
	import {
		computed,
		nextTick,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import { randomId } from '@wirelock/core';
	import PlaceFields from '@@/components/PlaceFields.vue';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import { useItems } from '@@/composables/useItems';
	import { usePlace } from '@@/composables/usePlace';
	import type { Folder, Place } from '@@/types/items';

	// `place`: where a new folder goes
	const props = defineProps<{ folder?: Folder; place: Place }>();
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { vaults, load, save } = useItems();

	let id = '';
	const name = ref('');
	const {
		place: target,
		changed: moved,
		begin,
		settle,
		chosen,
		refused,
		vaultName,
	} = usePlace();
	const placeFields = useTemplateRef<{ focusVault: () => void }>(
		'placeFields'
	);
	const failed = shallowRef<unknown>(null);
	const busy = ref(false);

	const dirty = computed(
		() => name.value !== (props.folder?.name ?? '') || moved.value
	);

	watch(
		open,
		(value) => {
			if (!value) return;
			id = props.folder?.id ?? randomId();
			name.value = props.folder?.name ?? '';
			begin(id, props.folder ?? props.place);
			failed.value = null;
			load().then(
				settle,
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
			if (vaults.value.length === 0) {
				await load();
				// The vault field has only just appeared: seen before saving
				if (vaults.value.length > 1) {
					await nextTick();
					return placeFields.value?.focusVault();
				}
			}
			await save({
				id,
				...chosen(),
				type: 'folder',
				name: name.value.trim(),
				createdAt: props.folder?.createdAt ?? Date.now(),
			});
			open.value = false;
		} catch (error) {
			await refused(error);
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
				<PlaceFields
					ref="placeFields"
					v-model="target"
					:folder-label="t('folder.parent')"
					:without="folder?.id"
				/>
				<StorageAlert
					v-if="failed"
					:error="failed"
					:dirty="dirty"
					:vault="vaultName"
				/>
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
