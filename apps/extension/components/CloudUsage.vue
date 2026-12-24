<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Progress } from '@wirecore/wirelayer-vue';
	import { SYNC_QUOTA } from '@@/utils/records';

	const props = defineProps<{ used: number }>();

	const { t, locale } = useI18n();
	const usedText = computed(() =>
		t('settings.usedValue', {
			used: new Intl.NumberFormat(locale.value, {
				maximumFractionDigits: 1,
			}).format(props.used / 1024),
		})
	);
</script>

<template>
	<Progress
		:value="used"
		:max="SYNC_QUOTA"
		:label="t('settings.used')"
		:value-text="() => usedText"
		show-value
	/>
</template>
