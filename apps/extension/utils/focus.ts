import type { Directive } from 'vue';

// `autofocus` only works on page load, not when a view appears later
export const vFocus: Directive<HTMLElement> = {
	mounted: (el) => el.focus(),
};
