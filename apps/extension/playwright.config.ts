import { defineConfig } from '@playwright/test';

const env = {
	PUBLIC_URL: 'http://localhost:8100',
	BETTER_AUTH_SECRET: 'e2e-only-secret-0123456789abcdef0123456789',
	REGISTRATION: 'open',
	// The limits count by address: every test comes with its own, see
	// `e2e/server.ts`
	TRUST_PROXY: '1',
};

export default defineConfig({
	testDir: 'e2e',
	// Every test starts its own browser, so tests of one file can overlap.
	fullyParallel: true,
	workers: 4,
	retries: 0,
	reporter: 'list',
	projects: [
		// Makes the first account of the server, the admin: only once per run
		{ name: 'first', testMatch: 'first.setup.ts' },
		{ name: 'all', testMatch: '*.spec.ts', dependencies: ['first'] },
	],
	// Two servers with the database of `wirelock_e2e`, which starts empty
	webServer: [
		{
			command: `npx prisma migrate deploy && npx tsx -e "import('./test/helpers/db.ts').then((db) => db.resetDb()).then(() => process.exit())" && npx tsx src/index.ts`,
			cwd: '../server',
			url: 'http://localhost:8100/health',
			env,
		},
		// With invitations and mails, which `e2e/server.ts` receives
		{
			command: 'npx tsx src/index.ts',
			cwd: '../server',
			url: 'http://localhost:8104/health',
			env: {
				...env,
				PORT: '8104',
				PUBLIC_URL: 'http://localhost:8104',
				REGISTRATION: 'invite',
				SMTP_HOST: '127.0.0.1',
				SMTP_PORT: '8125',
				SMTP_FROM: 'wirelock@example.com',
			},
		},
	],
});
