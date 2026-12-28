import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { randomId } from '@wirelock/core';
import {
	canUsePasskeys,
	dropPasskeys,
	passkeysItem,
	readPasskeys,
	type Passkey,
} from './passkey';

const passkey = (accountId = 'account'): Passkey => ({
	credentialId: randomId(),
	name: 'Laptop',
	createdAt: 1,
	accountId,
	keyId: 1,
	publicKey: 'key',
	data: `wl1.a256gcm.${'A'.repeat(16)}.${'A'.repeat(64)}`,
});

beforeEach(() => fakeBrowser.reset());
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe('canUsePasskeys', () => {
	it('is for the Chrome build in a browser which has them', () => {
		expect(canUsePasskeys()).toBe(false);
		vi.stubGlobal('PublicKeyCredential', class {});
		expect(canUsePasskeys()).toBe(true);
		// The Firefox build
		vi.stubEnv('CHROME', '');
		expect(canUsePasskeys()).toBeFalsy();
	});
});

describe('the records', () => {
	it('leaves out what is broken and keeps the others', async () => {
		const good = [passkey(), passkey('other')];
		const broken: unknown[] = [
			null,
			'text',
			{},
			...Object.keys(good[0]).map((field) => ({
				...passkey(),
				[field]: null,
			})),
			{ ...passkey(), credentialId: '' },
			{ ...passkey(), credentialId: 'not base64url!' },
			// More than the browser takes, which would refuse the others too
			{ ...passkey(), credentialId: 'A'.repeat(1_368) },
			{ ...passkey(), createdAt: Infinity },
			{ ...passkey(), data: 'wl1.a256gcm.damaged' },
		];
		await passkeysItem.setValue([
			good[0],
			...(broken as Passkey[]),
			good[1],
		]);
		expect(await readPasskeys()).toEqual(good);
	});

	it.each([{}, 'text', 5])('takes %j for no list', async (stored) => {
		await browser.storage.local.set({ passkeys: stored });
		expect(await readPasskeys()).toEqual([]);
	});

	it('drops those of the given accounts only', async () => {
		const [one, two, other] = [passkey('1'), passkey('2'), passkey('3')];
		await passkeysItem.setValue([one, other, two]);
		await dropPasskeys(['1', '2']);
		expect(await passkeysItem.getValue()).toEqual([other]);
	});
});
