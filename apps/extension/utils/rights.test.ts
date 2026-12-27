import { expect, it } from 'vitest';
import type { AnyVault } from './records';
import { isTakenAway, may, mayMove, rightsOf, type Rights } from './rights';

it('allows what the right in the vault does, and everything in a private one', () => {
	const all: [Rights, write: boolean, manage: boolean][] = [
		[{}, true, true],
		[{ right: 'read' }, false, false],
		[{ right: 'write' }, true, false],
		[{ right: 'manage' }, true, true],
	];
	for (const [rights, write, manage] of all) {
		expect(may(rights)).toBe(write);
		expect(may(rights, 'manage')).toBe(manage);
		// Out of the vault, and into it
		expect(mayMove(rights, {})).toBe(manage);
		expect(mayMove({}, rights)).toBe(write);
	}
});

it('lets entries only leave a vault which the server has no more', () => {
	const vault = { org: 'o', right: 'manage' } as AnyVault;
	expect(rightsOf(vault, true)).toEqual({ right: 'manage' });
	const gone = rightsOf(vault, false);
	expect(may(gone)).toBe(false);
	expect(mayMove(gone, {})).toBe(true);
	expect(mayMove({}, gone)).toBe(false);
});

it('takes nothing from others in a private vault, or one nobody has any more', () => {
	expect(isTakenAway({})).toBe(false);
	expect(isTakenAway({ shared: true, right: 'manage' })).toBe(true);
	expect(isTakenAway({ shared: true, right: 'read', gone: true })).toBe(
		false
	);
});
