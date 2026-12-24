import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		// All files share one database.
		fileParallelism: false,
		globalSetup: ['./test/globalSetup.ts'],
		setupFiles: ['./test/setup.ts'],
	},
});
