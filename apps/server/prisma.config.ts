import { readFileSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Like `src/lib/env.ts`, which would also ask for the other variables.
const file = process.env.DATABASE_URL_FILE;

export default defineConfig({
	schema: 'prisma/schema.prisma',
	migrations: { path: 'prisma/migrations' },
	datasource: {
		url: file
			? // eslint-disable-next-line security/detect-non-literal-fs-filename -- path from the operator
				readFileSync(file, 'utf8').trim()
			: process.env.DATABASE_URL,
	},
});
