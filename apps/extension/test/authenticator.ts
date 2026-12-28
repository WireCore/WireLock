import { vi } from 'vitest';
import { fromBase64Url, toBase64Url } from '@wirelock/core';

type Signal = { signal?: AbortSignal };
type Options = Signal & { publicKey: PublicKeyCredentialCreationOptions };
type Request = Signal & { publicKey: PublicKeyCredentialRequestOptions };
type Extensions = AuthenticationExtensionsClientInputs | undefined;

const ids = (listed: PublicKeyCredentialDescriptor[] = []) =>
	listed.map(({ id }) => toBase64Url(id as Uint8Array));

// The value for a salt, as an authenticator makes it from the secret of a credential
async function derive(secret: Uint8Array<ArrayBuffer>, salt: BufferSource) {
	const hmac = { name: 'HMAC', hash: 'SHA-256' };
	const key = await crypto.subtle.importKey('raw', secret, hmac, false, [
		'sign',
	]);
	return crypto.subtle.sign('HMAC', key, salt);
}

// Stands for browser, authenticator and person. It has a secret of its own for each
// credential, as a real one.
export class Authenticator {
	readonly secrets = new Map<string, Uint8Array<ArrayBuffer>>();
	// The values it has given
	readonly given: Uint8Array[] = [];
	hasPrf = true;
	length = 32;
	// Whether the value comes with the new credential already
	isPrompt = true;
	// Called before each answer: throws, or does something meanwhile
	during: () => unknown = () => {};
	// Which one the person takes
	choose = (allowed: string[]): string | undefined =>
		allowed.find((id) => this.secrets.has(id));

	readonly create = vi.fn(async ({ publicKey, signal }: Options) => {
		await this.ask(signal);
		if (
			ids(publicKey.excludeCredentials).some((id) => this.secrets.has(id))
		)
			throw new DOMException('registered', 'InvalidStateError');
		const id = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
		this.secrets.set(id, crypto.getRandomValues(new Uint8Array(32)));
		const { extensions } = publicKey;
		const enabled = this.hasPrf && !!extensions?.prf;
		return this.answer(id, this.isPrompt ? extensions : {}, { enabled });
	});

	readonly get = vi.fn(async ({ publicKey, signal }: Request) => {
		// As Chromium
		if (publicKey.allowCredentials!.length > 64) throw new RangeError('64');
		await this.ask(signal);
		const id = this.choose(ids(publicKey.allowCredentials));
		if (!id) throw new DOMException('none', 'NotAllowedError');
		return this.answer(id, publicKey.extensions, {});
	});

	constructor() {
		vi.stubGlobal('PublicKeyCredential', class {});
		// Node has one with the locks only
		Object.assign(navigator, {
			credentials: { create: this.create, get: this.get },
		});
	}

	// Ends as soon as the page gives up, as in a browser
	private async ask(signal?: AbortSignal) {
		signal?.throwIfAborted();
		const aborted = new Promise<never>((_, reject) =>
			signal?.addEventListener('abort', () =>
				reject(signal.reason as Error)
			)
		);
		await Promise.race([aborted, this.during()]);
	}

	private async answer(id: string, extensions: Extensions, more: object) {
		const salt = extensions?.prf?.eval?.first;
		let results = {};
		if (this.hasPrf && salt) {
			const value = await derive(this.secrets.get(id)!, salt);
			const given = new Uint8Array(this.length);
			given.set(new Uint8Array(value).subarray(0, this.length));
			this.given.push(given);
			results = { results: { first: given.slice().buffer } };
		}
		return {
			rawId: fromBase64Url(id).buffer,
			getClientExtensionResults: () => ({ prf: { ...more, ...results } }),
		};
	}
}
