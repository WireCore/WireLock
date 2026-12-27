// The public keys which the user has seen of the members of an organisation, and
// of the organisation itself: docs/format.md. Only what is pinned may send keys
// or get some.
import type { Pins } from '@wirelock/core';

type Pin = Pins[string];

// The subject which stands for the organisation; no member id
export const ORG = 'org';

// What two devices have seen differently, until the user decides: a point which no
// key exchange takes, so nothing can be sealed to it or come from it
const DISPUTED = 'A'.repeat(43);
const isDisputed = ({ publicKey }: Pin) => publicKey === DISPUTED;

// What this device has changed since the server had the pins last. `seen`: for the
// first time; `moved`: by a vouch; `accepted`: by the user.
export type Unsent = Record<string, 'seen' | 'moved' | 'accepted'>;

const pinOf = (pins: Pins, subject: string): Pin | undefined =>
	Object.hasOwn(pins, subject)
		? Reflect.get<Pins, string>(pins, subject)
		: undefined;

export function checkPin(
	pins: Pins,
	subject: string,
	{ keyId, publicKey }: Pin
): 'new' | 'same' | 'changed' {
	const pin = pinOf(pins, subject);
	if (!pin) return 'new';
	// One that goes back is another one too
	return pin.keyId === keyId && pin.publicKey === publicKey
		? 'same'
		: 'changed';
}

// `subjects`: whose key it may be
export const isPinned = (
	pins: Pins,
	publicKey: string,
	subjects = Object.keys(pins).filter((subject) => subject !== ORG)
): boolean =>
	publicKey !== DISPUTED &&
	subjects.some((subject) => pinOf(pins, subject)?.publicKey === publicKey);

// Whether a vouch for `subject` can move the pin. `managers`: who may speak for the
// organisation; a member speaks for themselves.
export function canVouch(
	pins: Pins,
	{ subject, keyId, from }: { subject: string; keyId: number; from: string },
	managers: string[]
): boolean {
	const pin = pinOf(pins, subject);
	return (
		!!pin &&
		!isDisputed(pin) &&
		keyId > pin.keyId &&
		isPinned(pins, from, subject === ORG ? managers : [subject])
	);
}

// The vouch has done its work, or is an old one which was sent again
export function isSettled(
	pins: Pins,
	{ subject, keyId }: { subject: string; keyId: number }
): boolean {
	const pin = pinOf(pins, subject);
	return !!pin && !isDisputed(pin) && keyId <= pin.keyId;
}

// `mine` on this device with what is `unsent` of it, `theirs` on the server, where
// another own device has written them. The server can also give an older list: a
// lower `keyId` never wins by itself.
export function mergePins(
	mine: Pins,
	unsent: Unsent,
	theirs: Pins
): { pins: Pins; unsent: Unsent } {
	const pins = new Map(Object.entries(theirs));
	const left = new Map<string, Unsent[string]>();
	const changes = new Map(Object.entries(unsent));
	for (const [subject, own] of Object.entries(mine)) {
		const other = pinOf(theirs, subject);
		const change = changes.get(subject);
		const keep = (pin: Pin, how = change) => {
			pins.set(subject, pin);
			if (how) left.set(subject, how);
		};
		if (!other || change === 'accepted') keep(own);
		else if (checkPin(theirs, subject, own) === 'same') continue;
		// What was decided on the other device counts, unless this one has found
		// the dispute only now
		else if (isDisputed(own)) {
			if (change) keep(own);
		} else if (isDisputed(other)) continue;
		else if (change === 'seen' || own.keyId === other.keyId)
			keep({ keyId: own.keyId, publicKey: DISPUTED }, 'moved');
		else if (own.keyId > other.keyId) keep(own);
	}
	return {
		pins: Object.fromEntries(pins),
		unsent: Object.fromEntries(left),
	};
}
