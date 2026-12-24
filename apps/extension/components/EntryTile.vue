<script lang="ts" setup>
	import { computed, ref, watch } from 'vue';
	import { Folder, FileText } from '@lucide/vue';
	import { faviconUrl } from '@@/utils/favicon';
	import { titleOf } from '@@/utils/items';
	import type { ReadableItem } from '@@/types/items';

	const props = defineProps<{ item: ReadableItem }>();

	const icon = computed(() =>
		props.item.type === 'bookmark' ? faviconUrl(props.item.url) : null
	);
	const broken = ref(false);
	watch(icon, () => (broken.value = false));
	// Spread: an emoji is one letter
	const letter = computed(() => [...titleOf(props.item)][0]?.toUpperCase());
</script>

<template>
	<span
		class="bg-line inline-flex size-[34px] shrink-0 items-center justify-center rounded-[10px] text-[13px] font-semibold"
		aria-hidden="true"
	>
		<Folder v-if="item.type === 'folder'" class="size-4" />
		<FileText v-else-if="item.type === 'note'" class="size-4" />
		<img
			v-else-if="icon && !broken"
			:src="icon"
			alt=""
			class="size-4"
			draggable="false"
			@error="broken = true"
		/>
		<template v-else>{{ letter }}</template>
	</span>
</template>
