<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import ServerFailure from '@@/components/page/server/ServerFailure.vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import type { OrgFailure } from '@@/utils/orgFailures';

	// With the names of what it is about, as far as this device knows them
	const props = defineProps<{ failure: OrgFailure }>();

	const { t, locale } = useI18n();
	const { vaults } = useItems();
	const { orgs } = useOrg();

	const names = computed(() => {
		const known = [
			...vaults.value,
			...orgs.value.flatMap(({ teams = [] }) => teams),
		];
		const found = [
			...(props.failure.vaults ?? []),
			...(props.failure.teams ?? []),
		].flatMap((id) => known.find((one) => one.id === id)?.name ?? []);
		return new Intl.ListFormat(locale.value).format(found);
	});
</script>

<template>
	<ServerFailure :failure="failure" />
	<p v-if="names">{{ t('orgError.noNames', { names }) }}</p>
</template>
