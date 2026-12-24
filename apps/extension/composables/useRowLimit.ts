import { ref, watch, type WatchSource } from 'vue';

// Rows are costly: with thousands of entries every list would stall
const PAGE = 100;

// How many rows of a list are rendered; from the start when `resetOn` changes
export function useRowLimit(resetOn: WatchSource[]) {
	const limit = ref(PAGE);
	// Sync: a row may be asked for right after the change
	watch(resetOn, () => (limit.value = PAGE), { flush: 'sync' });
	const more = () => (limit.value += PAGE);
	// Raised until the row at `index` is rendered
	const reach = (index: number) => {
		if (index >= limit.value)
			limit.value = Math.ceil((index + 1) / PAGE) * PAGE;
	};
	return { limit, more, reach };
}
