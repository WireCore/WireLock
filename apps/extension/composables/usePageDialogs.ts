import { ref, type Ref } from 'vue';
import type { Folder, Item, Place, ReadableItem, Vault } from '../types/items';

// The dialogs of the full page for entries, folders and vaults, shown by
// `PageDialogs.vue`
export function usePageDialogs(
	drawer: Ref<boolean>,
	focus: (selector: string) => Promise<void>
) {
	const newDialog = ref(false);
	const newDirty = ref(false);

	const folderDialog = ref(false);
	const editedFolder = ref<Folder>();
	async function leaveDrawer() {
		if (!drawer.value) return;
		drawer.value = false;
		// The dialog returns the focus to where it was opened from
		await focus('[data-menu]');
	}
	async function editFolder(target?: Folder) {
		editedFolder.value = target;
		await leaveDrawer();
		folderDialog.value = true;
	}

	const vaultDialog = ref(false);
	const deleteVaultDialog = ref(false);
	const shareDialog = ref(false);
	const editedVault = ref<Vault>();
	async function editVault(target?: Vault) {
		editedVault.value = target;
		await leaveDrawer();
		vaultDialog.value = true;
	}
	function askDeleteVault(target?: Vault) {
		editedVault.value = target;
		deleteVaultDialog.value = true;
	}

	function shareVault(target?: Vault) {
		editedVault.value = target;
		shareDialog.value = true;
	}

	const moveDialog = ref(false);
	const moving = ref<ReadableItem>();
	// Where it was dropped
	const movingTo = ref<Place>();
	function askMove(item: ReadableItem, to?: Place) {
		moving.value = item;
		movingTo.value = to;
		moveDialog.value = true;
	}

	const deleteDialog = ref(false);
	const deleting = ref<Item>();

	return {
		newDialog,
		newDirty,
		folderDialog,
		editedFolder,
		editFolder,
		vaultDialog,
		deleteVaultDialog,
		shareDialog,
		editedVault,
		editVault,
		askDeleteVault,
		shareVault,
		moveDialog,
		moving,
		movingTo,
		askMove,
		deleteDialog,
		deleting,
	};
}
