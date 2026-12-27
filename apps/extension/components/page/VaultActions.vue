<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Pencil, Trash2 } from '@lucide/vue';
	import ActionsDialog from '@@/components/page/ActionsDialog.vue';
	import { useItems } from '@@/composables/useItems';
	import type { Vault } from '@@/types/items';

	const props = defineProps<{ vault: Vault }>();
	const emit = defineEmits<{ select: [action: string] }>();

	const { t } = useI18n();
	const { ownVaults } = useItems();
	// The last own vault stays: the settings can reset everything
	const actions = computed(() =>
		[
			{ action: 'rename', label: t('folder.rename'), icon: Pencil },
			{ action: 'delete', label: t('vault.delete'), icon: Trash2 },
		].filter(
			// One of an organisation is only here if the server has it no more
			({ action }) =>
				props.vault.shared
					? action === 'delete'
					: action !== 'delete' || ownVaults.value.length > 1
		)
	);
</script>

<template>
	<ActionsDialog
		:label="t('vault.actions')"
		:title="t('vault.title', { name: vault.name })"
		:actions="actions"
		@select="emit('select', $event)"
	/>
</template>
