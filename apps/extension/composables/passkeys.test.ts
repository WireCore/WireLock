// Unlocking with a passkey, with an authenticator of the tests
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
	PRF_SALT,
	randomId,
	toBase64Url,
	type AccountRecord,
} from '@wirelock/core';
import { Authenticator } from '../test/authenticator';
import {
	NEW_PASSWORD,
	PASSWORD,
	bookmark,
	closePages,
	keyOf,
	openPage,
	openVault,
	session,
	state,
	vaultData,
} from '../test/pages';
import { LOGIN, ORIGIN, TestServer, signIn } from '../test/server';
import { keepNull } from '../test/storage';
import { MAX_PASSKEYS, passkeysItem, type Passkey } from '../utils/passkey';
import { offeredItem } from '../utils/serverArea';
import { runSync } from '../utils/syncRunner';
import { withItemsLock, withVaultLock } from '../utils/vault';

let device: Authenticator;
beforeEach(() => {
	fakeBrowser.reset();
	keepNull();
	device = new Authenticator();
});
afterEach(() => {
	closePages();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const stored = () => passkeysItem.getValue();
const idsOf = (passkeys: readonly Passkey[]) =>
	passkeys.map(({ credentialId }) => credentialId);
const reopen = () => {
	closePages();
	return openPage();
};
const locked = { code: 'locked' };

// A vault with a passkey, locked
async function openWithPasskey() {
	const page = await openVault();
	expect(await page.auth.addPasskey(PASSWORD, 'Laptop')).toBe(true);
	return page;
}

// Another account beside the one here
async function addAccount(password: string) {
	const page = await reopen();
	await page.app.completeSetup('local', password, 'Second', true);
	await page.auth.acknowledgeRecoveryKey();
	return page;
}

describe('setting up', () => {
	it('stores a record without anything secret', async () => {
		const { auth } = await openWithPasskey();
		const [passkey, ...others] = await stored();
		expect(others).toEqual([]);
		expect(passkey).toEqual({
			credentialId: [...device.secrets.keys()][0],
			name: 'Laptop',
			createdAt: expect.any(Number),
			accountId: auth.accountId.value,
			keyId: 1,
			publicKey: auth.userKey.value!.publicKey,
			data: expect.stringMatching(/^wl1\.a256gcm\./),
		});
		expect(auth.passkeys.value).toEqual([passkey]);
		// The value came with the credential
		expect(device.get).not.toHaveBeenCalled();
		const all = JSON.stringify([
			await browser.storage.local.get(null),
			await browser.storage.sync.get(null),
			await session(),
		]);
		expect(device.given).toHaveLength(1);
		expect(all).not.toContain(toBase64Url(device.given[0]));
	});

	it('makes one for a verified person, with a value for the fixed salt', async () => {
		await openWithPasskey();
		const { publicKey } = device.create.mock.calls[0][0];
		expect(publicKey).toMatchObject({
			user: { name: 'Laptop' },
			authenticatorSelection: {
				residentKey: 'preferred',
				userVerification: 'required',
			},
			pubKeyCredParams: [{ alg: -7 }, { alg: -257 }],
			timeout: 120_000,
			excludeCredentials: [],
			extensions: { prf: { eval: { first: PRF_SALT } } },
		});
		expect(publicKey.rp).not.toHaveProperty('id');
		expect(publicKey.user.id.byteLength).toBe(32);
	});

	it('asks a verified person for the value of the same salt', async () => {
		const { auth } = await openWithPasskey();
		await auth.lock();
		await auth.unlockWithPasskey();
		const { publicKey } = device.get.mock.calls[0][0];
		expect(publicKey).toMatchObject({
			userVerification: 'required',
			timeout: 120_000,
			extensions: { prf: { eval: { first: PRF_SALT } } },
		});
		expect(publicKey).not.toHaveProperty('rpId');
	});

	it.each([0, 31, 33])('takes no value of %i bytes', async (length) => {
		const { auth } = await openVault();
		device.length = length;
		await expect(auth.addPasskey(PASSWORD, 'Key')).rejects.toMatchObject({
			reason: 'noPrf',
		});
		expect(await stored()).toEqual([]);
	});

	it('makes no credential with a wrong password', async () => {
		const { auth } = await openVault();
		expect(await auth.addPasskey('wrong', 'Laptop')).toBe(false);
		expect(device.create).not.toHaveBeenCalled();
		expect(await stored()).toEqual([]);
	});

	it('refuses an authenticator without PRF', async () => {
		const { auth } = await openVault();
		device.hasPrf = false;
		await expect(auth.addPasskey(PASSWORD, 'Key')).rejects.toMatchObject({
			reason: 'noPrf',
		});
		expect(device.get).not.toHaveBeenCalled();
		expect(await stored()).toEqual([]);
	});

	it('asks once more if the value does not come at once', async () => {
		const { auth } = await openVault();
		device.isPrompt = false;
		expect(await auth.addPasskey(PASSWORD, 'Key')).toBe(true);
		expect(device.get).toHaveBeenCalledOnce();
		await auth.lock();
		expect(await auth.unlockWithPasskey()).toBe(true);
	});

	it.each([
		['NotAllowedError', 'cancelled'],
		['AbortError', 'cancelled'],
		['SecurityError', 'failed'],
	])('stores nothing after a %s', async (name, reason) => {
		const { auth } = await openVault();
		device.during = () => {
			throw new DOMException('text', name);
		};
		await expect(auth.addPasskey(PASSWORD, 'Key')).rejects.toMatchObject({
			reason,
		});
		expect(await stored()).toEqual([]);
	});

	it('stores only what has opened once', async () => {
		const { auth } = await openVault();
		const decrypt = vi.spyOn(crypto.subtle, 'decrypt');
		// From the answer on
		device.during = () => decrypt.mockRejectedValue(new Error('broken'));
		await expect(auth.addPasskey(PASSWORD, 'Key')).rejects.toMatchObject({
			reason: 'failed',
		});
		expect(await stored()).toEqual([]);
	});

	it('holds no lock while the person is asked', async () => {
		const { auth } = await openVault();
		device.during = () =>
			withVaultLock(() => withItemsLock(async () => undefined));
		expect(await auth.addPasskey(PASSWORD, 'Key')).toBe(true);
		await auth.lock();
		expect(await auth.unlockWithPasskey()).toBe(true);
	});

	it('stores nothing if the page was locked meanwhile', async () => {
		const { auth } = await openVault();
		device.during = () => auth.lock();
		await expect(auth.addPasskey(PASSWORD, 'Key')).rejects.toMatchObject(
			locked
		);
		expect(await stored()).toEqual([]);
	});

	it('stores nothing if another account was opened meanwhile', async () => {
		await openVault();
		await addAccount(NEW_PASSWORD);
		const { auth } = await reopen();
		await auth.unlock(PASSWORD);
		device.during = async () => {
			await auth.lock();
			await auth.unlock(NEW_PASSWORD);
		};
		await expect(auth.addPasskey(PASSWORD, 'Key')).rejects.toMatchObject(
			locked
		);
		expect(await stored()).toEqual([]);
	});

	it('keeps what another page has stored meanwhile', async () => {
		const { auth } = await openWithPasskey();
		const [first] = await stored();
		const other = { ...first, credentialId: randomId() };
		device.secrets.clear();
		device.during = () => passkeysItem.setValue([first, other]);
		await auth.addPasskey(PASSWORD, 'Key');
		expect(await stored()).toEqual([first, other, expect.anything()]);
	});

	it('names those of the account to the authenticator, at most ten', async () => {
		const { auth } = await openWithPasskey();
		const [first] = await stored();
		// It is on this authenticator
		await expect(auth.addPasskey(PASSWORD, 'Key')).rejects.toMatchObject({
			reason: 'known',
		});
		const many = Array.from({ length: MAX_PASSKEYS }, () => ({
			...first,
			credentialId: randomId(),
		}));
		await passkeysItem.setValue(many);
		device.create.mockClear();
		await expect(auth.addPasskey(PASSWORD, 'Key')).rejects.toMatchObject({
			reason: 'full',
		});
		expect(device.create).not.toHaveBeenCalled();
		// Another page was faster
		await passkeysItem.setValue(many.slice(1));
		device.during = () => passkeysItem.setValue(many);
		await expect(auth.addPasskey(PASSWORD, 'Key')).rejects.toMatchObject({
			reason: 'full',
		});
		expect(await stored()).toEqual(many);
	});

	it('drops those of the user key before a recovery', async () => {
		const { auth } = await openWithPasskey();
		const [passkey] = await stored();
		const old = { ...passkey, credentialId: randomId(), keyId: 0 };
		const stranger = { ...old, accountId: 'other' };
		await passkeysItem.setValue([
			{ ...old, publicKey: 'before' },
			stranger,
			passkey,
		]);
		await auth.removePasskey(passkey.credentialId);
		expect(await stored()).toEqual([stranger]);
	});
});

describe('unlocking', () => {
	it('works beside the password, like the password', async () => {
		const page = await openWithPasskey();
		await page.add();
		await page.auth.setSessionTimeout(5);
		await page.app.lock();
		const { auth, list } = await reopen();
		await browser.storage.local.remove('accountId');
		expect(auth.userKey.value).toBeNull();
		expect(await auth.unlockWithPasskey()).toBe(true);
		expect(await list()).toEqual([bookmark()]);
		expect(auth.enteredHere.value).toBe(true);
		expect(await session()).toHaveProperty(
			'session:accountId',
			auth.accountId.value
		);
		expect(await browser.alarms.getAll()).toHaveLength(1);
		expect(await browser.storage.local.get('accountId')).toEqual({
			accountId: auth.accountId.value,
		});

		await auth.lock();
		expect(await auth.unlock(PASSWORD)).toBe(true);
		// A new password leaves it alone
		expect(await auth.changePassword(PASSWORD, NEW_PASSWORD)).toBe(true);
		await auth.lock();
		expect(await auth.unlockWithPasskey()).toBe(true);
		await auth.lock();
		expect(await auth.unlock(NEW_PASSWORD)).toBe(true);
	});

	it('opens the account of the passkey which has answered', async () => {
		const first = (await openWithPasskey()).auth.accountId.value;
		const page = await addAccount(NEW_PASSWORD);
		const second = page.auth.accountId.value;
		// The same authenticator: it knows only the other account
		await page.auth.addPasskey(NEW_PASSWORD, 'Laptop');
		const ids = idsOf(await stored());
		expect(idsOf(page.auth.passkeys.value)).toEqual([ids[1]]);

		await page.auth.lock();
		expect(idsOf(page.auth.passkeys.value)).toEqual(ids);
		for (const [i, accountId] of [first, second].entries()) {
			device.choose = (allowed) => {
				expect(allowed.toSorted()).toEqual(ids.toSorted());
				return ids[i];
			};
			expect(await page.auth.unlockWithPasskey()).toBe(true);
			expect(page.auth.accountId.value).toBe(accountId);
			await page.auth.lock();
		}
	});

	it('asks nobody without a usable record', async () => {
		const { auth } = await openVault();
		await auth.lock();
		expect(await auth.unlockWithPasskey()).toBe(false);
		expect(device.get).not.toHaveBeenCalled();
	});

	it('says that it was cancelled, and stays locked', async () => {
		const { auth } = await openWithPasskey();
		await auth.lock();
		device.choose = () => undefined;
		await expect(auth.unlockWithPasskey()).rejects.toMatchObject({
			reason: 'cancelled',
		});
		expect(auth.userKey.value).toBeNull();
		expect(await auth.unlock(PASSWORD)).toBe(true);
	});

	it('opens nothing with a changed record, and the others still open', async () => {
		const { auth } = await openWithPasskey();
		const own = auth.accountId.value!;
		const [good] = await stored();
		const other = (await addAccount(NEW_PASSWORD)).auth;
		const swapped = {
			accountId: other.accountId.value!,
			publicKey: other.userKey.value!.publicKey,
		};
		const { auth: page } = await reopen();
		await page.lock();
		const { data } = good;
		const changed: Passkey[] = [
			{ ...good, ...swapped },
			{ ...good, publicKey: swapped.publicKey },
			{ ...good, accountId: swapped.accountId },
			{ ...good, keyId: 2 },
			{ ...good, data: data.slice(0, -4) + 'AAAA' },
		];
		for (const record of changed) {
			await passkeysItem.setValue([record]);
			expect(await page.unlockWithPasskey()).toBe(false);
			expect(await session()).toEqual({});
			// With the same ID in front of it
			await passkeysItem.setValue([record, null as never, good]);
			expect(await page.unlockWithPasskey()).toBe(true);
			expect(page.accountId.value).toBe(own);
			await page.lock();
		}
	});

	it('names at most 64 to the browser, each once, those of the last account first', async () => {
		const { auth } = await openWithPasskey();
		const [own] = await stored();
		const { auth: other } = await addAccount(NEW_PASSWORD);
		const theirs = Array.from({ length: 70 }, () => ({
			...own,
			accountId: other.accountId.value!,
			publicKey: other.userKey.value!.publicKey,
			credentialId: randomId(),
		}));
		await other.lock();
		await auth.lock();
		await passkeysItem.setValue([...theirs, own, own]);
		await browser.storage.local.set({ accountId: own.accountId });
		expect(await other.unlockWithPasskey()).toBe(true);
		const { allowCredentials } = device.get.mock.calls[0][0].publicKey;
		expect(
			allowCredentials!.map(({ id }) => toBase64Url(id as Uint8Array))
		).toEqual([own.credentialId, ...idsOf(theirs).slice(0, 63)]);
	});

	it.each([PASSWORD, NEW_PASSWORD])(
		'changes nothing if the page was unlocked meanwhile with %j',
		async (password) => {
			await openWithPasskey();
			await addAccount(NEW_PASSWORD);
			const { auth } = await reopen();
			await auth.lock();
			let before: unknown;
			device.during = async () => {
				await auth.unlock(password);
				before = [auth.accountId.value, await session()];
			};
			expect(await auth.unlockWithPasskey()).toBe(false);
			expect(before).toEqual([expect.any(String), expect.anything()]);
			expect([auth.accountId.value, await session()]).toEqual(before);
		}
	);

	it('opens nothing with the ID of another passkey of the same person', async () => {
		const { auth } = await openWithPasskey();
		const [[id, secret]] = device.secrets;
		device.secrets.clear();
		// Both give the same value, so only the ID in the record tells them apart
		device.isPrompt = false;
		device.during = () => {
			for (const key of device.secrets.keys())
				device.secrets.set(key, secret);
		};
		expect(await auth.addPasskey(PASSWORD, 'Key')).toBe(true);
		device.secrets.set(id, secret);
		expect(device.given[1]).toEqual(device.given[0]);
		const [one, two] = await stored();
		await auth.lock();
		await passkeysItem.setValue([
			{ ...one, credentialId: two.credentialId },
			{ ...two, credentialId: one.credentialId },
		]);
		for (const { credentialId } of [one, two]) {
			device.choose = () => credentialId;
			expect(await auth.unlockWithPasskey()).toBe(false);
		}
		expect(await session()).toEqual({});
	});

	it('opens nothing without an answer of the device, whatever is stored', async () => {
		const { auth } = await openWithPasskey();
		const [good] = await stored();
		const other = (await addAccount(NEW_PASSWORD)).auth;
		const foreign = {
			accountId: other.accountId.value!,
			publicKey: other.userKey.value!.publicKey,
		};
		await other.lock();
		await auth.lock();
		device.choose = () => undefined;
		device.get.mockClear();
		// Nobody is even asked for these
		for (const value of [
			{},
			[null, 'text'],
			[{ ...good, data: 'damaged' }],
			[{ ...good, accountId: randomId() }],
			[{ ...good, publicKey: foreign.publicKey }],
		]) {
			await browser.storage.local.set({ passkeys: value });
			expect(await auth.unlockWithPasskey()).toBe(false);
			expect(auth.userKey.value).toBeNull();
			expect(await session()).toEqual({});
		}
		expect(device.get).not.toHaveBeenCalled();
		for (const record of [
			good,
			{ ...good, ...foreign },
			{ ...good, credentialId: randomId() },
			{ ...good, name: '', createdAt: 0, keyId: 0 },
		]) {
			await passkeysItem.setValue([record]);
			await expect(auth.unlockWithPasskey()).rejects.toMatchObject({
				reason: 'cancelled',
			});
			expect(auth.userKey.value).toBeNull();
			expect(await session()).toEqual({});
		}
	});

	it('opens nothing with another value of the authenticator', async () => {
		const { auth } = await openWithPasskey();
		await auth.lock();
		const [id] = device.secrets.keys();
		device.secrets.set(id, new Uint8Array(32));
		expect(await auth.unlockWithPasskey()).toBe(false);
		expect(await session()).toEqual({});
	});

	it('looks again once the passkey has answered', async () => {
		const { auth } = await openWithPasskey();
		await auth.lock();
		const records = await stored();
		device.during = () => passkeysItem.setValue([]);
		expect(await auth.unlockWithPasskey()).toBe(false);
		await passkeysItem.setValue(records);
		const key = await keyOf('local', 'wl1:account:');
		device.during = () => browser.storage.local.remove(key);
		expect(await auth.unlockWithPasskey()).toBe(false);
		expect(await session()).toEqual({});
	});

	it('counts again once the account with its key is back', async () => {
		const page = await openWithPasskey();
		const data = await vaultData('local');
		const key = await keyOf('local', 'wl1:account:');
		const record = data[key] as AccountRecord;
		await page.app.lock();
		// After a recovery, for example
		await browser.storage.local.set({
			[key]: { ...record, keyId: 2, publicKey: 'new' },
		});
		await vi.waitFor(() => expect(page.auth.passkeys.value).toEqual([]));
		expect(await page.auth.unlockWithPasskey()).toBe(false);
		expect(await stored()).toHaveLength(1);
		await browser.storage.local.set({ [key]: record });
		await vi.waitFor(() =>
			expect(page.auth.passkeys.value).toHaveLength(1)
		);
		expect(await page.auth.unlockWithPasskey()).toBe(true);
	});
});

describe('giving up', () => {
	const cancelled = { reason: 'cancelled' };
	// Holds the vault lock from the answer until `release`, which waits for the page
	const holdVault = () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const before = device.given.length;
		device.during = () =>
			new Promise<void>((held) => {
				void withVaultLock(() => (held(), promise));
			});
		return async () => {
			await vi.waitFor(async () => {
				expect(device.given).toHaveLength(before + 1);
				const { pending } = await navigator.locks.query();
				expect(pending).toMatchObject([{ name: 'wirelock-vault' }]);
			});
			return resolve;
		};
	};

	it('before the prompt asks nobody', async () => {
		const { auth } = await openWithPasskey();
		device.create.mockClear();
		const signal = AbortSignal.abort();
		await expect(
			auth.addPasskey(PASSWORD, 'Key', signal)
		).rejects.toMatchObject(cancelled);
		await auth.lock();
		await expect(auth.unlockWithPasskey(signal)).rejects.toMatchObject(
			cancelled
		);
		expect(device.create).not.toHaveBeenCalled();
		expect(device.get).not.toHaveBeenCalled();
	});

	it('during the prompt ends it, whatever the reason is', async () => {
		const { auth } = await openWithPasskey();
		const before = await stored();
		device.secrets.clear();
		for (const run of [
			(signal: AbortSignal) => auth.addPasskey(PASSWORD, 'Key', signal),
			async (signal: AbortSignal) => {
				await auth.lock();
				return auth.unlockWithPasskey(signal);
			},
		]) {
			const controller = new AbortController();
			device.during = () => {
				controller.abort(new Error('closed'));
				return new Promise(() => {});
			};
			await expect(run(controller.signal)).rejects.toMatchObject(
				cancelled
			);
		}
		expect(await stored()).toEqual(before);
		expect(await session()).toEqual({});
	});

	it('after the answer stores nothing', async () => {
		const { auth } = await openVault();
		const controller = new AbortController();
		const waiting = holdVault();
		const adding = auth.addPasskey(PASSWORD, 'Key', controller.signal);
		const release = await waiting();
		controller.abort();
		release();
		await expect(adding).rejects.toMatchObject(cancelled);
		expect(device.given).toHaveLength(1);
		expect(await stored()).toEqual([]);
	});

	it('after the answer opens nothing', async () => {
		const { auth } = await openWithPasskey();
		await auth.lock();
		const controller = new AbortController();
		const waiting = holdVault();
		const unlocking = auth.unlockWithPasskey(controller.signal);
		const release = await waiting();
		controller.abort();
		release();
		await expect(unlocking).rejects.toMatchObject(cancelled);
		expect(auth.userKey.value).toBeNull();
		expect(await session()).toEqual({});
	});
});

describe('the list', () => {
	it('is there after opening a page, and follows the other pages', async () => {
		await openWithPasskey();
		const [first, second] = [await openPage(), await openPage()];
		expect(first.auth.passkeys.value).toHaveLength(1);
		await second.auth.removePasskey(idsOf(await stored())[0]);
		expect(second.auth.passkeys.value).toEqual([]);
		await vi.waitFor(() => expect(first.auth.passkeys.value).toEqual([]));
	});

	it('changes only while the page is unlocked', async () => {
		const { auth } = await openWithPasskey();
		await auth.lock();
		const [id] = idsOf(await stored());
		await expect(auth.removePasskey(id)).rejects.toMatchObject(locked);
		await expect(auth.addPasskey(PASSWORD, 'Key')).rejects.toMatchObject(
			locked
		);
		expect(device.create).toHaveBeenCalledOnce();
		expect(await stored()).toHaveLength(1);
	});

	it('is empty in the Firefox build, and nothing asks', async () => {
		await openWithPasskey();
		vi.stubEnv('CHROME', '');
		device.create.mockClear();
		const { auth } = await reopen();
		expect(auth.passkeys.value).toEqual([]);
		await expect(auth.addPasskey(PASSWORD, 'Key')).rejects.toMatchObject({
			reason: 'failed',
		});
		await auth.lock();
		expect(await auth.unlockWithPasskey()).toBe(false);
		expect(device.create).not.toHaveBeenCalled();
		expect(device.get).not.toHaveBeenCalled();
	});
});

describe('when the account goes', () => {
	const STRANGER = { accountId: 'other', publicKey: 'other' };
	const addStranger = async () => {
		const all = await stored();
		const stranger = { ...all[0], ...STRANGER };
		await passkeysItem.setValue([...all, stranger]);
		return stranger;
	};

	it('a reset drops those of the open account', async () => {
		const { auth } = await openWithPasskey();
		const stranger = await addStranger();
		await auth.resetVault();
		expect(await stored()).toEqual([stranger]);
	});

	it('a reset while locked drops those of every account here', async () => {
		await openWithPasskey();
		const { auth } = await addAccount(NEW_PASSWORD);
		await auth.addPasskey(NEW_PASSWORD, 'Laptop');
		const stranger = await addStranger();
		await auth.lock();
		await auth.resetVault();
		expect(await stored()).toEqual([stranger]);
	});

	it('a move keeps them', async () => {
		const { auth, move } = await openWithPasskey();
		const before = await stored();
		await move.changeMethod('browsercloud');
		expect(await stored()).toEqual(before);
		await auth.lock();
		expect(await auth.unlockWithPasskey()).toBe(true);
	});

	it('deleting a vault which is not in use drops those of it', async () => {
		await openWithPasskey();
		const [own] = await stored();
		const data = await vaultData('local');
		const { move } = await addAccount(NEW_PASSWORD);
		const stranger = await addStranger();
		const there = { ...own, accountId: 'there' };
		await passkeysItem.setValue([own, there, stranger]);
		// The first account lies in both places
		await browser.storage.sync.set({
			...data,
			'wl1:account:there': data[`wl1:account:${own.accountId}`],
		});
		await move.deleteVaultAt('browsercloud', false);
		expect(await browser.storage.sync.get(null)).toEqual({});
		expect(await stored()).toEqual([own, stranger]);
	});

	it('deleting a copy of the open account keeps them', async () => {
		const { move } = await openWithPasskey();
		// Of an account which stays there
		await addStranger();
		const before = await stored();
		const other = { 'wl1:account:other': { keyId: 1, publicKey: 'other' } };
		await browser.storage.sync.set({
			...(await vaultData('local')),
			...other,
		});
		await move.deleteVaultAt('browsercloud', true);
		expect(await browser.storage.sync.get(null)).toEqual(other);
		expect(await stored()).toEqual(before);
	});

	describe('from the server', () => {
		let server: TestServer;
		const openThere = async () => {
			server = new TestServer();
			await signIn(server);
			const page = await openVault('server');
			await page.auth.addPasskey(PASSWORD, 'Laptop');
			return { page, stranger: await addStranger() };
		};

		it('the server never hears of them', async () => {
			const { page } = await openThere();
			await page.auth.lock();
			expect(await page.auth.unlockWithPasskey()).toBe(true);
			await runSync();
			const [{ credentialId, data }] = await stored();
			const sent = JSON.stringify(server.calls);
			expect(sent).not.toContain(credentialId);
			expect(sent).not.toContain(data);
		});

		it('a reset drops those of its account', async () => {
			const { page, stranger } = await openThere();
			await page.auth.resetVault({
				origin: ORIGIN,
				password: LOGIN.password,
			});
			expect(await stored()).toEqual([stranger]);
		});

		it('so does one on another device', async () => {
			const { page, stranger } = await openThere();
			server.data.data.resets.add(page.auth.accountId.value!);
			await runSync();
			expect(await stored()).toEqual([stranger]);
		});

		it('signing out drops those of its account', async () => {
			const { stranger } = await openThere();
			const { useServer } = await import('./useServer');
			await useServer().signOut();
			expect(await stored()).toEqual([stranger]);
		});

		it('signing out keeps those of a vault which lies here', async () => {
			const { page } = await openThere();
			const all = await browser.storage.local.get(null);
			// A move which is not finished: the copy is there, but not in use
			const key = `wl1:account:${page.auth.accountId.value!}`;
			await browser.storage.local.set({
				savingMethod: 'local',
				[key]: Reflect.get(all, `srv:${key}`),
			});
			const before = await stored();
			const { useServer } = await import('./useServer');
			await useServer().signOut();
			expect(await stored()).toEqual(before);
		});

		it('opens the account here, not one which the server offers', async () => {
			const { page } = await openThere();
			const { record, ...rest } = server.data.data.keys!;
			await page.auth.lock();
			const offered = { ...rest, record: { ...record, keyId: 2 } };
			await offeredItem.setValue(offered);
			const digest = vi.spyOn(crypto.subtle, 'digest');
			expect(await page.auth.unlockWithPasskey()).toBe(true);
			// No secret was tried on it, and it still waits for one
			expect(digest).not.toHaveBeenCalled();
			expect(await offeredItem.getValue()).toEqual(offered);
			await state(page, 'open');
		});

		it('leaves the wraps before a change from outside for the password', async () => {
			const { page } = await openThere();
			const id = page.auth.accountId.value!;
			const before = `srv:before:${id}`;
			const record = server.data.data.keys!.record;
			await browser.storage.local.set({ [before]: record });
			await page.auth.lock();
			expect(await page.auth.unlockWithPasskey()).toBe(true);
			expect(await browser.storage.local.get(before)).toEqual({
				[before]: record,
			});
		});
	});
});
