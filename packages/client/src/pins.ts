// The public keys which the user has seen of the members of an organisation, and
// of the organisation itself: docs/format.md. Only what is pinned may send keys
// or get some.
import { MAX_WAS, isUsable, type Pins } from '@wirelock/core';

type Pin = Pins[string];

// The subject which stands for the organisation; no member id
export const ORG = 'org';

// What two devices have seen differently, until the user decides: a point which no
// key exchange takes, so nothing can be sealed to it or come from it
const DISPUTED = 'A'.repeat(43);
export const isDisputed = ({ publicKey }: Pin) => publicKey === DISPUTED;
// Of a dispute: the one which this device trusted before
export const trustedKey = (pin: Pin): string =>
	isDisputed(pin) ? (pin.was?.[0] ?? DISPUTED) : pin.publicKey;

// Which of its pins this device still has to store on the server. `seen`: for the
// first time; `moved`: by a vouch or into a dispute; `accepted`: by the user.
export type Unsent = Record<string, 'seen' | 'moved' | 'accepted'>;

// Of disputes on this device, by subject: the keys which others of the person trust
export type Sides = Record<string, string[]>;

const pinOf = (pins: Pins, subject: string): Pin | undefined =>
	Object.hasOwn(pins, subject)
		? Reflect.get<Pins, string>(pins, subject)
		: undefined;

// `unusable`: nothing can be sealed to it, so it is never pinned, whatever was there before
export function checkPin(
	pins: Pins,
	subject: string,
	{ keyId, publicKey }: Pin
): 'new' | 'same' | 'changed' | 'unusable' {
	if (!isUsable(publicKey)) return 'unusable';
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

// Whether the person has compared the key: before it gets the org key, or the new key of a
// vault without a proof, or something is sealed to it as that of the organisation
export const isConfirmed = (pins: Pins, subject: string): boolean =>
	!!pinOf(pins, subject)?.confirmed;

// Whether `publicKey` is the pinned key or one that it came from
export function cameFrom(
	pins: Pins,
	subject: string,
	publicKey: string
): boolean {
	const pin = pinOf(pins, subject);
	return (
		!!pin &&
		!isDisputed(pin) &&
		[pin.publicKey, ...(pin.was ?? [])].includes(publicKey)
	);
}

// Whether a vouch can move the pin: only the pinned key speaks for its successor, also
// for the organisation. A server can invent an owner or admin.
export function canVouch(
	pins: Pins,
	{ subject, keyId, from }: { subject: string; keyId: number; from: string }
): boolean {
	const pin = pinOf(pins, subject);
	return (
		!!pin && !isDisputed(pin) && keyId > pin.keyId && from === pin.publicKey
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

const pinFrom = ({ keyId, publicKey }: Pin, was: string[]): Pin => {
	const keys = new Set(was);
	keys.delete(publicKey);
	keys.delete(DISPUTED);
	return {
		...{ keyId, publicKey },
		...(keys.size > 0 && { was: [...keys].slice(0, MAX_WAS) }),
	};
};

// A dispute never has the mark
const markedPin = (pin: Pin, isMarked = false): Pin =>
	isMarked && !isDisputed(pin) ? { ...pin, confirmed: true } : pin;

// `next` instead of `pin`, by a vouch or a click. `sides`: of the dispute it ends
export const movedPin = (pin: Pin, next: Pin, sides: string[] = []): Pin =>
	markedPin(
		pinFrom(next, [trustedKey(pin), ...sides, ...(pin.was ?? [])]),
		pin.confirmed || next.confirmed
	);

// What becomes of `own` when another device of the person has `other`. The server can
// give an older list, so no number decides, only which key came from which.
// `undefined`: a contradiction.
function choose(own: Pin, other: Pin, isAccepted: boolean): Pin | undefined {
	const [mine, theirs] = [trustedKey(own), trustedKey(other)];
	const isBefore = !!other.was?.includes(mine);
	const isAfter = !!own.was?.includes(theirs);
	if (isDisputed(own)) {
		if (isDisputed(other)) return undefined;
		return theirs === mine || (isBefore && !isAfter) ? other : undefined;
	}
	if (own.publicKey === other.publicKey)
		return pinFrom(own, [...(own.was ?? []), ...(other.was ?? [])]);
	// Decided here, and there not yet
	if (isDisputed(other) && isAfter) return own;
	if (isBefore && isAfter) return isAccepted ? own : undefined;
	if (isBefore) return isAccepted && theirs === mine ? own : other;
	return isAfter ? own : undefined;
}

// Those of `mine` whose key came from the one in `theirs`
export const laterPins = (mine: Pins, theirs: Pins): Pins =>
	Object.fromEntries(
		Object.entries(mine).filter(([subject, own]) => {
			const other = pinOf(theirs, subject);
			return (
				!!other &&
				!isDisputed(own) &&
				!!own.was?.includes(trustedKey(other))
			);
		})
	);

// `mine` on this device with what is `unsent` of it, `theirs` on the server, where
// another own device has written them
export function mergePins(
	mine: Pins,
	unsent: Unsent,
	theirs: Pins,
	sides: Sides = {}
): { pins: Pins; unsent: Unsent; sides: Sides } {
	const pins = new Map(Object.entries(theirs));
	const left = new Map<string, Unsent[string]>();
	const open = new Map<string, string[]>();
	const changes = new Map(Object.entries(unsent));
	const known = new Map(Object.entries(sides));
	for (const [subject, own] of Object.entries(mine)) {
		const other = pinOf(theirs, subject);
		const change = changes.get(subject);
		const chosen = other ? choose(own, other, change === 'accepted') : own;
		const isNew = !chosen && !isDisputed(own);
		const pin = chosen
			? markedPin(chosen, own.confirmed || other?.confirmed)
			: isNew
				? movedPin(own, {
						keyId: Math.max(own.keyId, other!.keyId),
						publicKey: DISPUTED,
					})
				: own;
		pins.set(subject, pin);
		if (isNew) left.set(subject, 'moved');
		else if (change && JSON.stringify(pin) !== JSON.stringify(other))
			left.set(subject, change);
		if (!isDisputed(pin)) continue;
		const keys = new Set(known.get(subject));
		if (other) keys.add(trustedKey(other));
		keys.delete(trustedKey(pin));
		keys.delete(DISPUTED);
		if (keys.size > 0) open.set(subject, [...keys].slice(0, MAX_WAS));
	}
	return {
		pins: Object.fromEntries(pins),
		unsent: Object.fromEntries(left),
		sides: Object.fromEntries(open),
	};
}
