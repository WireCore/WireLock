<script lang="ts" setup>
	import DeleteDialog from '@@/components/DeleteDialog.vue';
	import FolderDialog from '@@/components/FolderDialog.vue';
	import DeleteVaultDialog from '@@/components/page/DeleteVaultDialog.vue';
	import MoveDialog from '@@/components/page/MoveDialog.vue';
	import NewEntryDialog from '@@/components/page/NewEntryDialog.vue';
	import ShareDialog from '@@/components/page/org/ShareDialog.vue';
	import VaultDialog from '@@/components/page/VaultDialog.vue';
	import type { usePageDialogs } from '@@/composables/usePageDialogs';
	import type { Place, ReadableItem } from '@@/types/items';

	const props = defineProps<{
		dialogs: ReturnType<typeof usePageDialogs>;
		// Of a new entry
		type: 'bookmark' | 'note';
		// Where a new entry or folder goes
		place: Place;
	}>();
	const emit = defineEmits<{
		created: [item: ReadableItem];
		closeNew: [];
		// Without an `id`: a vault
		deleted: [id?: string, title?: string];
		openTrash: [];
		// The id of the copy in another vault
		moved: [id: string];
	}>();

	// The dialogs which read the entries only exist while open
	const {
		newDialog,
		newDirty,
		folderDialog,
		editedFolder,
		vaultDialog,
		deleteVaultDialog,
		shareDialog,
		editedVault,
		moveDialog,
		moving,
		movingTo,
		deleteDialog,
		deleting,
	} = props.dialogs;
</script>

<template>
	<NewEntryDialog
		v-if="newDialog"
		v-model:open="newDialog"
		v-model:dirty="newDirty"
		:type="type"
		:place="place"
		@saved="emit('created', $event)"
		@close="emit('closeNew')"
	/>
	<FolderDialog
		v-if="folderDialog"
		v-model:open="folderDialog"
		:folder="editedFolder"
		:place="place"
		@moved="emit('moved', $event)"
	/>
	<VaultDialog
		v-if="vaultDialog"
		v-model:open="vaultDialog"
		:vault="editedVault"
	/>
	<DeleteVaultDialog
		v-if="editedVault && deleteVaultDialog"
		v-model:open="deleteVaultDialog"
		:vault="editedVault"
		@deleted="emit('deleted')"
	/>
	<ShareDialog
		v-if="editedVault && shareDialog"
		v-model:open="shareDialog"
		:vault="editedVault"
	/>
	<MoveDialog
		v-if="moving && moveDialog"
		v-model:open="moveDialog"
		:item="moving"
		:to="movingTo"
		@moved="emit('moved', $event)"
	/>
	<DeleteDialog
		v-if="deleting && deleteDialog"
		:key="deleting.id"
		v-model:open="deleteDialog"
		:item="deleting"
		@deleted="(id, title) => emit('deleted', id, title)"
		@open-trash="emit('openTrash')"
	/>
</template>
