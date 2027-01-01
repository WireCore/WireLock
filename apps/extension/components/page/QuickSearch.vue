<script setup lang="ts">
	import { computed, nextTick, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		CommandPalette,
		Kbd,
		type CommandItem,
	} from '@wirecore/wirelayer-vue';
	import { Search } from '@lucide/vue';
	import { useItems } from '@@/composables/useItems';
	import type { Entry } from '@@/composables/usePageView';
	import {
		byOrder,
		previewOf,
		readable,
		shortUrl,
		titleOf,
	} from '@@/utils/items';
	import { searchIndex } from '@@/utils/search';

	const props = defineProps<{ disabled?: boolean }>();
	const emit = defineEmits<{ pick: [entry: Entry] }>();

	const { t } = useI18n();
	const { items, tags, vaults } = useItems();

	const open = ref(false);
	const query = ref('');
	const index = computed(() =>
		searchIndex(readable(items.value).sort(byOrder), tags.value)
	);
	// The same matching as in the popup, so the palette filters nothing itself
	const found = computed(() =>
		open.value
			? (index.value({ query: query.value, tagKeys: [] }) as Entry[])
			: []
	);
	const commands = computed<CommandItem[]>(() => {
		const names = new Map(vaults.value.map((v) => [v.id, v.name]));
		return found.value.map((entry) => ({
			value: entry.id,
			label: titleOf(entry),
			description: [
				entry.type === 'bookmark'
					? shortUrl(entry.url)
					: previewOf(entry),
				vaults.value.length > 1 ? names.get(entry.vaultId) : '',
			]
				.filter(Boolean)
				.join(', '),
		}));
	});
	function pick(id: string) {
		const entry = found.value.find((item) => item.id === id);
		if (entry) emit('pick', entry);
	}
	// The input of the palette has neither attribute, and what is typed here is private
	watch(open, async (is) => {
		if (!is) return;
		await nextTick();
		const input = document.querySelector<HTMLInputElement>(
			'[role="dialog"] input[role="combobox"]'
		);
		input?.setAttribute('autocomplete', 'off');
		input?.setAttribute('spellcheck', 'false');
	});
</script>

<template>
	<Button
		variant="outline"
		:leading-icon="Search"
		:disabled="props.disabled"
		class="text-muted w-full min-w-0 justify-start font-normal"
		data-search
		@click="open = true"
	>
		<span class="min-w-0 flex-1 truncate text-start">
			{{ t('search.label') }}
		</span>
		<Kbd hotkey="mod+k" class="max-sm:hidden" />
	</Button>
	<CommandPalette
		v-model:open="open"
		:items="commands"
		:filter="false"
		:limit="50"
		:hotkey="!props.disabled"
		:placeholder="t('search.placeholder')"
		:empty-text="t('search.none')"
		clear-query-on-close
		highlight
		@filter-change="query = $event"
		@select="pick"
	/>
</template>
