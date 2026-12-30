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
	import OtherValue from '@@/components/OtherValue.vue';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import { useItems } from '@@/composables/useItems';
	import { ChangedError } from '@@/utils/changes';
	import { MAX_VAULT_NAME } from '@@/utils/items';
	import type { Vault } from '@@/types/items';

	// `vault`: the one to rename, else a new one
	const props = defineProps<{ vault?: Vault }>();
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { createVault, renameVault } = useItems();

	const name = ref('');
	// The name which the dialog began with, and what it has become elsewhere
	const start = ref('');
	const other = ref<string>();
	const failed = shallowRef<unknown>(null);
	const busy = ref(false);
	const dirty = computed(() => name.value !== start.value);
	function take() {
		name.value = start.value;
		other.value = undefined;
	}

	watch(
		open,
		(value) => {
			if (!value) return;
			name.value = start.value = props.vault?.name ?? '';
			other.value = undefined;
			failed.value = null;
		},
		{ immediate: true }
	);

	async function submit() {
		if (busy.value || !name.value.trim()) return;
		failed.value = null;
		other.value = undefined;
		busy.value = true;
		try {
			if (props.vault)
				await renameVault(props.vault.id, name.value, start.value);
			else await createVault(name.value);
			open.value = false;
		} catch (error) {
			if (error instanceof ChangedError)
				other.value = start.value = error.theirs.name;
			else failed.value = error;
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
						spellcheck="false"
						:maxlength="MAX_VAULT_NAME"
					/>
				</Field>
				<OtherValue
					v-if="other !== undefined"
					:value="other"
					@take="take"
				/>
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
