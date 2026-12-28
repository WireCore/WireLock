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
	// As in `mineItem`
	seen?: string[];
}

// Of one which `mineItem` does not know nothing was shown
export function seenIn(
	mine: { publicKey: string; seen?: string[] }[],
	publicKey: string
): string[] | undefined {
	const found = mine.find((one) => one.publicKey === publicKey);
	return found ? found.seen : [];
}

export async function readOldKeys({
	accountId,
	userKey,
}: Opened): Promise<OldKey[]> {
	const stored = (await oldKeysItem.getValue()) ?? [];
	const mine = await mineItem.getValue();
	const found = await Promise.all(
		stored.map(({ keyId, publicKey, sealed }) =>
			openOldKey(accountId, keyId, publicKey, sealed, userKey).then(
				(key) => [{ keyId, key, seen: seenIn(mine, publicKey) }],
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
		// From now on only this one counts for its number, so it comes first. One which was in use here stays
		// without `seen`.
		const mine = await mineItem.getValue();
		const news = keys
			.map(({ keyId, key: { publicKey }, seen }) => ({
				...{ keyId, publicKey, seen },
			}))
			.filter(({ seen }) => seen);
		const rest = mine.filter(
			(one) => !news.some(({ keyId }) => keyId === one.keyId)
		);
		await mineItem.setValue([...rest, ...news]);
		const others = ((await oldKeysItem.getValue()) ?? []).filter(
			({ publicKey }) => !added.some((one) => one.publicKey === publicKey)
		);
		await oldKeysItem.setValue([...others, ...added]);
	});
}
