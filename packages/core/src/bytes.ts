import { CoreError } from './errors.ts';

export type Bytes = Uint8Array<ArrayBuffer>;

export const utf8 = (text: string): Bytes => new TextEncoder().encode(text);

export const fromUtf8 = (bytes: Bytes): string =>
	new TextDecoder().decode(bytes);

export const random = (length: number): Bytes =>
	crypto.getRandomValues(new Uint8Array(length));

export function concat(...parts: Uint8Array[]): Bytes {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

// base64url without padding
export function toBase64Url(bytes: Uint8Array): string {
	const binary = Array.from(bytes, (b) => String.fromCharCode(b)).join('');
	return btoa(binary)
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replaceAll('=', '');
}

export function fromBase64Url(text: string): Bytes {
	if (
		typeof text !== 'string' ||
		!/^[A-Za-z0-9_-]*$/.test(text) ||
		text.length % 4 === 1
	) {
		throw new CoreError('format');
	}
	const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
	const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
	// Unused bits of the last character must be zero: one text per value
	if (toBase64Url(bytes) !== text) throw new CoreError('format');
	return bytes;
}

export const randomId = (): string => toBase64Url(random(16));

// The id of the `n`th copy of `id`, itself with 0: always the same, so it can be
// found again. The second word keeps the copies of a copy apart from them.
export function copyId(id: string, n: number): string {
	if (n === 0) return id;
	const bytes = fromBase64Url(id);
	const view = new DataView(bytes.buffer);
	const first = view.getUint32(0) + n;
	view.setUint32(0, first);
	view.setUint32(4, view.getUint32(4) + (Math.imul(first, 0x9e3779b1) | 1));
	return toBase64Url(bytes);
}

// The id of an entry after its move into another vault. The same one for the same move,
// so that repeating it makes no second copy, but another one in each vault: an entry
// never changes its vault across the border of an organisation.
export async function movedId(id: string, vault: string): Promise<string> {
	const bytes = concat(fromBase64Url(id), fromBase64Url(vault));
	const hash = await crypto.subtle.digest('SHA-256', bytes);
	return toBase64Url(new Uint8Array(hash, 0, 16));
}

// Whether it has the form of `randomId`: 128 bits, the last four are none
export const isId = (value: unknown): boolean =>
	typeof value === 'string' && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(value);
