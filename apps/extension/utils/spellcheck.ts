import type { Directive } from 'vue';

// `SearchField` hands its attributes to its form, and its input does not inherit this one
export const vNoSpellcheck: Directive<HTMLElement> = {
	mounted: (el) => {
		el.querySelector('input')!.spellcheck = false;
	},
};
