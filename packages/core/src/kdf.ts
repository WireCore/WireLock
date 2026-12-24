import { argon2id } from 'hash-wasm';
import { utf8, type Bytes } from './bytes.ts';
import { CoreError } from './errors.ts';

export interface KdfParams {
	m: number;
	t: number;
	p: number;
}

export const DEFAULT_KDF: KdfParams = { m: 65536, t: 3, p: 1 };

// Stored parameters are untrusted input: check them before Argon2 allocates
export function checkKdf({ m, t, p }: KdfParams): void {
	const within = (value: number, min: number, max: number) =>
		Number.isInteger(value) && value >= min && value <= max;
	if (!within(m, 19456, 262144) || !within(t, 2, 10) || !within(p, 1, 8)) {
		throw new CoreError('kdf');
	}
}

export async function argon2(
	secret: string,
	salt: Bytes,
	params: KdfParams
): Promise<Bytes> {
	checkKdf(params);
	let key;
	try {
		key = await argon2id({
			password: utf8(secret),
			salt,
			memorySize: params.m,
			iterations: params.t,
			parallelism: params.p,
			hashLength: 32,
			outputType: 'binary',
		});
	} catch {
		// Usually not enough memory for `m`
		throw new CoreError('kdf');
	}
	return new Uint8Array(key);
}
