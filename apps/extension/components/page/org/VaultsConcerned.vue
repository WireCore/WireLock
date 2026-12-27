<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { useItems } from '@@/composables/useItems';

	// The vaults which somebody loses, as far as this device knows them. Without `ids`: the
	// server is still asked.
	const props = defineProps<{ ids?: string[]; isAll?: boolean }>();

	const { t } = useI18n();
	const { vaults } = useItems();
	const names = computed(() =>
		vaults.value.flatMap(({ id, name }) =>
			props.ids?.includes(id) ? [name] : []
		)
	);
	// They do not open here, so nobody knows their names
	const unnamed = computed(
		() => (props.ids?.length ?? 0) - names.value.length
	);
</script>

<template>
	<p v-if="!ids" role="status" class="text-muted">
		{{ t('leaving.checking') }}
	</p>
	<div v-else class="flex flex-col gap-1.5">
		<p v-if="ids.length > 0">{{ t('leaving.vaults') }}</p>
		<p v-else>{{ t('leaving.noVaults') }}</p>
		<ul v-if="ids.length > 0" class="list-disc pl-5">
			<li v-for="(name, i) in names" :key="i" class="wrap-anywhere">
				{{ name }}
			</li>
			<li v-if="unnamed > 0">
				{{ t('leaving.unnamed', { n: unnamed }, unnamed) }}
			</li>
		</ul>
		<p class="text-muted">
			{{ t(isAll ? 'leaving.others' : 'leaving.unchecked') }}
		</p>
	</div>
</template>
