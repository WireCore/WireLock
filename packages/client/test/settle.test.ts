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

	// Rule 3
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

	// Rule 15 c
	it('sends the removal of what arrived, also if only `t` differs', () => {
		const mark = { revision: 7, base: old, sent: { ...mine, t: 5 } };
		const theirs = { record: { ...mine, t: 7 }, revision: 6 };
		expect(
			settle({ record: null, mark, revision: 7 }, theirs, false).mark
		).toEqual({ revision: 6, base: theirs.record });
	});

	// Rule 5: after a new epoch, with 7 as the last revision known here
	const later = { v: 'v', k: 'k3', d: 'd3' };
	it.each([
		['lower', 6, later, false],
		['higher', 8, later, true],
		['equal, with another content', 7, later, true],
		['lower, with a tombstone', 6, null, false],
		['higher, with a tombstone', 8, null, false],
	])('compares the revision: %s', (_, at, server, isHeld) => {
		const theirs = { record: server, revision: at };
		const asked = { revision: 7, base: null, theirs };
		const sent = { revision: at, base: server };
		const unchanged = { record: mine, revision: 7 };
		expect(settle(unchanged, theirs, false)).toMatchObject({
			record: mine,
			mark: isHeld ? asked : sent,
		});
		const mark = { revision: 7, base: old, sent: old };
		expect(settle({ ...unchanged, mark }, theirs, false).mark).toEqual(
			isHeld ? asked : sent
		);
	});

	// Rule 23
	it('keeps the merge open if an older server has just what waits', () => {
		const theirs = { record: later, revision: 7 };
		const mark = { revision: 7, base: null, theirs };
		const local = { record: mine, mark, revision: 7 };
		const older = { record: later, revision: 5 };
		expect(settle(local, older, false)).toEqual({
			...local,
			mark: { ...mark, theirs: older },
		});
	});

	it('takes the trash of the device for newer only over an older state', () => {
		const local = { record: { ...mine, t: 5 }, revision: 7 };
		const at = (revision: number) =>
			settle(local, { record: null, revision }, false).record;
		expect(at(6)).toEqual(local.record);
		expect(at(8)).toBe(null);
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
