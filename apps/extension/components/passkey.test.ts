// What the browser builds show of passkeys, rendered without a browser
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { createSSRApp, type Component } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createI18n } from 'vue-i18n';
import en from '../locales/en.json';
import { Authenticator } from '../test/authenticator';
import { PASSWORD, closePages, openPage, openVault } from '../test/pages';
import { keepNull } from '../test/storage';

beforeEach(() => {
	fakeBrowser.reset();
	keepNull();
	new Authenticator();
});
afterEach(() => {
	closePages();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function render(view: Component, props = {}) {
	const i18n = createI18n({
		legacy: false,
		locale: 'en',
		messages: { en },
	});
	return renderToString(createSSRApp(view, props).use(i18n));
}
const settings = async () =>
	render(
		(await import('./page/settings/UnlockSection.vue'))
			.default as Component,
		{ savingMethod: 'local' }
	);
const lockScreen = async () =>
	render((await import('./PasskeyUnlock.vue')).default as Component);

// With a record which another build could have left
async function withPasskey() {
	const { auth } = await openVault();
	expect(await auth.addPasskey(PASSWORD, 'Laptop')).toBe(true);
	closePages();
}

// The first one loads the views
const SLOW = 20_000;

describe('the Chrome build', { timeout: SLOW }, () => {
	it('has a row in the settings, and offers a passkey while locked', async () => {
		await withPasskey();
		const { auth } = await openPage();
		expect(await settings()).toContain(en.passkey.rowText);
		await auth.lock();
		expect(await lockScreen()).toContain(en.passkey.unlock);
	});

	it('offers none on the lock screen without a record', async () => {
		const { auth } = await openVault();
		await auth.lock();
		expect(await lockScreen()).not.toContain(en.passkey.unlock);
	});
});

it(
	'the Firefox build shows nothing of passkeys',
	{ timeout: SLOW },
	async () => {
		await withPasskey();
		vi.stubEnv('CHROME', '');
		const { auth } = await openPage();
		const shown = await settings();
		expect(shown).toContain(en.settings.passwordText);
		expect(shown).not.toMatch(/passkey/i);
		await auth.lock();
		expect(await lockScreen()).not.toMatch(/passkey/i);
	}
);
