import { nextTick, onUnmounted, ref, type Ref } from 'vue';

// Whatever would drop changed input asks first. Locking does not: the page
// unmounts, and the question with it. `isDirty`: whether closing the page would
// drop any.
export function useUnsaved(
	drawer: Ref<boolean>,
	isDirty: () => boolean,
	focus: (selector: string) => Promise<void>
) {
	const asking = ref(false);
	let pending: (() => void) | undefined;
	// Where the input was, to return to
	let lastField: HTMLElement | undefined;
	function rememberField({ target }: FocusEvent) {
		if (target instanceof HTMLElement && target.matches('form :read-write'))
			lastField = target;
	}
	// On the document: the dialogs are portaled out of the page
	document.addEventListener('focusin', rememberField);
	onUnmounted(() => document.removeEventListener('focusin', rememberField));
	// Closing or reloading the page would drop it too
	function warnUnsaved(event: BeforeUnloadEvent) {
		if (isDirty()) event.preventDefault();
	}
	window.addEventListener('beforeunload', warnUnsaved);
	onUnmounted(() => window.removeEventListener('beforeunload', warnUnsaved));

	async function guard(dirty: boolean, action: () => void, after?: string) {
		if (!dirty) return action();
		pending = () => {
			action();
			if (after) void focus(after);
		};
		if (drawer.value) {
			drawer.value = false;
			await nextTick();
		}
		// The question returns the focus to where it was opened from
		if (lastField?.isConnected) lastField.focus();
		asking.value = true;
	}
	function discard() {
		asking.value = false;
		pending?.();
		pending = undefined;
	}

	return { asking, guard, discard };
}
