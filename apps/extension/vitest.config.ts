import vue from '@vitejs/plugin-vue';
import { configDefaults, defineConfig } from 'vitest/config';
import { WxtVitest } from 'wxt/testing/vitest-plugin';

export default defineConfig({
	plugins: [vue(), WxtVitest()],
	test: {
		setupFiles: './test/setup.ts',
		// Playwright runs these.
		exclude: [...configDefaults.exclude, 'e2e/**'],
	},
});
