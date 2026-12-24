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
