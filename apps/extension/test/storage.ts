import { vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';

type Data = Record<string, unknown>;

// `storage.local` which keeps `null`, as browsers do: the fake one drops it.
// Begins empty; the pages have to be opened after it.
export function keepNull() {
	const { local, onChanged } = fakeBrowser.storage;
	const data = new Map<string, unknown>();
	const copy = <T>(value: T): T =>
		value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
	async function change(next: Map<string, unknown>) {
		const changes: Record<
			string,
			{ oldValue?: unknown; newValue?: unknown }
		> = {};
		for (const [key, newValue] of next) {
			const oldValue = data.get(key);
			if (JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
			Reflect.set(changes, key, { oldValue, newValue });
			if (newValue === undefined) data.delete(key);
			else data.set(key, newValue);
		}
		if (Object.keys(changes).length === 0) return;
		await onChanged.trigger(changes, 'local');
		await local.onChanged.trigger(changes);
	}
	const set = vi
		.spyOn(local as { set(values: Data): Promise<void> }, 'set')
		.mockImplementation((values) =>
			change(new Map(Object.entries(copy(values))))
		);
	vi.spyOn(
		local as { remove(keys: string | string[]): Promise<void> },
		'remove'
	).mockImplementation((keys) =>
		change(new Map([keys].flat().map((key) => [key, undefined])))
	);
	vi.spyOn(
		local as { get(keys?: string | string[] | null): Promise<Data> },
		'get'
	).mockImplementation(async (keys) =>
		copy(
			Object.fromEntries(
				[...data].filter(
					([key]) => !keys || [keys].flat().includes(key)
				)
			)
		)
	);
	vi.spyOn(local as { clear(): Promise<void> }, 'clear').mockImplementation(
		() => change(new Map([...data.keys()].map((key) => [key, undefined])))
	);
	return { set };
}
