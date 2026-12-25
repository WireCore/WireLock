<script lang="ts" setup>
	import type { Component } from 'vue';

	// `beside`: what is on the right stays there in a narrow window
	defineProps<{
		icon: Component;
		title: string;
		text: string;
		beside?: boolean;
	}>();
</script>

<template>
	<div class="flex min-h-12 flex-wrap items-center gap-x-4 gap-y-3">
		<component
			:is="icon"
			class="text-muted size-[18px] shrink-0"
			aria-hidden="true"
		/>
		<div
			class="flex min-w-0 flex-col gap-0.5"
			:class="beside ? 'flex-1' : 'flex-[1_1_260px]'"
		>
			<span class="font-semibold">{{ title }}</span>
			<span class="text-muted text-[13px] wrap-anywhere">{{ text }}</span>
		</div>
		<slot />
	</div>
</template>
