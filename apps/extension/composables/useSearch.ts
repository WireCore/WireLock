import { computed, ref, watch, type Ref } from 'vue';
import type { ReadableItem, Tag } from '../types/items';
import { byOrder } from '../utils/items';
import { searchIndex, tagChoices } from '../utils/search';

// Rows are costly: with thousands of results each key press would stall
const PAGE = 100;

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

	// How many of the results are rendered
	const limit = ref(PAGE);
	watch([query, tagKeys], () => (limit.value = PAGE));
	const more = () => (limit.value += PAGE);

	function clear() {
		query.value = '';
		tagKeys.value = [];
	}

	return { query, tagKeys, choices, searching, results, limit, more, clear };
}
