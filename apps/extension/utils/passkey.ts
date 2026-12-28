// Passkeys of this browser: their records and the two WebAuthn ceremonies, of which only
// the secret (PRF) counts. No server checks the signatures.
import {
	PRF_SALT,
	fromBase64Url,
	isDate,
	isEnvelope,
	toBase64Url,
	type Bytes,
} from '@wirelock/core';
import { storage } from 'wxt/utils/storage';
import { readRecords } from './records';
import type { StorageArea } from './vault';

export interface Passkey {
	credentialId: string;
	name: string;
	createdAt: number;
	accountId: string;
	keyId: number;
	publicKey: string;
	data: string;
}

// Written inside the vault lock only
export const passkeysItem = storage.defineItem<Passkey[]>('local:passkeys', {
	fallback: [],
});

// Of one account
export const MAX_PASSKEYS = 10;

// Firefox takes no RP ID of an extension without host permissions
export const canUsePasskeys = (): boolean =>
	import.meta.env.CHROME && 'PublicKeyCredential' in globalThis;

export class PasskeyError extends Error {
	constructor(
		// `known`: set up on this authenticator already, `full`: `MAX_PASSKEYS`
		readonly reason: 'cancelled' | 'noPrf' | 'known' | 'full' | 'failed',
		cause?: unknown
	) {
		super(reason, { cause });
		this.name = 'PasskeyError';
	}
}

// Chrome refuses the whole request for one ID which is longer
const MAX_CREDENTIAL_ID = 1_023;

function isCredentialId(value: string): boolean {
	try {
		const { length } = fromBase64Url(value);
		return length > 0 && length <= MAX_CREDENTIAL_ID;
	} catch {
		return false;
	}
}

// Whoever controls the profile can write anything here
function isPasskey(value: unknown): value is Passkey {
	if (typeof value !== 'object' || value === null) return false;
	const one = value as Record<keyof Passkey, unknown>;
	return (
		typeof one.credentialId === 'string' &&
		isCredentialId(one.credentialId) &&
		typeof one.name === 'string' &&
		isDate(one.createdAt) &&
		typeof one.accountId === 'string' &&
		Number.isSafeInteger(one.keyId) &&
		typeof one.publicKey === 'string' &&
		typeof one.data === 'string' &&
		isEnvelope(one.data, 'a256gcm')
	);
}

export async function readPasskeys(): Promise<Passkey[]> {
	const stored: unknown = await passkeysItem.getValue();
	return Array.isArray(stored) ? stored.filter(isPasskey) : [];
}

// Those whose account is in `area`, with the same user key
export async function readUsable(area: StorageArea): Promise<Passkey[]> {
	const all = canUsePasskeys() ? await readPasskeys() : [];
	if (all.length === 0) return [];
	const { accounts } = await readRecords(area);
	return all.filter(
		({ accountId, publicKey }) =>
			accounts.get(accountId)?.publicKey === publicKey
	);
}

// Call inside the vault lock, when the accounts go for good
export async function dropPasskeys(
	accountIds: (string | undefined)[]
): Promise<void> {
	const all = await readPasskeys();
	const kept = all.filter(({ accountId }) => !accountIds.includes(accountId));
	if (kept.length < all.length) await passkeysItem.setValue(kept);
}

const TIMEOUT = 120_000;
const random = () => crypto.getRandomValues(new Uint8Array(32));
const extensions = { prf: { eval: { first: PRF_SALT } } };
const listed = (credentialIds: string[]) =>
	credentialIds.map((id) => ({
		type: 'public-key' as const,
		id: fromBase64Url(id),
	}));

export function throwIfGivenUp(signal?: AbortSignal): void {
	if (signal?.aborted) throw new PasskeyError('cancelled');
}

const REASONS = new Map<string, PasskeyError['reason']>([
	// Also when the time is up
	['NotAllowedError', 'cancelled'],
	['AbortError', 'cancelled'],
	['InvalidStateError', 'known'],
]);

// Waits for a person: hold no lock
async function runCeremony(
	ask: () => Promise<Credential | null>,
	signal?: AbortSignal
) {
	throwIfGivenUp(signal);
	const credential = (await ask().catch((error: unknown) => {
		throwIfGivenUp(signal);
		const name = error instanceof DOMException ? error.name : '';
		throw new PasskeyError(REASONS.get(name) ?? 'failed', error);
	})) as PublicKeyCredential | null;
	throwIfGivenUp(signal);
	if (!credential) throw new PasskeyError('failed');
	const { prf } = credential.getClientExtensionResults();
	const first = prf?.results?.first as ArrayBuffer | undefined;
	if (first && first.byteLength !== 32) throw new PasskeyError('noPrf');
	return {
		credentialId: toBase64Url(new Uint8Array(credential.rawId)),
		isEnabled: prf?.enabled === true,
		prf: first && new Uint8Array(first),
	};
}

export interface Answer {
	credentialId: string;
	prf: Bytes;
}

// Chrome refuses a request with more than 64: the first ones count
export async function askPasskey(
	credentialIds: string[],
	signal?: AbortSignal
): Promise<Answer> {
	const allowed = [...new Set(credentialIds)].slice(0, 64);
	const { credentialId, prf } = await runCeremony(
		() =>
			navigator.credentials.get({
				signal,
				publicKey: {
					challenge: random(),
					allowCredentials: listed(allowed),
					userVerification: 'required',
					timeout: TIMEOUT,
					extensions,
				},
			}),
		signal
	);
	if (!prf) throw new PasskeyError('noPrf');
	return { credentialId, prf };
}

// `known`: an authenticator which has one of them makes no other
export async function createPasskey(
	name: string,
	known: string[],
	signal?: AbortSignal
): Promise<Answer> {
	const { credentialId, isEnabled, prf } = await runCeremony(
		() =>
			navigator.credentials.create({
				signal,
				publicKey: {
					// Without an ID it is the one of the extension
					rp: { name: 'WireLock' },
					user: { id: random(), name, displayName: name },
					challenge: random(),
					pubKeyCredParams: [-7, -257].map((alg) => ({
						type: 'public-key',
						alg,
					})),
					authenticatorSelection: {
						residentKey: 'preferred',
						userVerification: 'required',
					},
					excludeCredentials: listed(known),
					timeout: TIMEOUT,
					extensions,
				},
			}),
		signal
	);
	if (!isEnabled) throw new PasskeyError('noPrf');
	// Not every authenticator returns it at once
	return prf ? { credentialId, prf } : askPasskey([credentialId], signal);
}
