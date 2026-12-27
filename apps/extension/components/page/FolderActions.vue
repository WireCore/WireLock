<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Copy, Folder, FolderInput, Pencil, Trash2 } from '@lucide/vue';
	import ActionsDialog from '@@/components/page/ActionsDialog.vue';
	import { useItems } from '@@/composables/useItems';
	import type { Folder as FolderItem } from '@@/types/items';

	const props = defineProps<{ folder: FolderItem; links: number }>();
	const emit = defineEmits<{ select: [action: string] }>();

	const { t } = useI18n();
	const { vaults, mayIn } = useItems();
	const actions = computed(() =>
		[
			{ action: 'open', label: t('page.openAll'), icon: Copy },
			{ action: 'create', label: t('folder.createSub'), icon: Folder },
			{ action: 'rename', label: t('folder.rename'), icon: Pencil },
			{
				action: 'move',
				label:
					vaults.value.length > 1
						? t('page.moveFolderVault')
						: t('page.moveFolder'),
				icon: FolderInput,
			},
			{ action: 'delete', label: t('folder.delete'), icon: Trash2 },
		].filter(({ action }) =>
			action === 'open' ? props.links > 0 : mayIn(props.folder.vaultId)
		)
	);
</script>

<template>
	<ActionsDialog
		:label="t('page.folderActions')"
		:title="t('page.folderTitle', { name: folder.name })"
		:actions="actions"
		@select="emit('select', $event)"
	/>
</template>
