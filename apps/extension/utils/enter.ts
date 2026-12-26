// The end of every sign-in, by password or through WireCloud
import { storage } from 'wxt/utils/storage';
import { StorageError } from './records';
import { report } from './report';
import { endToken, readKeys, updateLogin, type Login } from './server';
import { copyAccountId } from './serverArea';
import { askForSync, ownerOf, updateStatus, withSyncLock } from './syncRunner';

// The user goes on without the login: until the next one, or until the browser
// is closed
export const withoutLogin = storage.defineItem<boolean>(
	'session:srv:withoutLogin',
	{ fallback: false }
);

// Takes the new session, or ends it if the copy here is of another account.
// `check` throws if it must not take the place of `now` either. `isMine`: the
// account there is surely the one of the copy.
export async function enter(
	login: Login & { token: string },
	check: (now: Login, isMine: boolean) => Promise<void> = async () => {}
): Promise<void> {
	const { origin, token } = login;
	let old: string | null = null;
	let isMine = false;
	// A sync must not fetch a copy between the check and the change
	await withSyncLock(async () => {
		try {
			const mine = await copyAccountId();
			const keys = mine && (await readKeys(login));
			if (keys && keys.accountId !== mine)
				throw new StorageError('otherAccount');
			isMine = !!keys;
			await updateLogin(async (now) => {
				// Another window has connected elsewhere
				if (now?.origin !== origin) throw new Error('Not connected');
				await check(now, isMine);
				old = now.token;
				return login;
			});
		} catch (error) {
			await endToken(origin, token).catch(report);
			throw error;
		}
	});
	await withoutLogin.removeValue();
	// Nobody waits for it, and the server forgets the session after 30 days
	if (old) void endToken(origin, old).catch(report);
	// What failed before counts no more
	await updateStatus(({ owner, toConfirm, lostVaults, keys, stopped }) => ({
		// An address of WireCloud can go to another person: it does not tell whose
		// the copy is
		owner: !login.cloud ? owner : isMine ? ownerOf(login) : undefined,
		stopped,
		toConfirm,
		lostVaults,
		// Until the next sync has an answer, which may never come. The account
		// is the right one, as just checked.
		keys: keys === 'other' ? undefined : keys,
	}));
	await askForSync(true);
}
