import { aad } from './aad.ts';
import { fromUtf8, utf8 } from './bytes.ts';
import { asId, hasShape, isString } from './check.ts';
import { openWith, sealTo } from './envelope.ts';
import { CoreError } from './errors.ts';
import type { KeyPair } from './org.ts';

// What a person has ticked off after somebody's exit: docs/format.md, "After an exit"

// By vault. `at`: the `exposedAt` for which it holds; `ids`: of the entries
export type Ticked = Record<string, { at: number; ids: string[] }>;

const tickedAad = (accountId: string) =>
	aad('wirelock/exposure-ticked/v1', asId(accountId));

function checkTicked(value: unknown): Ticked {
	const isGood = (one: unknown) =>
		hasShape(one, {
			at: Number.isSafeInteger,
			ids: (ids) => Array.isArray(ids) && ids.every(isString),
		});
	if (
		!hasShape(value, {}) ||
		Array.isArray(value) ||
		!Object.values(value as object).every(isGood)
	)
		throw new CoreError('format');
	return value as Ticked;
}

// From the user key to itself
export const sealTicked = async (
	accountId: string,
	ticked: Ticked,
	key: KeyPair
): Promise<string> =>
	sealTo(
		...([key, key.publicKey] as const),
		utf8(JSON.stringify(checkTicked(ticked))),
		tickedAad(accountId)
	);

export async function openTicked(
	accountId: string,
	sealed: string,
	key: KeyPair
): Promise<Ticked> {
	const bytes = await openWith(
		...([key, key.publicKey, sealed] as const),
		tickedAad(accountId)
	);
	let value: unknown;
	try {
		value = JSON.parse(fromUtf8(bytes));
	} catch {
		throw new CoreError('format');
	}
	return checkTicked(value);
}
