import { CoreError } from './errors.ts';

type Check = (value: unknown) => boolean;

export const isString: Check = (value) => typeof value === 'string';
export const isOptionalString: Check = (value) =>
	value === undefined || isString(value);

export function hasShape(
	value: unknown,
	shape: Record<string, Check>
): boolean {
	if (typeof value !== 'object' || value === null) return false;
	return Object.entries(shape).every(([name, ok]) =>
		ok(Reflect.get(value, name))
	);
}

// Records come from storage, which anything may have written
export function checkRecord(
	record: unknown,
	shape: Record<string, Check>
): void {
	if (!hasShape(record, shape)) throw new CoreError('format');
}

// Key ids and versions: they go into the AAD as u32
export const isVersion: Check = (value) =>
	Number.isInteger(value) &&
	(value as number) >= 1 &&
	(value as number) <= 0xffffffff;

// For the fields of an AAD, which may come from a record: the text "1" or
// "\0\0\0\x01" must not pass for the number 1, nor a number for an id
export function asId(value: string): string {
	if (!isString(value)) throw new CoreError('format');
	return value;
}

export function asVersion(value: number): number {
	if (!isVersion(value)) throw new CoreError('format');
	return value;
}

// The last time a `Date` can hold
export const MAX_TIME = 8.64e15;

export const isDate = (value: unknown): value is number =>
	Number.isFinite(value) && Math.abs(value as number) <= MAX_TIME;
