import type { Directive } from 'vue';

// `autofocus` only works on page load, not when a view appears later
export const vFocus: Directive<HTMLElement, boolean | undefined> = {
	// `v-focus="false"` leaves the focus where it is
	mounted: (el, { value }) => {
		if (value === false) return;
		// A WireLayer input has a wrapper as its root
		(el.querySelector<HTMLElement>('input, textarea') ?? el).focus();
	},
};
