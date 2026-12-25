<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert } from '@wirecore/wirelayer-vue';
	import { vFocus } from '@@/utils/focus';
	import { useServer } from '@@/composables/useServer';
	import { hostOf } from '@@/utils/server';
	import type { Failure } from '@@/utils/serverErrors';

	// Takes the focus, so not for what is shown at a field
	const props = defineProps<{ failure: Failure }>();

	const { t } = useI18n();
	const { login } = useServer();
	const host = computed(
		() => props.failure.host ?? hostOf(login.value?.origin ?? '')
	);
</script>

<template>
	<Alert
		v-focus
		status="danger"
		tabindex="-1"
		:title="failure.title && t(failure.title, { host })"
	>
		{{ t(failure.text, { n: failure.n }, failure.n ?? 1) }}
		<template v-if="$slots.default" #actions><slot /></template>
	</Alert>
</template>
