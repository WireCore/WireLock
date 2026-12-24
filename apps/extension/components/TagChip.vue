<script lang="ts" setup>
	import { Chip } from '@wirecore/wirelayer-vue';
	import { tagCss } from '@@/utils/tags';

	defineProps<{ name: string; color: string }>();
</script>

<template>
	<Chip size="sm" class="max-w-full">
		<span
			class="mr-1.5 inline-block size-2 rounded-full"
			:style="{ background: tagCss(color) }"
			aria-hidden="true"
		/>{{ name }}
	</Chip>
</template>
