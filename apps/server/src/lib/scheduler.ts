const DAY_MS = 24 * 60 * 60_000;

/// Runs `job` now, so that a server that restarts often does it too, and then
/// every 24 hours.
export function startDaily(
	job: () => Promise<unknown>,
	onError: (error: unknown) => void
): void {
	const run = () => void job().catch(onError);
	run();
	setInterval(run, DAY_MS).unref();
}
