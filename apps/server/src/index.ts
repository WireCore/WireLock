import { clearSessions } from './lib/auth.js';
import { env } from './lib/env.js';
import { startDaily } from './lib/scheduler.js';
import { buildApp } from './server.js';
import { purgeTrash } from './services/ChangeService.js';

const app = await buildApp({ log: process.stdout });
await app.listen({ port: env.PORT, host: '0.0.0.0' });
startDaily(purgeTrash, (error) =>
	app.log.error({ err: error }, 'trash not cleared')
);
startDaily(clearSessions, (error) =>
	app.log.error({ err: error }, 'sessions not cleared')
);

// `docker stop` sends SIGTERM and kills after 10 s: finish open requests, then
// exit. A second signal exits at once.
let closing = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
	process.on(signal, () => {
		if (closing) process.exit(1);
		closing = true;
		setTimeout(() => process.exit(1), 9_000).unref();
		app.close().then(
			() => process.exit(0),
			() => process.exit(1)
		);
	});
}
