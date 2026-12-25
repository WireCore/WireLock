<script lang="ts" setup>
	defineProps<{ title: string; text?: string }>();
</script>

<template>
	<section class="border-line flex flex-col gap-4 border-t pt-7">
		<div class="flex min-w-0 flex-col gap-0.5">
			<h2 class="text-lg font-semibold tracking-tight">{{ title }}</h2>
			<p v-if="text" class="text-muted wrap-anywhere">{{ text }}</p>
		</div>
		<slot />
	</section>
</template>
