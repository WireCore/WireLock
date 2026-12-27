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
	// Only seen, so nobody has said whose it is
	const seen = (letter: string, keyId = 1) => ({
		...pin(letter, keyId),
		seen: true as const,
	});
	const merged = (own: Pin, other: Pin, how?: 'seen' | 'accepted') =>
		mergePins({ ann: own }, how ? { ann: how } : {}, { ann: other });
	type Pin = ReturnType<typeof pin> & { seen?: true };
	const disputed = (keyId = 1) => ({ keyId, publicKey: 'A'.repeat(43) });

	it('joins what two devices have seen', () => {
		expect(
			mergePins(
				{ ann: seen('a'), bob: seen('b') },
				{ ann: 'seen', bob: 'seen' },
				{ ann: seen('a'), cem: seen('c') }
			)
		).toEqual({
			pins: { ann: seen('a'), bob: seen('b'), cem: seen('c') },
			unsent: { bob: 'seen' },
		});
	});

	it('takes a higher number only if somebody has vouched for it', () => {
		for (const own of [seen('a'), pin('a')])
			expect(merged(own, pin('x', 2)).pins.ann).toEqual(pin('x', 2));
		expect(merged(pin('a'), seen('x', 2)).pins.ann).toEqual(pin('a'));
		expect(merged(seen('a'), seen('x', 2)).pins.ann).toEqual(disputed(2));
	});

	it('takes no older list of the server', () => {
		for (const other of [pin('a'), seen('a')])
			expect(merged(pin('x', 2), other)).toEqual({
				pins: { ann: pin('x', 2) },
				unsent: {},
			});
		// The same key, before it was accepted
		expect(merged(pin('a'), seen('a')).pins.ann).toEqual(pin('a'));
		expect(merged(seen('a'), pin('a')).pins.ann).toEqual(pin('a'));
	});

	it('keeps a contradiction until somebody decides', () => {
		const { pins, unsent } = merged(seen('a'), seen('x'), 'seen');
		expect(pins).toEqual({ ann: disputed() });
		for (const letter of ['a', 'x'])
			expect(checkPin(pins, 'ann', pin(letter))).toBe('changed');
		expect(isPinned(pins, pins.ann.publicKey)).toBe(false);
		const vouch = { subject: 'ann', keyId: 9, from: pins.ann.publicKey };
		expect(canVouch(pins, vouch, ['ann'])).toBe(false);
		expect(isSettled(pins, { ...vouch, keyId: 1 })).toBe(false);
		// The other devices have to hear of it
		expect(unsent).toEqual({ ann: 'moved' });
		// Whatever older list comes
		for (const other of [seen('a'), seen('x'), seen('x', 3)])
			expect(mergePins(pins, {}, { ann: other }).pins).toEqual(pins);
		expect(merged(disputed(2), pin('x')).pins.ann).toEqual(disputed(2));
		expect(merged(seen('x'), disputed()).pins.ann).toEqual(disputed());
		// Decided on the other device
		expect(merged(disputed(), pin('a')).pins.ann).toEqual(pin('a'));
		// What was decided here needs no other word
		expect(merged(pin('a'), disputed(2)).pins.ann).toEqual(pin('a'));
	});

	it('does not take back what the user has given up', () => {
		const given = [key('x')];
		const own = { ann: pin('a') };
		const back = mergePins(own, {}, { ann: pin('x', 2) }, given);
		expect(back.pins).toEqual(own);
		const next = mergePins(own, {}, { ann: pin('y', 3) }, given);
		expect(next.pins).toEqual({ ann: pin('y', 3) });
		expect(merged(pin('a'), pin('x', 2), 'accepted')).toEqual({
			pins: own,
			unsent: { ann: 'accepted' },
		});
	});
});
