// What a person may do in a vault. Nothing else decides that: the views ask here with
// what the page has loaded, and each write again under its lock (`serverArea.ts`). It is
// what the server has said last, and the server has the last word.
import { allows, type Right } from '@wirelock/client';
import { isShared, type AnyVault } from './records';

export interface Rights {
	// Missing: a private vault, where everything is allowed
	right?: Right;
	// Deleted on the server, and only here because something in it was not sent
	gone?: true;
}

// `isThere`: on the server
export function rightsOf(
	vault: AnyVault | undefined,
	isThere: boolean
): Rights {
	if (!vault || !isShared(vault)) return {};
	return isThere ? { right: vault.right } : { right: 'read', gone: true };
}

// `write`: create, change, put into the trash and restore. `manage`: also delete for
// good, tags as well
export const may = (
	{ right }: Rights = {},
	needed: 'write' | 'manage' = 'write'
): boolean => right === undefined || allows({ right }, needed);

// Whether what leaves the vault is lost for others
export const isTakenAway = ({
	shared,
	gone,
}: Rights & { shared?: true }): boolean => !!shared && !gone;

// Into another vault. What leaves one is deleted there for good.
export const mayMove = (from: Rights = {}, to: Rights = {}): boolean =>
	(from.gone || may(from, 'manage')) && may(to);
