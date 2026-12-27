import { expect, it } from 'vitest';
import { runSharedWorld } from './sharedWorld.ts';

declare const process: { env: Record<string, string | undefined> };

// As in `random.test.ts`: SEEDS=5000 FIRST=1 for more; TRACE=<seed> prints one run
const { SEEDS = '60', FIRST = '1', STEPS = '300', TRACE } = process.env;

it('loses nothing in shared vaults, whoever may do what', async () => {
	const failed: string[] = [];
	const total: Record<string, number> = {};
	const first = Number(TRACE ?? FIRST);
	for (let seed = first; seed < first + Number(TRACE ? 1 : SEEDS); seed++) {
		const { problems, counts } = await runSharedWorld(
			seed,
			Number(STEPS),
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
	// eslint-disable-next-line no-console
	if (Number(SEEDS) > 60) console.log(failed.length, total);
	expect(failed.slice(0, 15)).toEqual([]);
	// Too few seeds do not meet all of it
	if (TRACE || Number(SEEDS) < 60) return;
	for (const name of [
		'lost',
		'late',
		'killed',
		'conflict',
		'names',
		'renewed',
		'renewedKey',
		'unmoved',
		'sealedAnew',
		'oldKey',
		'lostAccess',
		'unsent',
		'moved',
		'rescue',
		'reused',
		'planted',
		'newId',
		'serverRestore',
		'A-NATR',
		'S-KV',
		'S-CF',
	])
		expect(total[name], name).toBeGreaterThan(0);
}, 600_000);
