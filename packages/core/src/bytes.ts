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

// Whether it has the form of `randomId`: 128 bits, the last four are none
export const isId = (value: unknown): boolean =>
	typeof value === 'string' && /^[A-Za-z0-9_-]{21}[AQgw]$/.test(value);
