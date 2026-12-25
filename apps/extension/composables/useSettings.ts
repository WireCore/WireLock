import { computed, onUnmounted, ref } from 'vue';

// Stored settings of one section, as they apply, also when another window
// changes them. `failed`: the last one could not be stored.
export function useSettings() {
	const failed = ref(false);

	function setting<T>(
		item: {
			getValue(): Promise<T>;
			watch(callback: (value: T) => void): () => void;
		},
		fallback: T,
		write: (value: T) => Promise<void>,
		applied: (value: T) => T = (value) => value
	) {
		const value = ref(fallback) as { value: T };
		const read = () =>
			item
				.getValue()
				.catch(() => fallback)
				.then((stored) => (value.value = applied(stored)));
		void read();
		onUnmounted(item.watch((next) => (value.value = applied(next))));
		async function save(next: T) {
			value.value = next;
			failed.value = false;
			try {
				await write(next);
			} catch {
				failed.value = true;
				await read();
			}
		}
		return computed({
			get: () => value.value,
			set: (next: T) => void save(next),
		});
	}

	return { failed, setting };
}
