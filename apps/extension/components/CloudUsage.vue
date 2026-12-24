<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Progress } from '@wirecore/wirelayer-vue';
	import { SYNC_QUOTA, SYNC_RESERVE } from '@@/utils/records';

	const props = defineProps<{ used: number }>();

	const { t, locale } = useI18n();
	// With the reserve: otherwise a full cloud would seem to have room left
	const taken = computed(() =>
		Math.min(props.used + SYNC_RESERVE, SYNC_QUOTA)
	);
	const usedText = computed(() =>
		t('settings.usedValue', {
			used: new Intl.NumberFormat(locale.value, {
				maximumFractionDigits: 1,
			}).format(taken.value / 1024),
		})
	);
</script>

<template>
	<Progress
		:value="taken"
		:max="SYNC_QUOTA"
		:label="t('settings.used')"
		:value-text="() => usedText"
		show-value
	/>
</template>
