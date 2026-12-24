<script lang="ts" setup>
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import { useItems } from '@@/composables/useItems';
	import { MAX_VAULT_NAME } from '@@/utils/items';
	import type { Vault } from '@@/types/items';

	// `vault`: the one to rename, else a new one
	const props = defineProps<{ vault?: Vault }>();
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { createVault, renameVault } = useItems();

	const name = ref('');
	const failed = shallowRef<unknown>(null);
	const busy = ref(false);
	const dirty = computed(() => name.value !== (props.vault?.name ?? ''));

	watch(
		open,
		(value) => {
			if (!value) return;
			name.value = props.vault?.name ?? '';
			failed.value = null;
		},
		{ immediate: true }
	);

	async function submit() {
		if (busy.value || !name.value.trim()) return;
		failed.value = null;
		busy.value = true;
		try {
			if (props.vault) await renameVault(props.vault.id, name.value);
			else await createVault(name.value);
			open.value = false;
		} catch (error) {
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
			:title="t(vault ? 'vault.rename' : 'vault.new')"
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
						:maxlength="MAX_VAULT_NAME"
					/>
				</Field>
				<p v-if="!vault" class="text-muted text-[13px]">
					{{ t('vault.ownKey') }}
				</p>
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
						{{ t(vault ? 'common.save' : 'vault.create') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
