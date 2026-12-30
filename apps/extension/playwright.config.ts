import { defineConfig } from '@playwright/test';
import {
	CLOUD_ORIGIN,
	CLOUD_PORT,
	CLOUD_REDIRECT,
	CLOUD_URL,
} from './e2e/cloud';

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
	// The runners of the CI are slower: tests which pass there take up to 30 s
	timeout: process.env.CI ? 60_000 : 30_000,
	// Once more in the CI, where the report then calls the test flaky
	retries: process.env.CI ? 1 : 0,
	reporter: 'list',
	projects: [
		// Makes the first account of the server, the admin: only once per run
		{ name: 'first', testMatch: 'first.setup.ts' },
		{ name: 'all', testMatch: '*.spec.ts', dependencies: ['first'] },
		// Never by itself: see there
		...(process.env.MEASURE
			? [
					{
						name: 'measure',
						testMatch: 'measure.ts',
						dependencies: ['first'],
					},
				]
			: []),
	],
	// Three servers with the database of `wirelock_e2e`, which starts empty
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
		{
			command: 'npx tsx test/helpers/startFakeWireCloud.ts',
			cwd: '../server',
			url: `${CLOUD_URL}/.well-known/jwks.json`,
		},
		{
			command: 'npx tsx src/index.ts',
			cwd: '../server',
			url: `${CLOUD_ORIGIN}/health`,
			env: {
				...env,
				PORT: String(CLOUD_PORT),
				PUBLIC_URL: CLOUD_ORIGIN,
				AUTH_MODE: 'wirecloud',
				WIRECLOUD_ISSUER: `${CLOUD_URL}/api/auth`,
				WIRECLOUD_TOOL_ISSUER: CLOUD_URL,
				WIRECLOUD_CLIENT_ID: 'wirelock',
				WIRECLOUD_CLIENT_SECRET: 'fake-client-secret',
				WIRECLOUD_APP_URL: CLOUD_URL,
				EXTENSION_REDIRECT_URIS: CLOUD_REDIRECT,
			},
		},
	],
});
