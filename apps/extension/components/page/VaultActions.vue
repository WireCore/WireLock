<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Pencil, Trash2, Users } from '@lucide/vue';
	import ActionsDialog from '@@/components/page/ActionsDialog.vue';
	import { useItems } from '@@/composables/useItems';
	import type { Vault } from '@@/types/items';

	// `named`: there are several of these
	const props = defineProps<{ vault: Vault; named?: boolean }>();
	const emit = defineEmits<{ select: [action: string] }>();

	const { t } = useI18n();
	const { ownVaults, mayIn } = useItems();
	const actions = computed(() => {
		const { id, shared, gone } = props.vault;
		const mayManage = !shared || mayIn(id, 'manage');
		const all = [
			{ action: 'rename', label: t('folder.rename'), icon: Pencil },
			{
				action: 'share',
				label: t(mayManage ? 'orgVault.share' : 'orgVault.look'),
				icon: Users,
			},
			{ action: 'delete', label: t('vault.delete'), icon: Trash2 },
		];
		return all.filter(({ action }) => {
			// The server has it no more
			if (shared && gone) return action === 'delete';
			if (action === 'share') return shared;
			// The last own vault stays: the settings can reset everything
			return shared
				? mayManage
				: action !== 'delete' || ownVaults.value.length > 1;
		});
	});
</script>

<template>
	<ActionsDialog
		:label="t('vault.actions')"
		:about="
			named ? t('orgVault.actionsOf', { name: vault.name }) : undefined
		"
		:title="t('vault.title', { name: vault.name })"
		:actions="actions"
		@select="emit('select', $event)"
	/>
</template>
