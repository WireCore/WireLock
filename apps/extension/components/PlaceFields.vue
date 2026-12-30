<script lang="ts" setup>
	import { computed, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Field, NativeSelect } from '@wirecore/wirelayer-vue';
	import { useItems } from '@@/composables/useItems';
	import { descendantIds, readable, folderOptions } from '@@/utils/items';
	import { isTakenAway, mayMove } from '@@/utils/rights';
	import type { Place, ReadableItem } from '@@/types/items';

	// The vault, if there are several, and one of its folders
	const props = defineProps<{
		folderLabel: string;
		// What is moved, a folder never into itself. Without it: a new one.
		item?: ReadableItem;
		autofocus?: boolean;
	}>();
	const place = defineModel<Place>({ required: true });

	const { t } = useI18n();
	const { items, vaults, ownVaults, writable } = useItems();

	const vault = computed({
		get: () => place.value.vaultId || (ownVaults.value[0]?.id ?? ''),
		set: (vaultId: string) => (place.value = { vaultId, parentId: null }),
	});
	// As stored: the list may show a move by now. None: a new entry, or a copy of one
	// which is gone or does not open.
	const from = computed(() => {
		const now = readable(items.value).find((i) => i.id === props.item?.id);
		return vaults.value.find((v) => v.id === now?.vaultId);
	});
	// Those where it may go. Its own one, and the chosen one, show in any case.
	const choices = computed(() =>
		vaults.value.filter(
			(v) =>
				v.id === vault.value ||
				v.id === from.value?.id ||
				(from.value
					? mayMove(from.value, v)
					: writable.value.includes(v))
		)
	);
	// A new entry also tells where it goes if there are vaults which it cannot go into
	const showsVault = computed(
		() =>
			choices.value.length > 1 || (!props.item && vaults.value.length > 1)
	);
	// The question before entries reach other people, or are lost for them
	const question = computed(() => {
		const to = vaults.value.find((v) => v.id === vault.value);
		const { item } = props;
		if (!item || !to || (from.value?.id ?? item.vaultId) === to.id)
			return undefined;
		const leaves = !!from.value && isTakenAway(from.value);
		if (!leaves && !to.shared) return undefined;
		const all = readable(items.value);
		const ids = new Set(descendantIds(all, item.id));
		const moved = from.value ? all.filter((i) => ids.has(i.id)) : [item];
		const n = moved.filter((i) => i.type !== 'folder').length;
		const names = { n, from: from.value?.name ?? '', to: to.name };
		const reach = to.shared && t('place.reach', names, n);
		return {
			title: t(reach ? 'place.reachTitle' : 'place.leaveTitle'),
			text: [
				reach || t('place.leave', names, n),
				reach && leaves && t('place.part', names),
			]
				.filter(Boolean)
				.join(' '),
		};
	});
	const folders = computed(() => [
		{ value: '', label: t('entry.noFolder') },
		...folderOptions(
			readable(items.value).filter((i) => i.vaultId === vault.value),
			props.item?.id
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
	<div class="grid gap-3" :class="{ 'grid-cols-2': showsVault }">
		<Field v-if="showsVault" :label="t('vault.vault')">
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
	<!-- As an alert it is announced by itself -->
	<Alert v-if="question" status="warn" :title="question.title">
		{{ question.text }}
	</Alert>
</template>
