import { vi } from 'vitest';
import { fromBase64Url, toBase64Url } from '@wirelock/core';

type Options = { publicKey: PublicKeyCredentialCreationOptions };
type Request = { publicKey: PublicKeyCredentialRequestOptions };

const ids = (listed: PublicKeyCredentialDescriptor[] = []) =>
	listed.map(({ id }) => toBase64Url(id as Uint8Array));

// Stands for browser, authenticator and person. It has a secret of its own for each
// credential, as a real one; the salt is always the same here.
export class Authenticator {
	readonly secrets = new Map<string, Uint8Array<ArrayBuffer>>();
	hasPrf = true;
	// Whether the value comes with the new credential already
	isPrompt = true;
	// Called before each answer: throws, or does something meanwhile
	during: () => unknown = () => {};
	// Which one the person takes
	choose = (allowed: string[]): string | undefined =>
		allowed.find((id) => this.secrets.has(id));

	readonly create = vi.fn(async ({ publicKey }: Options) => {
		await this.during();
		if (
			ids(publicKey.excludeCredentials).some((id) => this.secrets.has(id))
		)
			throw new DOMException('registered', 'InvalidStateError');
		const id = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
		this.secrets.set(id, crypto.getRandomValues(new Uint8Array(32)));
		return this.answer(id, this.isPrompt, { enabled: this.hasPrf });
	});

	readonly get = vi.fn(async ({ publicKey }: Request) => {
		await this.during();
		const id = this.choose(ids(publicKey.allowCredentials));
		if (!id) throw new DOMException('none', 'NotAllowedError');
		return this.answer(id, true, {});
	});

	constructor() {
		vi.stubGlobal('PublicKeyCredential', class {});
		// Node has one with the locks only
		Object.assign(navigator, {
			credentials: { create: this.create, get: this.get },
		});
	}

	private answer(id: string, withValue: boolean, more: object) {
		const first = this.secrets.get(id)!.slice().buffer;
		const results = this.hasPrf && withValue && { results: { first } };
		return {
			rawId: fromBase64Url(id).buffer,
			getClientExtensionResults: () => ({ prf: { ...more, ...results } }),
		};
	}
}
