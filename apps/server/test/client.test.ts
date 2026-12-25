import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fetch } from '../../../packages/client/src/http.ts';
import {
	ACCOUNT_ID,
	accountRecord,
} from '../../../packages/client/test/device.ts';
import { fakeBackend } from '../../../packages/client/test/fakeBackend.ts';
import { runWorld, type Backend } from '../../../packages/client/test/world.ts';
import prisma from '../src/database.js';
import { newEpoch } from '../src/lib/format.js';
import { purgeTrash } from '../src/services/ChangeService.js';
import { bearerOf, signUp } from './helpers/auth.js';
import { resetDb } from './helpers/db.js';
import { inject } from './helpers/http.js';
import { setClock } from './helpers/sync.js';

// SEEDS=100 FIRST=1 for more
const { SEEDS = '3', FIRST = '1' } = process.env;

const DAY = 24 * 60 * 60_000;

describe('the sync of the client', () => {
	let headers: Record<string, string>;
	beforeEach(async () => {
		await resetDb();
		setClock(0);
		headers = bearerOf(await signUp());
	});

	afterEach(() => vi.useRealTimers());

	const fetch: Fetch = async (url, init) => {
		const res = await inject({
			method: 'POST',
			url: new URL(url).pathname,
			headers,
			payload: JSON.parse(init.body as string) as object,
		});
		return Response.json(res.json(), { status: res.statusCode });
	};

	const backend: Backend = {
		fetch,
		setTime: setClock,
		async setup(vaults) {
			const res = await inject({
				method: 'POST',
				url: '/api/v1/keys/me',
				headers,
				payload: {
					accountId: ACCOUNT_ID,
					record: accountRecord,
					vaults,
				},
			});
			expect([res.statusCode, res.body]).toEqual([
				201,
				expect.any(String),
			]);
		},
		snapshot: async () => ({
			vaults: await prisma.vault.findMany(),
			items: await prisma.item.findMany(),
		}),
		async restore(snapshot) {
			const { vaults, items } = snapshot as {
				vaults: Awaited<ReturnType<typeof prisma.vault.findMany>>;
				items: Awaited<ReturnType<typeof prisma.item.findMany>>;
			};
			await prisma.vault.deleteMany();
			// As `after-restore.js` does
			await prisma.vault.createMany({
				data: vaults.map((vault) => ({ ...vault, epoch: newEpoch() })),
			});
			await prisma.item.createMany({ data: items });
		},
		async purge(id) {
			await prisma.item.update({
				where: { id },
				data: { deletedAt: new Date(Date.now() - 31 * DAY) },
			});
			await purgeTrash();
		},
		async entries() {
			const items = await prisma.item.findMany({
				where: { k: { not: null } },
			});
			return items
				.map(({ id, vaultId: v, t, d, revision }) => ({
					...{ id, v, t, d: d! },
					revision,
				}))
				.sort((a, b) => (a.id < b.id ? -1 : 1));
		},
	};

	const seeds = Array.from({ length: +SEEDS }, (_, i) => +FIRST + i);
	// The tests of the client rely on a server in memory
	it.each(seeds)(
		'goes just as with the one in its tests, seed %i',
		async (seed) => {
			const run = async (backend: Backend) => {
				const log: string[] = [];
				const outcome = await runWorld(seed, 300, backend, (line) => {
					// Has the epochs, which are random
					if (!line.startsWith('late ')) log.push(line);
				});
				return { ...outcome, log };
			};
			const fake = fakeBackend();
			delete fake.fill;
			const real = await run(backend);
			expect(real.problems).toEqual([]);
			expect(real).toEqual(await run(fake));
		},
		120_000
	);
});
