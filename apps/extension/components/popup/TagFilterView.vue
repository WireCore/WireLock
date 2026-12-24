<script lang="ts" setup>
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, Copy } from '@lucide/vue';
	import { Button, IconButton } from '@wirecore/wirelayer-vue';
	import EntryRow from '@@/components/EntryRow.vue';
	import NothingFound from '@@/components/NothingFound.vue';
	import TagToggles from '@@/components/TagToggles.vue';
	import type { useDragMove } from '@@/composables/useDragMove';
	import { vFocus } from '@@/utils/focus';
	import type { ReadableItem } from '@@/types/items';

	defineProps<{
		choices: { key: string; name: string; color: string }[];
		// What the chosen tags and the search leave
		results: ReadableItem[];
		// How many of them are rendered
		limit: number;
		items: ReadableItem[];
		drag: ReturnType<typeof useDragMove>;
		placeName: (item: ReadableItem) => string;
	}>();
	const chosen = defineModel<string[]>({ required: true });
	const emit = defineEmits<{
		back: [];
		pick: [item: ReadableItem];
		copy: [url: string];
		more: [];
		clear: [];
	}>();

	const { t } = useI18n();
</script>

<template>
	<header
		class="border-line flex h-[52px] shrink-0 items-center gap-2 border-b px-2.5"
	>
		<IconButton
			:icon="ArrowLeft"
			:label="t('common.back')"
			variant="text"
			size="sm"
			@click="emit('back')"
		/>
		<h1
			v-focus
			tabindex="-1"
			class="flex-1 text-[15px] font-semibold focus:outline-none"
		>
			{{ t('search.filterTitle') }}
		</h1>
		<Button variant="text" size="sm" @click="chosen = []">
			{{ t('search.reset') }}
		</Button>
	</header>
	<main class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 py-2">
		<TagToggles
			v-model="chosen"
			:choices="choices"
			class="shrink-0 px-1.5"
		/>
		<p class="text-muted px-1.5 text-xs">{{ t('search.filterText') }}</p>
		<NothingFound v-if="results.length === 0" @clear="emit('clear')" />
		<ul v-else>
			<EntryRow
				v-for="item in results.slice(0, limit)"
				:key="item.id"
				:item="item"
				:items="items"
				:drag="drag"
				:sub="placeName(item)"
				@pick="emit('pick', item)"
			>
				<template v-if="item.type === 'bookmark'" #actions>
					<IconButton
						:icon="Copy"
						:label="t('entry.copyLinkOf', { title: item.title })"
						variant="text"
						size="sm"
						@click="emit('copy', item.url)"
					/>
				</template>
			</EntryRow>
		</ul>
		<Button
			v-if="results.length > limit"
			variant="soft"
			size="sm"
			class="shrink-0 self-start"
			@click="emit('more')"
		>
			{{ t('search.more', { n: results.length - limit }) }}
		</Button>
	</main>
	<footer class="border-line flex shrink-0 border-t p-2.5">
		<Button class="flex-1" @click="emit('back')">
			{{ t('search.show', { n: results.length }, results.length) }}
		</Button>
	</footer>
</template>
