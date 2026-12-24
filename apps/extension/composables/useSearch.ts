import {
	computed,
	onScopeDispose,
	ref,
	watch,
	type Ref,
	type WatchSource,
} from 'vue';
import type { ReadableItem, Tag } from '../types/items';
import { byOrder } from '../utils/items';
import { searchIndex, tagChoices } from '../utils/search';

// The count as it is to be announced: after a pause in typing, not per key
export function useAnnounced(query: WatchSource, count: () => string) {
	const said = ref('');
	let timer: ReturnType<typeof setTimeout> | undefined;
	watch([query, count], ([, text]) => {
		clearTimeout(timer);
		if (text) timer = setTimeout(() => (said.value = text), 500);
		else said.value = '';
	});
	onScopeDispose(() => clearTimeout(timer));
	return said;
}

// Search and tag filter of one view: gone with it, so also on locking
export function useSearch(items: Ref<ReadableItem[]>, tags: Ref<Tag[]>) {
	const query = ref('');
	const tagKeys = ref<string[]>([]);
	const choices = computed(() => tagChoices(tags.value));
	// A tag which is gone leaves the filter
	watch(choices, (now) => {
		const known = new Set(now.map((c) => c.key));
		if (tagKeys.value.some((key) => !known.has(key)))
			tagKeys.value = tagKeys.value.filter((key) => known.has(key));
	});

	const searching = computed(
		() => !!query.value.trim() || tagKeys.value.length > 0
	);
	// Built again when the entries change, not with every key press
	const index = computed(() =>
		searchIndex([...items.value].sort(byOrder), tags.value)
	);
	const results = computed(() =>
		index.value({ query: query.value, tagKeys: tagKeys.value })
	);

	function clear() {
		query.value = '';
		tagKeys.value = [];
	}

	return { query, tagKeys, choices, searching, results, clear };
}
