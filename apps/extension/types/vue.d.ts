// Lets the type-aware lint rules resolve `.vue` imports in `.ts` files.
declare module '*.vue' {
	import type { DefineComponent } from 'vue';
	const component: DefineComponent;
	export default component;
}
