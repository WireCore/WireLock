// What to say about a failed request of the login
import { ApiError, Unreachable } from '@wirelock/client';
import { StorageError } from './records';
import { ConnectError } from './server';
import { CloudError } from './wirecloud';

export type LoginField = 'address' | 'email' | 'password' | 'code' | 'invite';

export interface Failure {
	// Keys of the texts
	title?: string;
	text: string;
	// Where it belongs, if the user can put it right there
	field?: LoginField;
	// Of the plural
	n?: number;
	// The server, if it is not the one of the login
	host?: string;
}

export const UNREACHABLE: Failure = {
	title: 'server.unreachable',
	text: 'server.unreachableText',
};
export const OTHER_WAY: Failure = { text: 'fresh.otherWay' };
// The account which was chosen at WireCloud
export const OTHER_CLOUD_ACCOUNT: Failure = {
	title: 'cloud.otherAccount',
	text: 'cloud.otherAccountText',
};
const FAILURES = new Map<string, Failure>([
	// Of `ConnectError`
	['address', { text: 'server.badAddress', field: 'address' }],
	['insecure', { text: 'server.insecure', field: 'address' }],
	['denied', { title: 'server.denied', text: 'server.deniedText' }],
	['foreign', { title: 'server.foreign', text: 'server.foreignText' }],
	['unreachable', UNREACHABLE],
	// Of the server
	[
		'INVALID_EMAIL_OR_PASSWORD',
		{ text: 'server.wrongLogin', field: 'password' },
	],
	['INVALID_CODE', { text: 'server.wrongCode', field: 'code' }],
	['INVALID_BACKUP_CODE', { text: 'server.wrongBackup', field: 'code' }],
	['INVALID_OTP', { text: 'server.wrongMailCode', field: 'code' }],
	['I-RQ', { text: 'server.inviteNeeded', field: 'invite' }],
	['I-IV', { text: 'server.inviteInvalid', field: 'invite' }],
	[
		'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL',
		{ text: 'server.taken', field: 'email' },
	],
	['PASSWORD_TOO_SHORT', { text: 'password.minLength', field: 'password' }],
	['PASSWORD_TOO_LONG', { text: 'server.tooLong', field: 'password' }],
	// The forms send nothing else that could be malformed
	['V-IP', { text: 'server.badEmail', field: 'email' }],
	['INVALID_PASSWORD', { text: 'fresh.wrong', field: 'password' }],
	['changed', { text: 'fresh.changed' }],
	['otherWay', OTHER_WAY],
	['A-UA', { text: 'server.expired' }],
	// Of `StorageError`
	['otherAccount', { text: 'server.otherAccount' }],
	['stopped', { title: 'stopped.title', text: 'stopped.text' }],
	['deviceFull', { text: 'storage.deviceFull' }],
]);

export const NO_SECOND_FACTOR: Failure = {
	title: 'cloud.secondFactor',
	text: 'cloud.secondFactorText',
};
const NO_ACCESS = { title: 'cloud.noGrant', text: 'cloud.noGrantText' };
// Of `CloudError`. `cancelled` is for the view: it says nothing or how to go on.
const REFUSALS: Record<CloudError['code'], Failure> = {
	no_grant: NO_ACCESS,
	app_not_available: NO_ACCESS,
	subscription_required: {
		title: 'cloud.noPlan',
		text: 'cloud.noPlanText',
	},
	account_suspended: {
		title: 'cloud.suspended',
		text: 'cloud.suspendedText',
	},
	mfa_required: NO_SECOND_FACTOR,
	email_conflict: {
		title: 'cloud.emailTaken',
		text: 'cloud.emailTakenText',
	},
	unknown_audience: {
		title: 'cloud.notServed',
		text: 'cloud.notServedText',
	},
	access_denied: { title: 'cloud.denied', text: 'cloud.deniedText' },
	failed: { title: 'cloud.failed', text: 'cloud.failedText' },
	cancelled: { text: 'cloud.cancelled' },
};

export function failureOf(error: unknown): Failure {
	if (
		error instanceof Unreachable ||
		(error instanceof ApiError && error.status >= 500)
	)
		return UNREACHABLE;
	if (error instanceof ApiError && error.code === 'RL') {
		const seconds = error.retryAfter ?? 60;
		return seconds > 90
			? { text: 'server.waitMinutes', n: Math.ceil(seconds / 60) }
			: { text: 'server.waitSeconds', n: Math.max(1, seconds) };
	}
	if (error instanceof CloudError) return REFUSALS[error.code];
	const code =
		error instanceof ApiError ||
		error instanceof ConnectError ||
		error instanceof StorageError
			? error.code
			: '';
	return FAILURES.get(code) ?? { text: 'server.failed' };
}

// The session is over: the way on is to sign in
export const isSignedOut = (error: unknown): boolean =>
	(error instanceof ApiError && error.code === 'A-UA') ||
	(error instanceof StorageError && error.code === 'locked');
