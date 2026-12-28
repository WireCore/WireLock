import { describe, expect, it } from 'vitest';
import type { Pins } from '@wirelock/core';
import {
	canVouch,
	checkPin,
	isPinned,
	isSettled,
	laterPins,
	mergePins,
	movedPin,
} from '../src/pins.ts';

const key = (letter: string) => `${letter.repeat(42)}A`;
const pin = (letter: string, keyId = 1) => ({ keyId, publicKey: key(letter) });

describe('checkPin', () => {
	it('knows a key, and finds one which is new or another one', () => {
		const pins = { ann: pin('a', 2) };
		expect(checkPin(pins, 'bob', pin('b'))).toBe('new');
		expect(checkPin(pins, 'ann', pin('a', 2))).toBe('same');
		expect(checkPin(pins, 'ann', pin('x', 2))).toBe('changed');
		expect(checkPin(pins, 'ann', pin('x', 3))).toBe('changed');
		// Going back, or the same key under another number
		expect(checkPin(pins, 'ann', pin('x', 1))).toBe('changed');
		expect(checkPin(pins, 'ann', pin('a', 1))).toBe('changed');
		// No id is a name of an object
		expect(checkPin(pins, 'constructor', pin('b'))).toBe('new');
	});

	it('takes the key of the organisation for no member', () => {
		const pins = { org: pin('o'), ann: pin('a') };
		expect(isPinned(pins, key('a'))).toBe(true);
		expect(isPinned(pins, key('o'))).toBe(false);
		expect(isPinned(pins, key('a'), ['bob'])).toBe(false);
	});
});

describe('a vouch', () => {
	const pins = { ann: pin('a'), bob: pin('b', 3), org: pin('o') };
	const by = (subject: string, keyId: number, letter: string) => ({
		subject,
		keyId,
		from: key(letter),
	});

	it('counts only from the pinned key of its subject', () => {
		expect(canVouch(pins, by('ann', 2, 'a'))).toBe(true);
		expect(canVouch(pins, by('org', 2, 'o'))).toBe(true);
		for (const from of ['b', 'x', 'o'])
			expect(canVouch(pins, by('ann', 2, from))).toBe(false);
		// Whatever role they have
		for (const from of ['a', 'b', 'x'])
			expect(canVouch(pins, by('org', 2, from))).toBe(false);
		expect(canVouch(pins, by('eve', 2, 'a'))).toBe(false);
	});

	it('does not bring an old key back', () => {
		expect(canVouch(pins, by('bob', 3, 'b'))).toBe(false);
		expect(canVouch(pins, by('bob', 2, 'b'))).toBe(false);
		expect(isSettled(pins, by('bob', 3, 'b'))).toBe(true);
		expect(isSettled(pins, by('bob', 4, 'b'))).toBe(false);
	});
});

describe('a pin which moves', () => {
	it('names the last three keys it came from', () => {
		let next: Pins[string] = pin('a');
		for (const [n, letter] of ['b', 'c', 'd', 'e'].entries())
			next = movedPin(next, pin(letter, n + 2));
		expect(next).toEqual(from('e', 5, 'dcb'));
		// Back to one of them
		expect(movedPin(next, pin('c', 1))).toEqual(from('c', 1, 'edb'));
		expect(movedPin(pin('a', 2), pin('a'))).toEqual(pin('a'));
	});

	it('out of a contradiction names both sides, but no dispute', () => {
		const next = movedPin(disputed('az'), pin('n', 3), [key('x')]);
		expect(next).toEqual(from('n', 3, 'axz'));
		expect(movedPin(disputed('a'), pin('a'), [key('x')])).toEqual(
			from('a', 1, 'x')
		);
	});
});

const from = (letter: string, keyId: number, was: string) => ({
	...pin(letter, keyId),
	was: [...was].map(key),
});
const disputed = (was: string, keyId = 1) => from('A', keyId, was);

it('laterPins are those which came from the others', () => {
	const mine = {
		...{ ann: from('b', 2, 'a'), bob: pin('b'), cem: pin('x') },
		...{ dan: from('x', 2, 'y'), eva: disputed('a') },
	};
	const theirs = {
		...{ ann: pin('a'), bob: pin('b'), dan: pin('a'), eva: pin('a') },
	};
	expect(laterPins(mine, theirs)).toEqual({ ann: mine.ann });
	expect(laterPins(mine, {})).toEqual({});
});

