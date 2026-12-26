/// The seconds since 2026. Every `revision` starts here and goes at least this
/// far with a change: above what there was in an earlier life or before a
/// restored backup, so that nobody takes the old for the current.
export const clockRevision = () =>
	Math.floor((Date.now() - Date.UTC(2026, 0, 1)) / 1000);

/// The one after `revision`, 0 for something new.
export const nextRevision = (revision: number) =>
	Math.max(revision + 1, clockRevision());
