import { isResults, isSyncAnswer } from './check.ts';
import { ApiError, createCall, INVALID, type Fetch } from './http.ts';
import type {
	Change,
	ChangeResult,
	ChangesRequest,
	SyncAnswer,
	SyncRequest,
} from './types.ts';

export interface Api {
	sync(known: SyncRequest): Promise<SyncAnswer>;
	// One result per change, in their order
	changes(request: ChangesRequest): Promise<ChangeResult[]>;
}

export function createApi(
	origin: string,
	token: () => Promise<string | null>,
	fetch?: Fetch
): Api {
	const call = createCall(origin, token, fetch);
	return {
		async sync(known) {
			const answer = await call(
				'POST',
				'/api/v1/sync',
				known,
				isSyncAnswer
			);
			// About what was not named, it can say nothing
			const { accountId, vaults, pins = {}, teams = {} } = known;
			const named = new Map(Object.entries(vaults));
			const gone = [
				...answer.deletedVaults,
				...answer.unknownVaults,
				...(answer.lostVaults ?? []),
			];
			const isKnown = (known: object, org: string, revision: unknown) =>
				new Map(Object.entries(known)).get(org) === revision;
			const fits =
				gone.every((id) => named.has(id)) &&
				!(answer.reset && accountId === undefined) &&
				answer.vaults.every(
					({ id, epoch, full }) =>
						full || named.get(id)?.epoch === epoch
				) &&
				(answer.orgs ?? []).every(
					(org) =>
						(!org.pinsRevision ||
							org.pins !== undefined ||
							isKnown(pins, org.id, org.pinsRevision)) &&
						(org.teamsRevision === undefined ||
							org.teams !== undefined ||
							isKnown(teams, org.id, org.teamsRevision))
				) &&
				(!answer.more || answer.vaults.some((v) => v.items.length > 0));
			if (!fits) throw new ApiError(INVALID, 200);
			return answer;
		},
		async changes(request) {
			const { results } = await call(
				'POST',
				'/api/v1/changes',
				request,
				isResults
			);
			const fits =
				results.length === request.changes.length &&
				request.changes.every((change, i) => {
					const result = results.at(i)!;
					return result.id === change.id && answers(change, result);
				});
			if (!fits) throw new ApiError(INVALID, 200);
			return results;
		},
	};
}

function answers({ kind, id }: Change, result: ChangeResult): boolean {
	if (result.ok) return kind !== 'vault' || result.epoch !== undefined;
	return !result.current || (kind !== 'vault' && result.current.id === id);
}
