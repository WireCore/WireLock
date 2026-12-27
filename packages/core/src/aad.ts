import { concat, utf8, type Bytes } from './bytes.ts';

function u32(value: number): Bytes {
	const out = new Uint8Array(4);
	new DataView(out.buffer).setUint32(0, value);
	return out;
}

// domain || 0x00, then every field with its length in front
export function aad(
	domain: string,
	...fields: (string | number | Bytes)[]
): Bytes {
	return concat(
		utf8(domain),
		new Uint8Array(1),
		...fields.flatMap((field) => {
			const bytes =
				typeof field === 'number'
					? u32(field)
					: typeof field === 'string'
						? utf8(field)
						: field;
			return [u32(bytes.length), bytes];
		})
	);
}
