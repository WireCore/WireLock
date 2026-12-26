import { clearSessions, endOldSessions } from './lib/auth.js';
import { env } from './lib/env.js';
import { startDaily, startEvery } from './lib/scheduler.js';
import { buildApp } from './server.js';
import { clearAudit } from './services/AuditService.js';
import { purgeTrash } from './services/ChangeService.js';
import { clearRecoveries } from './services/RecoveryService.js';
import { clearSignIns } from './services/WireCloudAuthService.js';
import { clearEvents, endDue } from './wirecloud/events.js';

const app = await buildApp({ log: process.stdout });
try {
	await endOldSessions();
} catch (error) {
	app.log.error({ err: error }, 'old sessions not ended');
	// They would stay valid there for up to 30 days.
	if (env.AUTH_MODE === 'wirecloud') process.exit(1);
}
await app.listen({ port: env.PORT, host: '0.0.0.0' });
startDaily(purgeTrash, (error) =>
	app.log.error({ err: error }, 'trash not cleared')
);
startDaily(clearSessions, (error) =>
	app.log.error({ err: error }, 'sessions not cleared')
);
startDaily(clearAudit, (error) =>
	app.log.error({ err: error }, 'log of organisations not cleared')
);
startDaily(clearRecoveries, (error) =>
	app.log.error({ err: error }, 'recoveries not cleared')
);
if (env.AUTH_MODE === 'wirecloud') {
	startEvery(10 * 60_000, clearSignIns, (error) =>
		app.log.error({ err: error }, 'sign-ins not cleared')
	);
	// Not at once: after a time without this server, WireCloud first has to deliver what
	// may still keep a membership. It tries that every five minutes.
	const often = 15 * 60_000;
	setTimeout(() => {
		startEvery(
			often,
			() => endDue(app.log),
			(error) => app.log.error({ err: error }, 'memberships not ended')
		);
	}, often).unref();
	startDaily(clearEvents, (error) =>
		app.log.error({ err: error }, 'events not cleared')
	);
}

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
