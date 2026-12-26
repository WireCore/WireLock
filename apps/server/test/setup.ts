import { testDatabase } from './helpers/testDb.js';

// The same settings everywhere, whatever the container has set.
for (const name of [
	'AUTH_MODE',
	'BETTER_AUTH_SECRET_FILE',
	'DATABASE_URL_FILE',
	'REGISTRATION',
	'SMTP_HOST',
	'TRUST_PROXY',
]) {
	delete process.env[name];
}
process.env.DATABASE_URL = testDatabase(process.env.DATABASE_URL_TEST);
process.env.BETTER_AUTH_SECRET = 'test-only-secret-0123456789abcdefghij';
process.env.PUBLIC_URL = 'http://localhost:8100';
