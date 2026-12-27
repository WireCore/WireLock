<script lang="ts" setup>
	import { onMounted, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert } from '@wirecore/wirelayer-vue';
	import { useOrg } from '@@/composables/useOrg';
	import { report } from '@@/utils/report';

	// Before the only holder of an org key goes. `forever`: the keys are deleted, or the
	// membership ends; else they come back with the next sign-in. `only`: this
	// organisation.
	const props = defineProps<{ forever?: boolean; only?: string }>();

	const { t } = useI18n();
	const { lonely } = useOrg();
	const found = shallowRef<Awaited<ReturnType<typeof lonely>>>([]);
	onMounted(async () => {
		found.value = (await lonely(props.only).catch(report)) ?? [];
	});
</script>

<template>
	<Alert
		v-for="({ name, isSure }, i) in found"
		:key="i"
		status="warn"
		:title="t(isSure ? 'lonely.title' : 'lonely.maybe', { name })"
	>
		{{ t(forever ? 'lonely.forever' : 'lonely.signOut') }}
	</Alert>
</template>
