import { describe, expect, it } from 'vitest';
import { same, settle } from '../src/settle.ts';

const old = { v: 'v', k: 'k1', d: 'd1' };
const mine = { v: 'v', k: 'k2', d: 'd2' };

// Rule 15 e
describe('same', () => {
	it('does not depend on the order of the fields, nor on `t: null`', () => {
		expect(same(old, { t: null, d: 'd1', k: 'k1', v: 'v' })).toBe(true);
		expect(same(old, { ...old, t: 0 })).toBe(false);
		expect(same(old, { ...old, d: 'd2' })).toBe(false);
		expect(same(old, null)).toBe(false);
	});
});

describe('settle', () => {
	// Rule 18
	it('never replaces the key of a vault, even of an unchanged one', () => {
		const local = { record: { key: 'one', name: 'a' }, revision: 1 };
		const theirs = { record: { key: 'two', name: 'a' }, revision: 2 };
		expect(settle(local, theirs, true)).toEqual({
			...local,
			mark: { revision: 1, base: null, theirs },
		});
	});

	// Rule 3: after a new epoch the content decides, not the revision
	it('sends a change of what a restored server still has', () => {
		const mark = { revision: 7, base: old };
		const theirs = { record: old, revision: 2 };
		expect(
			settle({ record: mine, mark, revision: 7 }, theirs, false)
		).toEqual({
			record: mine,
			mark: { revision: 2, base: old },
			revision: 2,
		});
	});

	// Its revision can be that of an earlier epoch
	it('is done with a merge when the other state is deleted', () => {
		const mark = {
			...{ revision: 4, base: null },
			theirs: { record: old, revision: 3 },
		};
		const tombstone = { record: null, revision: 4 };
		expect(
			settle({ record: null, mark, revision: 4 }, tombstone, true)
		).toEqual({ record: null, revision: 0 });
		expect(
			settle({ record: mine, mark, revision: 4 }, tombstone, true).mark
		).toEqual({ revision: 4, base: null });
	});
});
