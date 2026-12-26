import { concat, utf8, type Bytes } from './bytes.ts';
import { isString, isVersion } from './check.ts';
import { CoreError } from './errors.ts';

function u32(value: number): Bytes {
	const out = new Uint8Array(4);
	new DataView(out.buffer).setUint32(0, value);
	return out;
}

// domain || 0x00, then every field with its length in front
export function aad(domain: string, ...fields: (string | number)[]): Bytes {
	return concat(
		utf8(domain),
		new Uint8Array(1),
		...fields.flatMap((field) => {
			// Fields may come from a record, and u32 would wrap
			if (!isString(field) && !isVersion(field)) {
				throw new CoreError('format');
			}
			const bytes = typeof field === 'number' ? u32(field) : utf8(field);
			return [u32(bytes.length), bytes];
		})
	);
}
