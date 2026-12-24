<script lang="ts" setup>
	import { ref, computed } from 'vue';
	import { BookmarkIcon } from '@heroicons/vue/24/outline';

	const props = defineProps<{ url: string }>();

	const hasError = ref(false);

	const faviconSrc = computed(() => {
		try {
			const domain = new URL(props.url).hostname;
			return `https://www.google.com/s2/favicons?domain=${domain}&sz=32`;
		} catch {
			return '';
		}
	});
</script>

<template>
	<img
		v-if="faviconSrc && !hasError"
		:src="faviconSrc"
		class="h-4 w-4 shrink-0 rounded-sm"
		@error="hasError = true"
	/>
	<BookmarkIcon
		v-else
		class="h-4 w-4 shrink-0 text-gray-400 dark:text-neutral-400"
	/>
</template>
