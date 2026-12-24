<script lang="ts" setup>
	import type { SavingMethod } from '@@/types/items';
	export type { SavingMethod };

	defineProps<{
		modelValue: SavingMethod | null;
	}>();

	const emit = defineEmits<{
		select: [method: SavingMethod];
	}>();
</script>

<template>
	<div>
		<h1 class="mb-1.5 text-xl font-semibold">Speichermethode wählen</h1>
		<p class="mb-5 text-sm text-gray-500 dark:text-neutral-300">
			Wie sollen deine Daten gespeichert werden?
		</p>

		<div class="flex flex-col gap-3">
			<button
				class="flex w-full cursor-pointer flex-col items-start gap-1 rounded-[10px] border border-gray-200 bg-white px-4 py-3.5 text-left transition-[border-color,box-shadow] duration-150 hover:border-black hover:shadow-[0_0_0_3px_rgba(0,0,0,0.08)] dark:border-neutral-700 dark:bg-neutral-800 dark:hover:border-white dark:hover:shadow-[0_0_0_3px_rgba(255,255,255,0.08)]"
				@click="emit('select', 'browsercloud')"
			>
				<span class="text-2xl">☁️</span>
				<span class="text-[0.95rem] font-semibold">Browsercloud</span>
				<span
					class="text-[0.78rem] leading-snug text-gray-500 dark:text-neutral-300"
					>Daten werden in der Browser-Cloud gespeichert und
					geräteübergreifend synchronisiert.</span
				>
			</button>

			<button
				class="flex w-full cursor-pointer flex-col items-start gap-1 rounded-[10px] border border-gray-200 bg-white px-4 py-3.5 text-left transition-[border-color,box-shadow] duration-150 hover:border-black hover:shadow-[0_0_0_3px_rgba(0,0,0,0.08)] dark:border-neutral-700 dark:bg-neutral-800 dark:hover:border-white dark:hover:shadow-[0_0_0_3px_rgba(255,255,255,0.08)]"
				@click="emit('select', 'local')"
			>
				<span class="text-2xl">💾</span>
				<span class="text-[0.95rem] font-semibold">Lokal</span>
				<span
					class="text-[0.78rem] leading-snug text-gray-500 dark:text-neutral-300"
					>Daten bleiben nur auf diesem Gerät und werden nicht
					synchronisiert.</span
				>
			</button>
		</div>
	</div>
</template>