describe('mergePins', () => {
	const merged = (
		own: Pins[string],
		other: Pins[string],
		how?: 'seen' | 'accepted'
	) => mergePins({ ann: own }, how ? { ann: how } : {}, { ann: other });
	const result = (own: Pins[string], other: Pins[string]) =>
		merged(own, other).pins.ann;

	it('joins what two devices have seen', () => {
		expect(
			mergePins(
				{ ann: pin('a'), bob: pin('b') },
				{ ann: 'seen', bob: 'seen' },
				{ ann: pin('a'), cem: pin('c') }
			)
		).toEqual({
			pins: { ann: pin('a'), bob: pin('b'), cem: pin('c') },
			unsent: { bob: 'seen' },
			sides: {},
		});
		expect(result(from('a', 1, 'xy'), from('a', 1, 'yzv'))).toEqual(
			from('a', 1, 'xyz')
		);
		// The number is the one which was accepted here
		expect(result(pin('a'), pin('a', 2))).toEqual(pin('a'));
	});

	it('takes another key only if it came from the one here', () => {
		for (const keyId of [1, 2, 3])
			expect(result(pin('a', 2), from('b', keyId, 'xa'))).toEqual(
				from('b', keyId, 'xa')
			);
		for (const other of [pin('x', 9), from('x', 9, 'yz'), pin('x')])
			expect(result(pin('a', 2), other)).toEqual(
				disputed('a', Math.max(2, other.keyId))
			);
	});

	it('keeps its own if that came from the other one', () => {
		for (const keyId of [1, 2, 3])
			expect(result(from('b', 2, 'a'), pin('a', keyId))).toEqual(
				from('b', 2, 'a')
			);
	});

	it('does not choose if each one came from the other', () => {
		const [own, other] = [from('a', 1, 'x'), from('x', 2, 'a')];
		expect(result(own, other)).toEqual(disputed('ax', 2));
		// The older one again
		expect(result(disputed('ax', 2), other)).toEqual(disputed('ax', 2));
		expect(result(disputed('ax', 2), own)).toEqual(own);
		// Unless the user has just clicked
		expect(merged(own, other, 'accepted')).toMatchObject({
			pins: { ann: own },
			unsent: { ann: 'accepted' },
		});
	});

	it('trusts neither key of a contradiction, and tells the others', () => {
		const { pins, unsent, sides } = merged(pin('a'), pin('x'), 'seen');
		expect(pins).toEqual({ ann: disputed('a') });
		expect(unsent).toEqual({ ann: 'moved' });
		expect(sides).toEqual({ ann: [key('x')] });
		for (const letter of ['a', 'x'])
			expect(checkPin(pins, 'ann', pin(letter))).toBe('changed');
		expect(isPinned(pins, pins.ann!.publicKey)).toBe(false);
		const vouch = { subject: 'ann', keyId: 9, from: pins.ann!.publicKey };
		expect(canVouch(pins, vouch)).toBe(false);
		expect(isSettled(pins, { ...vouch, keyId: 1 })).toBe(false);
	});

	it('ends a contradiction only by what leads from the key before', () => {
		const own = disputed('a');
		for (const other of [
			pin('x'),
			pin('x', 9),
			from('x', 9, 'y'),
			disputed('x'),
		]) {
			const after = mergePins({ ann: own }, {}, { ann: other });
			expect(after.pins.ann).toEqual(own);
			expect(after.sides).toEqual({ ann: [key('x')] });
		}
		expect(result(own, pin('a'))).toEqual(pin('a'));
		expect(result(own, from('b', 2, 'xa'))).toEqual(from('b', 2, 'xa'));
		const ended = mergePins(
			{ ann: own },
			{},
			{ ann: pin('a') },
			{
				ann: [key('x')],
			}
		);
		expect(ended.sides).toEqual({});
	});

	it('hears of a contradiction from another device', () => {
		expect(result(pin('a'), disputed('a'))).toEqual(disputed('a'));
		expect(result(pin('a'), disputed('x'))).toEqual(disputed('a'));
		expect(merged(pin('a'), disputed('a'), 'accepted')).toEqual({
			pins: { ann: pin('a') },
			unsent: { ann: 'accepted' },
			sides: {},
		});
		// It was decided here since
		expect(result(from('b', 2, 'a'), disputed('a'))).toEqual(
			from('b', 2, 'a')
		);
		expect(result(from('a', 1, 'x'), disputed('xa', 2))).toEqual(
			from('a', 1, 'x')
		);
	});
});

describe('the mark of a click', () => {
	const marked = (own: Pins[string]) => ({
		...own,
		confirmed: true as const,
	});
	const merged = (own: Pins[string], other: Pins[string]) =>
		mergePins({ ann: own }, {}, { ann: other }).pins.ann;

	it('goes on to a successor, but not into a dispute', () => {
		expect(movedPin(marked(pin('a')), pin('b', 2))).toEqual(
			marked(from('b', 2, 'a'))
		);
		expect(movedPin(pin('a'), pin('b', 2))).toEqual(from('b', 2, 'a'));
		expect(movedPin(marked(pin('a')), pin('A', 2))).toEqual(
			disputed('a', 2)
		);
	});

	it('counts on every device which has the key, or a later one', () => {
		const [a, b] = [pin('a'), from('b', 2, 'a')];
		for (const [one, two, result] of [
			[a, a, a],
			[a, b, b],
			[b, a, b],
		] as const)
			for (const [own, other] of [
				[marked(one), two],
				[one, marked(two)],
			] as const)
				expect(merged(own, other)).toEqual(marked(result));
	});

	it('is lost in a contradiction, on both sides', () => {
		expect(merged(marked(pin('a')), marked(pin('x')))).toEqual(
			disputed('a')
		);
		expect(merged(marked(pin('a')), disputed('a'))).toEqual(disputed('a'));
		expect(merged(disputed('a'), pin('a'))).toEqual(pin('a'));
	});
});
