import { accountRecord, ACCOUNT_ID } from './device.ts';
import { FakeServer, newEpoch } from './fakeServer.ts';
import type { Backend } from './world.ts';

export function fakeBackend(server = new FakeServer()): Backend {
	return {
		fetch: server.fetch,
		async setup(vaults) {
			server.data.keys = {
				accountId: ACCOUNT_ID,
				record: accountRecord,
				revision: 1,
			};
			for (const vault of vaults) {
				const state = {
					revision: server.seconds,
					seq: 1,
					epoch: newEpoch(),
				};
				server.data.vaults.set(vault.id, { ...vault, ...state });
			}
		},
		setTime(seconds) {
			server.seconds = seconds;
		},
		snapshot: async () => server.snapshot(),
		restore: async (data) =>
			server.restore(data as ReturnType<FakeServer['snapshot']>),
		purge: async (id) => server.purge(id),
		entries: async () =>
			[...server.data.items.values()]
				.filter(({ k }) => k !== null)
				.map(({ id, v, t, d, revision }) => ({
					...{ id, v, t, d: d! },
					revision,
				}))
				.sort((a, b) => (a.id < b.id ? -1 : 1)),
		fill(full) {
			const { items } = server.data;
			const live = [...items.values()].filter(({ k }) => k !== null);
			server.maxItems = full ? live.length : Infinity;
		},
	};
}
