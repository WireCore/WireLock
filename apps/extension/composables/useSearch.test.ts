import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import { useAnnounced } from './useSearch';

describe('useAnnounced', () => {
	afterEach(() => vi.useRealTimers());

	it('says the count only after a pause in typing', async () => {
		vi.useFakeTimers();
		const query = ref('');
		const text = ref('');
		const scope = effectScope();
		const said = scope.run(() => useAnnounced(query, () => text.value))!;
		query.value = 'a';
		text.value = '3 results';
		await nextTick();
		vi.advanceTimersByTime(400);
		// Another key press with the same count starts the wait again
		query.value = 'ab';
		await nextTick();
		vi.advanceTimersByTime(400);
		expect(said.value).toBe('');
		vi.advanceTimersByTime(100);
		expect(said.value).toBe('3 results');
		// Nothing to say is said at once
		query.value = text.value = '';
		await nextTick();
		expect(said.value).toBe('');
		scope.stop();
	});
});
