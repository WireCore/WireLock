import { describe, expect, it } from 'vitest';
import { canVouch, checkPin, isPinned, isSettled, mergePins } from './pins';

const key = (letter: string) => letter.repeat(43);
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

	it('counts only from the pinned key of the member', () => {
		expect(canVouch(pins, by('ann', 2, 'a'), ['ann'])).toBe(true);
		expect(canVouch(pins, by('ann', 2, 'b'), ['ann', 'bob'])).toBe(false);
		expect(canVouch(pins, by('ann', 2, 'x'), ['ann'])).toBe(false);
		expect(canVouch(pins, by('eve', 2, 'a'), ['ann'])).toBe(false);
	});

	it('for the organisation only from an owner or admin', () => {
		expect(canVouch(pins, by('org', 2, 'a'), ['ann'])).toBe(true);
		expect(canVouch(pins, by('org', 2, 'b'), ['ann'])).toBe(false);
		expect(canVouch(pins, by('org', 2, 'o'), ['ann'])).toBe(false);
	});

	it('does not bring an old key back', () => {
		expect(canVouch(pins, by('bob', 3, 'b'), [])).toBe(false);
		expect(canVouch(pins, by('bob', 2, 'b'), [])).toBe(false);
		expect(isSettled(pins, by('bob', 3, 'b'))).toBe(true);
		expect(isSettled(pins, by('bob', 4, 'b'))).toBe(false);
	});
});

describe('mergePins', () => {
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
		});
	});

	it('takes the higher number, and never an older list of the server', () => {
		const newer = mergePins({ ann: pin('a') }, {}, { ann: pin('x', 2) });
		expect(newer).toEqual({ pins: { ann: pin('x', 2) }, unsent: {} });
		const older = mergePins({ ann: pin('x', 2) }, {}, { ann: pin('a') });
		expect(older).toEqual({ pins: { ann: pin('x', 2) }, unsent: {} });
		const moved = mergePins(
			{ ann: pin('x', 2) },
			{ ann: 'moved' },
			{ ann: pin('a') }
		);
		expect(moved.pins).toEqual({ ann: pin('x', 2) });
		expect(moved.unsent).toEqual({ ann: 'moved' });
	});

	it('calls a contradiction changed, for both keys and on every device', () => {
		const { pins, unsent } = mergePins(
			{ ann: pin('a') },
			{ ann: 'seen' },
			{ ann: pin('x') }
		);
		expect(checkPin(pins, 'ann', pin('a'))).toBe('changed');
		expect(checkPin(pins, 'ann', pin('x'))).toBe('changed');
		for (const { publicKey } of Object.values(pins))
			expect(isPinned(pins, publicKey)).toBe(false);
		const vouch = { subject: 'ann', keyId: 9, from: pins.ann.publicKey };
		expect(canVouch(pins, vouch, ['ann'])).toBe(false);
		expect(isSettled(pins, { ...vouch, keyId: 1 })).toBe(false);
		// It has to be told, and stays if the server has not heard of it
		expect(unsent).toEqual({ ann: 'moved' });
		const next = mergePins(pins, unsent, { ann: pin('x') });
		expect(next).toEqual({ pins, unsent });
		const other = mergePins({ ann: pin('x') }, {}, pins);
		expect(other).toEqual({ pins, unsent: {} });
		// Also with another number: nobody has vouched for it here
		const higher = mergePins(
			{ ann: pin('a') },
			{ ann: 'seen' },
			{ ann: pin('x', 2) }
		);
		expect(checkPin(higher.pins, 'ann', pin('x', 2))).toBe('changed');
	});

	it('takes what the user has accepted, here or on another device', () => {
		const { pins } = mergePins(
			{ ann: pin('a') },
			{ ann: 'seen' },
			{ ann: pin('x') }
		);
		const here = mergePins({ ann: pin('a') }, { ann: 'accepted' }, pins);
		expect(here.pins).toEqual({ ann: pin('a') });
		expect(here.unsent).toEqual({ ann: 'accepted' });
		const there = mergePins(pins, {}, { ann: pin('a') });
		expect(there).toEqual({ pins: { ann: pin('a') }, unsent: {} });
	});
});
