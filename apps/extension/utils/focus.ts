import type { Directive } from 'vue';

// `autofocus` only works on page load, not when a view appears later
export const vFocus: Directive<HTMLElement> = {
	// A WireLayer input has a wrapper as its root
	mounted: (el) =>
		(el.querySelector<HTMLElement>('input, textarea') ?? el).focus(),
};
