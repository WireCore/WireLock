import { expect, it } from 'vitest';
import { createKeyPair, openOldKey, sealOldKey } from '../src/account.ts';

it('keeps the user key from before a recovery for the one of today only', async () => {
	const [old, now, other] = await Promise.all([
		createKeyPair(),
		createKeyPair(),
		createKeyPair(),
	]);
	const sealed = await sealOldKey('account', 1, old, now);
	const { publicKey } = old;
	const opened = await openOldKey('account', 1, publicKey, sealed, now);
	expect(opened.publicKey).toBe(publicKey);
	for (const call of [
		() => openOldKey('other', 1, publicKey, sealed, now),
		() => openOldKey('account', 2, publicKey, sealed, now),
		() => openOldKey('account', 1, publicKey, sealed, other),
	])
		await expect(call()).rejects.toMatchObject({ code: 'decrypt' });
	await expect(
		openOldKey('account', 1, other.publicKey, sealed, now)
	).rejects.toMatchObject({ code: 'key' });
});
