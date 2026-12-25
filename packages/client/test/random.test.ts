import { expect, it } from 'vitest';
import { fakeBackend } from './fakeBackend.ts';
import { FakeServer } from './fakeServer.ts';
import { runWorld } from './world.ts';

declare const process: { env: Record<string, string | undefined> };

// SEEDS=5000 FIRST=1 for more; TRACE=<seed> prints one run
const { SEEDS = '60', FIRST = '1', STEPS = '300', TRACE } = process.env;

it('loses nothing and reports what it cannot decide', async () => {
	const failed: string[] = [];
	const total: Record<string, number> = {};
	const first = Number(TRACE ?? FIRST);
	for (let seed = first; seed < first + Number(TRACE ? 1 : SEEDS); seed++) {
		const server = new FakeServer();
		server.pageSize = seed % 3 === 0 ? 1_000 : 2 + (seed % 5);
		server.withCurrent = seed % 4 !== 0;
		const { problems, counts } = await runWorld(
			seed,
			Number(STEPS),
			fakeBackend(server),
			// eslint-disable-next-line no-console
			TRACE ? console.log : undefined
		).catch((error: Error) => ({
			problems: [error.stack ?? ''],
			counts: {},
		}));
		for (const [name, n] of Object.entries(counts))
			total[name] = (total[name] ?? 0) + n;
		if (problems.length > 0) failed.push(`${seed}: ${problems.join('; ')}`);
	}
	expect(failed.slice(0, 15)).toEqual([]);
	// Too few seeds do not meet all of it
	if (TRACE || Number(SEEDS) < 60) return;
	for (const name of [
		'lost',
		'late',
		'killed',
		'conflict',
		'serverRestore',
		'promised',
		'S-CF',
		'S-EP',
		'NF',
		'chosen',
		'replaced',
	])
		expect(total[name], name).toBeGreaterThan(0);
}, 600_000);
