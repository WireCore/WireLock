<script lang="ts" setup>
	import { ref } from 'vue';
	import {
		PlusIcon,
		GlobeAltIcon,
		BookmarkIcon,
		FolderIcon,
		DocumentTextIcon,
	} from '@heroicons/vue/24/outline';

	export type AddType = 'url' | 'folder' | 'note';

	const emit = defineEmits<{
		select: [type: AddType];
		saveCurrentUrl: [];
	}>();

	const menuOpen = ref(false);

	function choose(type: AddType | 'current-url') {
		menuOpen.value = false;
		if (type === 'current-url') {
			emit('saveCurrentUrl');
		} else {
			emit('select', type);
		}
	}
</script>

<template>
	<div class="relative">
		<button
			class="flex h-7 w-7 items-center justify-center rounded-full bg-black text-white transition-colors hover:bg-neutral-800 dark:bg-white dark:text-black dark:hover:bg-neutral-100"
			@click="menuOpen = !menuOpen"
		>
			<PlusIcon class="h-4 w-4" />
		</button>

		<!-- Backdrop -->
		<div
			v-if="menuOpen"
			class="fixed inset-0 z-10"
			@click="menuOpen = false"
		/>

		<!-- Dropdown -->
		<div
			v-if="menuOpen"
			class="absolute right-0 top-full z-20 mt-1.5 w-44 rounded-xl border border-gray-200 bg-white py-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-800"
		>
			<button
				class="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 dark:text-neutral-200 dark:hover:bg-neutral-700"
				@click="choose('current-url')"
			>
				<GlobeAltIcon class="h-4 w-4 shrink-0" /> Aktuelle URL
			</button>
			<button
				class="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 dark:text-neutral-200 dark:hover:bg-neutral-700"
				@click="choose('url')"
			>
				<BookmarkIcon class="h-4 w-4 shrink-0" /> Andere URL
			</button>
			<button
				class="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 dark:text-neutral-200 dark:hover:bg-neutral-700"
				@click="choose('folder')"
			>
				<FolderIcon class="h-4 w-4 shrink-0" /> Ordner
			</button>
			<button
				class="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 dark:text-neutral-200 dark:hover:bg-neutral-700"
				@click="choose('note')"
			>
				<DocumentTextIcon class="h-4 w-4 shrink-0" /> Notiz
			</button>
		</div>
	</div>
</template>
