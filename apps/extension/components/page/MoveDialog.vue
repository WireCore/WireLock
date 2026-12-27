<script lang="ts" setup>
	import { ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import PlaceFields from '@@/components/PlaceFields.vue';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import { useItems } from '@@/composables/useItems';
	import { usePlace } from '@@/composables/usePlace';
	import { titleOf } from '@@/utils/items';
	import type { Place, ReadableItem } from '@@/types/items';

	// `to`: where it was dropped
	const props = defineProps<{ item: ReadableItem; to?: Place }>();
	const open = defineModel<boolean>('open', { required: true });
	// Into or out of a vault of an organisation, with the id of the copy
	const emit = defineEmits<{ moved: [id: string] }>();

	const { t } = useI18n();
	const { items, load, moveItem } = useItems();
	const { place, begin, settle, chosen, refused, vaultName } = usePlace();
	const failed = shallowRef<unknown>(null);
	const busy = ref(false);
	// Moving needs the entry as stored now
	const loaded = ref(false);
	function read() {
		failed.value = null;
		load().then(
			() => {
				loaded.value = true;
				settle();
			},
			(error: unknown) => (failed.value = error)
		);
	}

	watch(
		open,
		(value) => {
			if (!value) return;
			begin(props.item.id, props.item);
			if (props.to) place.value = props.to;
			loaded.value = false;
			read();
		},
		{ immediate: true }
	);

	async function submit() {
		if (busy.value || !loaded.value) return;
		// Deleted elsewhere: nothing to move
		if (!items.value.some((i) => i.id === props.item.id)) {
			open.value = false;
			return;
		}
		failed.value = null;
		busy.value = true;
		try {
			const id = await moveItem(props.item.id, chosen());
			open.value = false;
			if (id !== props.item.id) emit('moved', id);
		} catch (error) {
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
			:title="t('page.moveTitle', { title: titleOf(item) })"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
			class="wrap-anywhere"
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<PlaceFields
					v-model="place"
					:folder-label="t('entry.folder')"
					:item="item"
					autofocus
				/>
				<Alert v-if="failed && !loaded" status="danger">
					{{ t('start.error') }}
					<Button variant="link" @click="read">
						{{ t('start.retry') }}
					</Button>
				</Alert>
				<StorageAlert
					v-else-if="failed"
					:error="failed"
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
					<Button type="submit" :loading="busy" :disabled="!loaded">
						{{ t('page.move') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
