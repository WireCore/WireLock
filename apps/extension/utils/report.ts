export const report = (error: unknown) =>
	// eslint-disable-next-line no-console -- only trace of a failed background update or lock; the page stays locked
	console.error('[WireLock]', error);
