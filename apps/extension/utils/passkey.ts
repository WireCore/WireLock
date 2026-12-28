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
		readonly reason: 'cancelled' | 'noPrf' | 'failed',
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

// Waits for a person: hold no lock
async function runCeremony(ask: () => Promise<Credential | null>) {
	const credential = (await ask().catch((error: unknown) => {
		// Also when the time is up
		const isCancelled =
			error instanceof DOMException &&
			['NotAllowedError', 'AbortError'].includes(error.name);
		throw new PasskeyError(isCancelled ? 'cancelled' : 'failed', error);
	})) as PublicKeyCredential | null;
	if (!credential) throw new PasskeyError('failed');
	const { prf } = credential.getClientExtensionResults();
	const first = prf?.results?.first as ArrayBuffer | undefined;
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

export async function askPasskey(credentialIds: string[]): Promise<Answer> {
	const { credentialId, prf } = await runCeremony(() =>
		navigator.credentials.get({
			publicKey: {
				challenge: random(),
				allowCredentials: listed(credentialIds),
				userVerification: 'required',
				timeout: TIMEOUT,
				extensions,
			},
		})
	);
	if (!prf) throw new PasskeyError('noPrf');
	return { credentialId, prf };
}

// `known`: an authenticator which has one of them makes no other
export async function createPasskey(
	name: string,
	known: string[]
): Promise<Answer> {
	const { credentialId, isEnabled, prf } = await runCeremony(() =>
		navigator.credentials.create({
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
		})
	);
	if (!isEnabled) throw new PasskeyError('noPrf');
	// Not every authenticator returns it at once
	return prf ? { credentialId, prf } : askPasskey([credentialId]);
}
