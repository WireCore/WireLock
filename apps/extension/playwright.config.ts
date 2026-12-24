import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: 'e2e',
	// One browser at a time: the machine has little RAM.
	workers: 1,
	retries: 0,
	reporter: 'list',
});
