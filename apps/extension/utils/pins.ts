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
export const isDisputed = ({ publicKey }: Pin) => publicKey === DISPUTED;
// Somebody has vouched for it, or the user has accepted it
const isDecided = (pin: Pin) => !pin.seen && !isDisputed(pin);

// Which of its pins this device still has to store on the server. `seen`: for the
// first time; `moved`: by a vouch or into a dispute; `accepted`: by the user.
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
// another own device has written them. The server can also give an older list, so
// what was only seen never replaces another key, and a decision only a lower number
// or an open question. `given`: public keys which the user has given up here.
export function mergePins(
	mine: Pins,
	unsent: Unsent,
	theirs: Pins,
	given: string[] = []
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
		const isOpen = !!own.seen || isDisputed(own);
		if (!other || change === 'accepted') keep(own);
		else if (checkPin(theirs, subject, own) === 'same') {
			if (other.seen && !own.seen) keep(own);
		} else if (
			isDecided(other) &&
			!given.includes(other.publicKey) &&
			(isOpen ? other.keyId >= own.keyId : other.keyId > own.keyId)
		)
			continue;
		else if (!own.seen) keep(own);
		else if (!isDisputed(other)) {
			const keyId = Math.max(own.keyId, other.keyId);
			keep({ keyId, publicKey: DISPUTED }, 'moved');
		}
	}
	return {
		pins: Object.fromEntries(pins),
		unsent: Object.fromEntries(left),
	};
}
