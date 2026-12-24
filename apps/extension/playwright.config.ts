import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: 'e2e',
	// Every test starts its own browser, so tests of one file can overlap.
	fullyParallel: true,
	workers: 4,
	retries: 0,
	reporter: 'list',
});
