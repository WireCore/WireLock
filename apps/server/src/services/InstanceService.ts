import { readFileSync } from 'node:fs';
import prisma from '../database.js';
import { env } from '../lib/env.js';

const { version } = JSON.parse(
	// eslint-disable-next-line security/detect-non-literal-fs-filename -- own file
	readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
) as { version: string };

/// What anyone may know: `setup` while there is no account yet.
export async function describe() {
	const user = await prisma.user.findFirst({ select: { id: true } });
	return {
		wirelock: 'server',
		version,
		authMode: 'local',
		registration: user ? env.REGISTRATION : 'setup',
		mail: Boolean(env.SMTP_HOST),
	};
}
