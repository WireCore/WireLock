import { vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';

// Argon2id is slow on purpose; packages/core and the browser tests run it
vi.mock('hash-wasm', () => ({
	argon2id: async ({
		password,
		salt,
	}: Record<'password' | 'salt', Uint8Array>) =>
		new Uint8Array(
			await crypto.subtle.digest(
				'SHA-256',
				new Uint8Array([...password, ...salt])
			)
		),
}));

// The fake one only throws; without it the code counts by itself
Object.assign(fakeBrowser.storage.sync, { getBytesInUse: undefined });

// The background uses these; the fake ones only throw
const noEvent = { addListener: () => {} };
Object.assign(fakeBrowser.contextMenus, {
	create: () => {},
	removeAll: async () => {},
	onClicked: { ...noEvent },
});
Object.assign(fakeBrowser.permissions, {
	contains: async () => true,
	remove: async () => true,
});
Object.assign(fakeBrowser.commands, { onCommand: { ...noEvent } });
// Workers have it, Node does not
Object.assign(globalThis, { addEventListener: () => {} });
