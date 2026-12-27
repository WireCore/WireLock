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

	const listed = (names: string[]) =>
		new Intl.ListFormat(locale.value).format(names);
	const about = computed(() => {
		const known = new Map(
			[
				...vaults.value,
				...orgs.value.flatMap(({ teams = [] }) => teams),
			].map(({ id, name }) => [id, name])
		);
		const { vaults: closed = [], teams = [] } = props.failure;
		// Not open here: somebody else has to say what they are called
		const unknown = (ids: string[]) =>
			ids.filter((id) => !known.has(id)).map((id) => id.slice(0, 8));
		return {
			names: listed(
				[...closed, ...teams].flatMap((id) => known.get(id) ?? [])
			),
			others: [
				{ text: 'orgError.closedOnes', ids: unknown(closed) },
				{ text: 'orgError.closedTeams', ids: unknown(teams) },
			].filter(({ ids }) => ids.length > 0),
		};
	});
</script>

<template>
	<ServerFailure :failure="failure" />
	<p v-if="about.names">
		{{ t('orgError.noNames', { names: about.names }) }}
	</p>
	<p v-for="{ text, ids } in about.others" :key="text">
		{{ t(text, { ids: listed(ids) }, ids.length) }}
	</p>
</template>
