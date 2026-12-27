<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Copy } from '@lucide/vue';
	import { IconButton } from '@wirecore/wirelayer-vue';
	import { copyText } from '@@/utils/clipboard';

	// For people to compare. The same everywhere, so that both read out the same.
	const props = defineProps<{ label: string; value: string }>();

	const { t } = useI18n();
	// Each character by itself, with a pause after each group
	const spelled = computed(() =>
		props.value
			.split(' ')
			.map((group) => [...group].join(' '))
			.join(', ')
	);
	const copy = () =>
		copyText(props.value, t('keys.copied'), t('recoveryKey.copyFailed'));
</script>

<template>
	<div class="flex flex-col gap-0.5" :data-print="label">
		<span class="text-muted text-[13px]">{{ label }}</span>
		<div class="flex items-center gap-1.5">
			<code
				class="font-mono text-[15px] tracking-wide wrap-anywhere"
				aria-hidden="true"
				>{{ value }}</code
			>
			<span class="sr-only">{{ spelled }}</span>
			<IconButton
				:icon="Copy"
				:label="t('keys.copyOf', { label })"
				variant="text"
				size="sm"
				@click="copy"
			/>
		</div>
	</div>
</template>
