import { execFileSync } from 'node:child_process';
import { testDatabase } from './helpers/testDb.js';

export default function setup(): void {
	execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
		env: {
			...process.env,
			DATABASE_URL: testDatabase(process.env.DATABASE_URL_TEST),
			DATABASE_URL_FILE: '',
		},
		stdio: 'inherit',
	});
}
