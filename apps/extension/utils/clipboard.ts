import { notify } from './toast';

export async function copyText(
	value: string,
	done: string,
	failed: string
): Promise<void> {
	try {
		await navigator.clipboard.writeText(value);
		notify({ title: done, type: 'success' });
	} catch {
		notify({ title: failed, type: 'error' });
	}
}
