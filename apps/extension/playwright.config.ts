import { defineConfig } from '@playwright/test';

export default defineConfig({
	testDir: 'e2e',
	// Every test starts its own browser, so tests of one file can overlap.
	fullyParallel: true,
	workers: 4,
	retries: 0,
	reporter: 'list',
	// A server of its own, with the database of `wirelock_e2e`
	webServer: {
		command: 'npx prisma migrate deploy && npx tsx src/index.ts',
		cwd: '../server',
		url: 'http://localhost:8100/health',
		env: {
			PUBLIC_URL: 'http://localhost:8100',
			BETTER_AUTH_SECRET: 'e2e-only-secret-0123456789abcdef0123456789',
			REGISTRATION: 'open',
			// The limits count by address: every test comes with its own,
			// see `e2e/server.ts`
			TRUST_PROXY: '1',
		},
	},
});
