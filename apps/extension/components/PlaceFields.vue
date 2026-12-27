<script lang="ts" setup>
	import { computed, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Field, NativeSelect } from '@wirecore/wirelayer-vue';
	import { useItems } from '@@/composables/useItems';
	import { readable, folderOptions } from '@@/utils/items';
	import type { Place } from '@@/types/items';

	// The vault, if there are several, and one of its folders
	const props = defineProps<{
		folderLabel: string;
		// The folder which is moved: never into itself
		without?: string;
		autofocus?: boolean;
	}>();
	const place = defineModel<Place>({ required: true });

	const { t } = useI18n();
	const { items, vaults, ownVaults } = useItems();

	const vault = computed({
		get: () => place.value.vaultId || (ownVaults.value[0]?.id ?? ''),
		set: (vaultId: string) => (place.value = { vaultId, parentId: null }),
	});
	// One which is only for reading shows as long as the entry is in it
	const choices = computed(() =>
		vaults.value.filter((v) => !v.shared || v.id === vault.value)
	);
	const folders = computed(() => [
		{ value: '', label: t('entry.noFolder') },
		...folderOptions(
			readable(items.value).filter((i) => i.vaultId === vault.value),
			props.without
		),
	]);
	// A folder which is gone shows as none
	const folder = computed({
		get: () =>
			folders.value.some((f) => f.value === place.value.parentId)
				? place.value.parentId!
				: '',
		set: (value: string) =>
			(place.value = { vaultId: vault.value, parentId: value || null }),
	});

	const vaultField = useTemplateRef<{ $el: HTMLElement }>('vaultField');
	defineExpose({
		// WireLayer wraps the select
		focusVault: () =>
			vaultField.value?.$el.querySelector('select')?.focus(),
	});
</script>

<template>
	<div class="grid gap-3" :class="{ 'grid-cols-2': choices.length > 1 }">
		<Field v-if="choices.length > 1" :label="t('vault.vault')">
			<NativeSelect
				ref="vaultField"
				v-model="vault"
				:items="choices.map((v) => ({ value: v.id, label: v.name }))"
				:data-autofocus="autofocus || undefined"
			/>
		</Field>
		<Field :label="folderLabel">
			<NativeSelect
				v-model="folder"
				:items="folders"
				:data-autofocus="autofocus || undefined"
			/>
		</Field>
	</div>
</template>
