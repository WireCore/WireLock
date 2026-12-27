// What to say about a failed request in an organisation
import { ApiError } from '@wirelock/client';
import { StorageError } from './records';
import { failureOf, type Failure } from './serverErrors';

export interface OrgFailure extends Failure {
	// Ids of what it is about
	vaults?: string[];
	teams?: string[];
}

const FAILURES = new Map<string, Failure>([
	['A-NATR', { text: 'orgError.notAllowed' }],
	['WC-MG', { text: 'org.cloudText' }],
	['NF', { text: 'orgError.gone' }],
	['O-MO', { text: 'orgError.tooMany' }],
	['O-LO', { text: 'orgError.lastOwner' }],
	['O-LK', { text: 'orgError.lastKey' }],
	['O-LM', { text: 'orgError.lastManager' }],
	['T-LK', { text: 'orgError.lastTeamKey' }],
	['O-MB', { text: 'orgError.isMember', field: 'email' }],
	['O-MI', { text: 'orgError.tooManyInvites' }],
	['O-FL', { text: 'orgError.full' }],
	['I-IV', { text: 'orgError.badCode', field: 'invite' }],
	['K-NF', { text: 'orgError.noKeys' }],
	['K-PR', { text: 'orgError.noProof' }],
]);

export function orgFailureOf(error: unknown): OrgFailure {
	if (error instanceof StorageError && error.code === 'changed')
		return { text: 'keys.changed' };
	const failure =
		error instanceof ApiError ? FAILURES.get(error.code) : undefined;
	if (!failure) return failureOf(error);
	const { code, ids } = error as ApiError;
	return {
		...failure,
		...(code === 'O-LM' && { vaults: ids }),
		...(code === 'T-LK' && { teams: ids }),
	};
}
