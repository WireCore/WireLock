// What to say about a failed request in an organisation
import { ApiError } from '@wirelock/client';
import { LossError } from '../composables/useServer';
import { StorageError } from './records';
import { failureOf, type Failure } from './serverErrors';

export interface OrgFailure extends Failure {
	// Ids of what it is about
	vaults?: string[];
	teams?: string[];
	// `wl1:` keys: with them as accepted the next try goes on
	unsent?: string[];
}

// Where a code means something else than in the other forms
export type Form =
	| ('create' | 'join' | 'share' | 'newTeam' | 'team' | 'release')
	| 'provisioner';
const IN_FORM = new Map<string, Failure>([
	// It has only a name
	['create V-IP', { text: 'orgError.badName' }],
	['join O-MB', { text: 'orgError.youAreIn' }],
	// Only a team can have one which is stale
	['share R-ORD', { text: 'orgError.staleTeam' }],
	['share changed', { text: 'orgError.notShared' }],
	['newTeam V-IP', { text: 'orgError.badName' }],
	['newTeam T-LK', { text: 'orgError.noTeamHolder' }],
	['newTeam EX', { text: 'orgError.teamTaken' }],
	['team V-IP', { text: 'orgError.badName' }],
	['team changed', { text: 'orgError.notAdded' }],
	// Of the access of a member
	['release changed', { text: 'access.otherKey' }],
	['release NF', { text: 'recovery.gone' }],
	['provisioner notCompared', { text: 'provisioner.compareFirst' }],
]);
const FAILURES = new Map<string, Failure>([
	['A-NATR', { text: 'orgError.notAllowed' }],
	['WC-MG', { text: 'org.cloudText' }],
	['NF', { text: 'orgError.gone' }],
	['O-MO', { text: 'orgError.tooMany' }],
	['O-LO', { text: 'orgError.lastOwner' }],
	['O-LK', { text: 'orgError.lastKey' }],
	['O-LM', { text: 'orgError.lastManager' }],
	['T-LK', { text: 'orgError.lastTeamKey' }],
	['T-VG', { text: 'orgError.teamHasVaults' }],
	['T-FL', { text: 'orgError.teamsFull' }],
	['O-MB', { text: 'orgError.isMember', field: 'email' }],
	['O-MI', { text: 'orgError.tooManyInvites' }],
	['O-FL', { text: 'orgError.full' }],
	['I-IV', { text: 'orgError.badCode', field: 'invite' }],
	['O-LIM', { text: 'orgError.planFull' }],
	['S-FL', { text: 'orgError.vaultsFull' }],
	['O-VE', { text: 'orgError.hasVaults' }],
	['O-KE', { text: 'orgError.hasHolder' }],
	['T-KE', { text: 'orgError.teamHasHolder' }],
	['O-NK', { text: 'orgError.noOrgKey' }],
	['M-NF', { text: 'orgError.closed' }],
	['R-ORD', { text: 'orgError.order' }],
	// Something has changed since the last sync, and one is made after each failure
	...['O-VER', 'T-VER', 'M-VER', 'V-VER', 'G-EX', 'R-SET'].map(
		(code): [string, Failure] => [code, { text: 'orgError.outdated' }]
	),
	['RC-D36', { text: 'access.needsAll' }],
	['RC-OFF', { text: 'access.isOff' }],
	['RC-NW', { text: 'access.noWrap' }],
	['RC-NK', { text: 'access.noNeed' }],
	['RC-NH', { text: 'access.noHolder' }],
	['RC-SELF', { text: 'access.self' }],
	['RC-GONE', { text: 'access.changed' }],
	['M-SL', { text: 'access.stillSealed' }],
	['M-KE', { text: 'access.keyInUse' }],
	['K-VER', { text: 'access.newer' }],
	['PV-D36', { text: 'provisioner.needsAll' }],
	['PV-EX', { text: 'provisioner.exists' }],
	// Of `StorageError`
	['changed', { text: 'keys.changed' }],
	['closed', { text: 'orgError.closed' }],
	['notCompared', { text: 'access.compareTitle' }],
	['right', { text: 'orgError.notAllowed' }],
	['onlyWay', { text: 'orgError.onlyWay' }],
	['maybeGone', { text: 'orgError.maybeGone' }],
	['notGiven', { text: 'orgError.notGiven' }],
	// Of the list after an exit
	['S-CF', { text: 'orgError.goneAgain' }],
	['noVault', { text: 'orgError.gone' }],
	['K-NF', { text: 'orgError.noKeys' }],
	['K-PR', { text: 'orgError.noProof' }],
]);

export function orgFailureOf(error: unknown, form?: Form): OrgFailure {
	if (error instanceof LossError) {
		const unsent = error.losses.get('unsent') ?? [];
		return { text: 'orgError.unsent', n: unsent.length, unsent };
	}
	const isKnown = error instanceof ApiError || error instanceof StorageError;
	const failure = isKnown
		? (IN_FORM.get(`${form} ${error.code}`) ?? FAILURES.get(error.code))
		: undefined;
	if (!isKnown || !failure) return failureOf(error);
	const { code } = error;
	const ids = error instanceof ApiError ? error.ids : undefined;
	return {
		...failure,
		...((code === 'O-LM' || code === 'T-VG') && { vaults: ids }),
		...(code === 'T-LK' && { teams: ids }),
	};
}
