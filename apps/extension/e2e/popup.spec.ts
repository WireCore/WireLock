import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchExtension, openPopup } from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const PASSWORD = 'correct horse battery';

let userDataDir: string;
let context: BrowserContext;
let popup: Page;

async function start() {
	const extension = await launchExtension(userDataDir);
	context = extension.context;
	popup = await openPopup(context, extension.extensionId);
}

test.beforeEach(async () => {
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	await start();
});

test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
});

// A new local vault with the bookmark `Example`.
async function createVaultWithBookmark() {
	await popup.getByRole('button', { name: /Lokal/ }).click();
	await popup.getByPlaceholder('Neues Passwort').fill(PASSWORD);
	await popup.getByPlaceholder('Passwort bestätigen').fill(PASSWORD);
	await popup.getByRole('button', { name: 'Passwort festlegen' }).click();
	await popup.getByLabel('Ich habe den Schlüssel sicher aufbewahrt.').check();
	await popup.getByRole('button', { name: 'Weiter' }).click();

	// The add button has only an icon: it is the other direct child of the
	// header, next to the group with the lock button.
	await popup
		.getByTitle('Tresor sperren')
		.locator('xpath=../following-sibling::div/button')
		.click();
	await popup.getByRole('button', { name: 'Andere URL' }).click();
	await popup.getByPlaceholder('Titel (optional)').fill('Example');
	await popup.getByPlaceholder('https://…').fill('https://example.com');
	await popup.getByRole('button', { name: 'Hinzufügen' }).click();
	await expect(bookmark()).toBeVisible();
}

function bookmark() {
	return popup.getByRole('button', { name: 'Example', exact: true });
}

async function unlock(password: string) {
	await popup.getByPlaceholder('Masterpasswort').fill(password);
	await popup.getByRole('button', { name: 'Entsperren' }).click();
}

function sessionStorage() {
	return popup.evaluate(() => chrome.storage.session.get(null));
}

test('creates a local vault, adds a bookmark and finds it after a browser restart', async () => {
	await createVaultWithBookmark();

	await context.close();
	await start();
	await unlock(PASSWORD);

	await expect(bookmark()).toBeVisible();
});

test('rejects a wrong password', async () => {
	await createVaultWithBookmark();
	await popup.getByTitle('Tresor sperren').click();

	await unlock('wrong password');

	await expect(popup.getByText('Falsches Passwort')).toBeVisible();
	await expect(bookmark()).toBeHidden();
});

test('locking removes the key from the session storage', async () => {
	await createVaultWithBookmark();
	// The settings button has only an icon: it precedes the lock button.
	await popup
		.getByTitle('Tresor sperren')
		.locator('xpath=preceding-sibling::button')
		.click();
	const timeout = popup.getByRole('spinbutton', {
		name: /Entsperrt bleiben/,
	});
	await timeout.fill('5');
	await timeout.press('Enter');
	await expect
		.poll(sessionStorage)
		.toHaveProperty(['session:vaultKey'], expect.any(String));
	// Back to the list: the arrow is the button next to the heading.
	await popup
		.getByText('Einstellungen', { exact: true })
		.locator('xpath=preceding-sibling::button')
		.click();

	await popup.getByTitle('Tresor sperren').click();

	await expect.poll(sessionStorage).toEqual({});
});

test('stores no plain text', async () => {
	await createVaultWithBookmark();

	const stored = await popup.evaluate(() => chrome.storage.local.get(null));

	// The bookmark is there, but encrypted.
	expect(stored['items:index']).toHaveLength(1);
	expect(JSON.stringify(stored)).not.toContain('Example');
	expect(JSON.stringify(stored)).not.toContain('https://example.com');
});
