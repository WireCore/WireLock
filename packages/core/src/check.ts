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

// The last time a `Date` can hold
export const MAX_TIME = 8.64e15;

export const isDate = (value: unknown): value is number =>
	Number.isFinite(value) && Math.abs(value as number) <= MAX_TIME;
