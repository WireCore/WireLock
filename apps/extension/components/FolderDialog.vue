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
	import OtherValue from '@@/components/OtherValue.vue';
	import PlaceFields from '@@/components/PlaceFields.vue';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import { useItems } from '@@/composables/useItems';
	import { usePlace } from '@@/composables/usePlace';
	import { ChangedError } from '@@/utils/changes';
	import { readable } from '@@/utils/items';
	import type { Folder, Place } from '@@/types/items';

	// `place`: where a new folder goes
	const props = defineProps<{ folder?: Folder; place: Place }>();
	const open = defineModel<boolean>('open', { required: true });
	// Into or out of a vault of an organisation, with the id of the copy
	const emit = defineEmits<{ moved: [id: string] }>();

	const { t } = useI18n();
	const { items, writable, load, save } = useItems();

	let id = '';
	const name = ref('');
	// The name which the dialog began with, and what it has become elsewhere
	const start = ref('');
	const other = ref<string>();
	const {
		place: target,
		start: startPlace,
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

	const dirty = computed(() => name.value !== start.value || moved.value);
	function take() {
		name.value = start.value;
		other.value = undefined;
	}

	watch(
		open,
		(value) => {
			if (!value) return;
			id = props.folder?.id ?? randomId();
			name.value = start.value = props.folder?.name ?? '';
			other.value = undefined;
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
		other.value = undefined;
		busy.value = true;
		try {
			// The first load has failed or is not done
			if (writable.value.length === 0) {
				await load();
				// The vault field has only just appeared: seen before saving
				if (writable.value.length > 1) {
					await nextTick();
					return placeFields.value?.focusVault();
				}
			}
			const { folder } = props;
			const saved = await save(
				{
					id,
					...chosen(),
					type: 'folder',
					// What was not changed goes back as it came
					name:
						name.value === start.value
							? start.value
							: name.value.trim(),
					createdAt: folder?.createdAt ?? Date.now(),
				},
				undefined,
				undefined,
				folder && {
					...folder,
					...startPlace.value,
					name: start.value,
				}
			);
			open.value = false;
			// Without the old one here, nothing moves: it is a copy
			if (
				saved.id !== id &&
				readable(items.value).some((i) => i.id === id)
			)
				emit('moved', saved.id);
		} catch (error) {
			if (error instanceof ChangedError) {
				other.value = start.value = error.theirs.name;
				return;
			}
			failed.value = await refused(error);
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
					<Input
						v-model="name"
						data-autofocus
						autocomplete="off"
						spellcheck="false"
					/>
				</Field>
				<OtherValue
					v-if="other !== undefined"
					:value="other"
					@take="take"
				/>
				<PlaceFields
					ref="placeFields"
					v-model="target"
					:folder-label="t('folder.parent')"
					:item="folder"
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
