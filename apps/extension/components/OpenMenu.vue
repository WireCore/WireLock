<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ContextMenu } from '@wirecore/wirelayer-vue';
	import OpenDialog from '@@/components/OpenDialog.vue';
	import { ASK_FROM, openLinks, type OpenIn } from '@@/utils/links';

	const props = defineProps<{ urls: string[] }>();

	const { t } = useI18n();
	const items = computed(() =>
		['tab', 'window', 'private'].map((value) => ({
			value,
			label: t(`openMenu.${value}`),
		}))
	);

	const asking = ref(false);
	let chosen: OpenIn = 'tab';

	const open = () => void openLinks([...props.urls], chosen, t);

	function select(value: string) {
		chosen = value as OpenIn;
		if (props.urls.length < ASK_FROM) open();
		else asking.value = true;
	}
</script>

<template>
	<slot v-if="urls.length === 0" />
	<ContextMenu v-else :items="items" @select="select">
		<slot />
	</ContextMenu>
	<OpenDialog
		v-if="asking"
		v-model:open="asking"
		:count="urls.length"
		@confirm="open"
	/>
</template>
