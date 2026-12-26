const DAY_MS = 24 * 60 * 60_000;

/// Runs `job` now, so that a server that restarts often does it too, and then
/// every `ms` milliseconds.
export function startEvery(
	ms: number,
	job: () => Promise<unknown>,
	onError: (error: unknown) => void
): void {
	const run = () => void job().catch(onError);
	run();
	setInterval(run, ms).unref();
}

export const startDaily = (
	job: () => Promise<unknown>,
	onError: (error: unknown) => void
) => startEvery(DAY_MS, job, onError);
