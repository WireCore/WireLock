<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ContextMenu } from '@wirecore/wirelayer-vue';
	import { notify } from '@@/utils/toast';
	import { openTabs } from '@@/utils/tabs';

	const props = defineProps<{ urls: string[] }>();

	const { t } = useI18n();
	const items = computed(() =>
		['tab', 'window', 'private'].map((value) => ({
			value,
			label: t(`openMenu.${value}`),
		}))
	);

	async function open(where: string) {
		const urls = [...props.urls];
		try {
			if (where === 'tab') await openTabs(urls);
			// One call: the popup may close with the new window
			else
				await browser.windows.create({
					url: urls,
					incognito: where === 'private',
				});
		} catch {
			notify({ title: t('openMenu.failed'), type: 'error' });
		}
	}
</script>

<template>
	<slot v-if="urls.length === 0" />
	<ContextMenu v-else :items="items" @select="open">
		<slot />
	</ContextMenu>
</template>
