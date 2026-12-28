// The user key from before a recovery, once its secret was typed: it opens the private
// vaults here until the server has them sealed to the one of today. Kept only sealed to that.
import { openOldKey, sealOldKey, type UserKey } from '@wirelock/core';
import type { Opened } from '../composables/useAuth';
import { copyAccountId, mineItem, oldKeysItem } from './serverArea';
import { StorageError } from './records';
import { withItemsLock } from './vault';

export interface OldKey {
	keyId: number;
	key: UserKey;
}

export async function readOldKeys({
	accountId,
	userKey,
}: Opened): Promise<OldKey[]> {
	const stored = (await oldKeysItem.getValue()) ?? [];
	const found = await Promise.all(
		stored.map(({ keyId, publicKey, sealed }) =>
			openOldKey(accountId, keyId, publicKey, sealed, userKey).then(
				(key) => [{ keyId, key }],
				// Of another recovery since
				() => []
			)
		)
	);
	return found.flat();
}

export async function keepOldKeys(
	{ accountId, userKey }: Opened,
	keys: OldKey[]
): Promise<void> {
	const added = await Promise.all(
		keys.map(async ({ keyId, key }) => ({
			...{ keyId, publicKey: key.publicKey },
			sealed: await sealOldKey(accountId, keyId, key, userKey),
		}))
	);
	await withItemsLock(async () => {
		// `removeCopy` must not be undone
		if ((await copyAccountId()) !== accountId)
			throw new StorageError('locked');
		const others = ((await oldKeysItem.getValue()) ?? []).filter(
			({ publicKey }) => !added.some((one) => one.publicKey === publicKey)
		);
		await oldKeysItem.setValue([...others, ...added]);
		// From now on only this one counts for its number
		const mine = await mineItem.getValue();
		const news = keys
			.map(({ keyId, key: { publicKey } }) => ({ keyId, publicKey }))
			.filter(({ keyId }) => !mine.some((one) => one.keyId === keyId));
		await mineItem.setValue([...mine, ...news]);
	});
}
