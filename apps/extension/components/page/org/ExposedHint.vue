<script lang="ts" setup>
	import { computed, inject, onMounted } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import { useExposed } from '@@/composables/useExposed';
	import { report } from '@@/utils/report';

	// Somebody has lost the access to vaults of this organisation, or to this one
	const props = defineProps<{ org?: string; vault?: string }>();

	const { t } = useI18n();
	const { start, vaults } = useExposed();
	onMounted(() => void start().catch(report));
	const toPage = inject<((view: 'exposed') => void) | null>('toPage', null);

	const here = computed(() =>
		vaults.value.filter(({ id, org }) =>
			props.vault ? id === props.vault : org === props.org
		)
	);
	const open = computed(() => here.value.reduce((n, v) => n + v.open, 0));
</script>

<template>
	<Alert
		v-if="here.length > 0"
		status="info"
		:title="
			here.length === 1
				? t('exit.hint', { name: here[0].name })
				: t('exit.hintAll', { n: here.length })
		"
	>
		{{ t('exit.toCheck', { n: open }, open) }}
		<template #actions>
			<Button size="sm" variant="soft" @click="toPage?.('exposed')">
				{{ t('exit.check') }}
			</Button>
		</template>
	</Alert>
</template>
