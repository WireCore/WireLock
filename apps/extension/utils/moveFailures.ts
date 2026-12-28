// What to say when a move to or from the server has stopped
import { ApiError, INVALID, Unreachable } from '@wirelock/client';
import { LossError } from '../composables/useServer';
import { failureOf, type Failure } from './serverErrors';
import { MoveError, type MoveCode } from './serverMove';
import { StorageError } from './records';

// The views of a move to the server
export type MovePhase =
	'login' | 'running' | 'cancelling' | 'stopped' | 'conflicts';

const FAILURES: Record<MoveCode, Failure> = {
	running: { text: 'serverMove.running' },
	leftover: { text: 'serverMove.leftover' },
	notErased: {
		title: 'serverMove.notErased',
		text: 'serverMove.notErasedText',
	},
	strays: { title: 'serverMove.strays', text: 'serverMove.straysText' },
	tooManyEntries: {
		title: 'serverMove.tooMuch',
		text: 'serverMove.tooManyEntries',
	},
	tooManyVaults: {
		title: 'serverMove.tooMuch',
		text: 'serverMove.tooManyVaults',
	},
	tooLarge: { title: 'serverMove.tooLarge', text: 'serverMove.tooLargeText' },
	otherVault: {
		title: 'serverMove.otherVault',
		text: 'serverMove.otherVaultText',
	},
	unconfirmed: {
		title: 'serverMove.unconfirmed',
		text: 'serverMove.unconfirmedText',
	},
	taken: { title: 'serverMove.taken', text: 'serverMove.takenText' },
	otherLogin: {
		title: 'serverMove.otherLogin',
		text: 'serverMove.otherLoginText',
	},
	reset: { title: 'serverMove.reset', text: 'serverMove.resetText' },
	gone: { text: 'serverMove.gone' },
	conflicts: {
		title: 'serverMove.conflicts',
		text: 'serverMove.conflictsLater',
	},
	deletedVaults: {
		title: 'serverMove.deletedVaults',
		text: 'serverMove.deletedVaultsText',
	},
	accountFull: { title: 'sync.accountFull', text: 'serverMove.accountFull' },
	refused: { title: 'sync.refused', text: 'serverMove.refused' },
	differs: { title: 'serverMove.differs', text: 'serverMove.differsText' },
	restless: { text: 'serverMove.restless' },
	changed: { title: 'serverMove.changed', text: 'serverMove.changedText' },
};

export function moveFailureOf(error: unknown): Failure {
	if (error instanceof MoveError)
		return { ...FAILURES[error.code], n: error.keys.length || undefined };
	if (error instanceof LossError) return { text: 'serverMove.notSynced' };
	if (error instanceof StorageError) {
		if (error.code === 'notOpened') return { text: 'serverMove.notOpened' };
		if (error.code === 'sealed') return { text: 'access.moveSealed' };
		if (error.code === 'full') return { text: 'move.full' };
		if (error.code === 'itemTooLarge')
			return { text: 'settings.itemLimit' };
	}
	if (/quota/i.test(String(error))) return { text: 'storage.deviceFull' };
	if (
		error instanceof Unreachable ||
		(error instanceof ApiError &&
			(error.status >= 500 || error.code === INVALID))
	)
		return {
			title: 'serverMove.offline',
			text: 'serverMove.offlineText',
		};
	return failureOf(error);
}
