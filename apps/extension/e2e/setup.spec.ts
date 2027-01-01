import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	PASSWORD,
	createVault,
	launchExtension,
	openApp,
	openPopup,
	readRecoveryKey,
	setUpVault,
	startSetup,
} from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const NEW_PASSWORD = 'staple battery horse';
const ONLY_THIS_KEY = 'Dieser Key ersetzt jeden früheren.';

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let page: Page;

async function start(locale?: 'en-US') {
	const extension = await launchExtension(userDataDir, locale);
	context = extension.context;
	extensionId = extension.extensionId;
}

test.beforeEach(async () => {
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	await start();
	page = await openApp(context, extensionId);
});

test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
});

const stored = (area: 'local' | 'sync' | 'session') =>
	// eslint-disable-next-line security/detect-object-injection -- one of the three names above
	page.evaluate((name) => chrome.storage[name].get(null), area);

const vaultKeys = async () =>
	Object.keys(await stored('local')).filter((key) => key.startsWith('wl1:'));

const button = (name: string) => page.getByRole('button', { name });
const field = (label: string) => page.getByLabel(label, { exact: true });
const text = (value: string) => page.getByText(value, { exact: true });

async function lock() {
	await page.getByRole('button', { name: 'Sperren', exact: true }).click();
	await expect(text('WireLock ist gesperrt')).toBeVisible();
}

async function unlock(password: string) {
	await field('Master-Passwort').fill(password);
	await button('Entsperren').click();
}

async function recover(key: string) {
	await field('Recovery-Key').fill(key);
	await field('Neues Master-Passwort').fill(NEW_PASSWORD);
	await field('Wiederholen').fill(NEW_PASSWORD);
	await button('Entsperren und ändern').click();
}

test('sets up a local vault in three steps', async () => {
	await expect(page.getByRole('radio', { checked: true })).toHaveCount(0);
	await expect(button('Weiter')).toBeDisabled();
	await startSetup(page);
	await page
		.getByRole('radio', { name: 'Nur in diesem Browser' })
		.check({ force: true });
	await button('Weiter').click();

	await expect(field('Master-Passwort')).toHaveAttribute(
		'autocomplete',
		'off'
	);
	await field('Master-Passwort').fill('short');
	await field('Wiederholen').fill('short');
	await expect(button('Weiter')).toBeDisabled();
	await field('Master-Passwort').fill(PASSWORD);
	await expect(text('Die Eingaben unterscheiden sich.')).toBeVisible();
	await expect(button('Weiter')).toBeDisabled();
	await field('Wiederholen').fill(PASSWORD);
	await button('Weiter').click();

	await readRecoveryKey(page);
	await expect(text(ONLY_THIS_KEY)).toBeHidden();
	await expect(button('WireLock öffnen')).toBeDisabled();
	await text('Ich habe den Key an einem sicheren Ort abgelegt.').click();
	await button('WireLock öffnen').click();

	await expect(
		page.getByRole('button', { name: 'Sperren', exact: true })
	).toBeVisible();
	expect((await vaultKeys()).sort()).toEqual([
		expect.stringMatching(/^wl1:account:[\w-]{22}$/),
		expect.stringMatching(/^wl1:vault:[\w-]{22}$/),
	]);
});

test('unlocks with the password and stores nothing readable', async () => {
	await createVault(page);
	await page.getByRole('button', { name: 'Neu', exact: true }).click();
	await field('Titel').fill('Readable title');
	await field('Adresse').fill('readable.example');
	await button('Speichern').click();
	await expect(page.getByRole('dialog')).toHaveCount(0);

	await lock();
	expect(await stored('session')).toEqual({});
	const data = JSON.stringify(await stored('local'));
	expect(data).toContain('wl1:item:');
	for (const secret of ['Readable title', 'readable', 'Privat', PASSWORD])
		expect(data).not.toContain(secret);

	await unlock(PASSWORD);
	await expect(page.locator('li button[data-row]')).toContainText(
		'Readable title'
	);
});

test('asks to confirm the first recovery key also after a reload', async () => {
	await setUpVault(page);
	await page.reload();

	await expect(text('Recovery-Key aufbewahren')).toBeVisible();
	await expect(text(ONLY_THIS_KEY)).toBeVisible();
	await expect(text('Dein neuer Recovery-Key')).toBeHidden();
	await expect(button('WireLock öffnen')).toBeDisabled();
	await text('Ich habe den Key an einem sicheren Ort abgelegt.').click();
	await button('WireLock öffnen').click();
	await expect(
		page.getByRole('button', { name: 'Sperren', exact: true })
	).toBeVisible();
});

test('forgets a failed setup when the step changes', async () => {
	await page.evaluate(() => {
		chrome.storage.local.set = () => Promise.reject(new Error('full'));
	});
	await startSetup(page);
	await page
		.getByRole('radio', { name: 'Nur in diesem Browser' })
		.check({ force: true });
	await button('Weiter').click();
	await field('Master-Passwort').fill(PASSWORD);
	await field('Wiederholen').fill(PASSWORD);
	await button('Weiter').click();
	const failure = text(
		'Der Tresor konnte nicht angelegt werden. Versuch es noch einmal.'
	);
	await expect(failure).toBeVisible();

	await button('Zurück').click();
	await button('Weiter').click();

	await expect(button('Zurück')).toBeVisible();
	await expect(failure).toBeHidden();
});

test('says that the browser cloud is full and can set up locally', async () => {
	await page.evaluate(async () => {
		const { sync } = chrome.storage;
		for (let i = 0; i < 13; i++)
			await sync.set({ [`item:${i}`]: 'x'.repeat(7_750) });
	});
	const before = await stored('sync');
	await startSetup(page);
	const choose = async (place: string) => {
		await page.getByRole('radio', { name: place }).check({ force: true });
		await button('Weiter').click();
		await field('Master-Passwort').fill(PASSWORD);
		await field('Wiederholen').fill(PASSWORD);
		await button('Weiter').click();
	};
	await choose('Browsercloud');

	const alert = page.getByRole('alert').filter({ hasText: '100 KB' });
	await expect(alert).toContainText('Kein Platz mehr in der Browsercloud');
	await expect(alert).toContainText('wurde nicht gespeichert.');
	expect(await stored('sync')).toEqual(before);
	await button('Zurück').click();
	await choose('Nur in diesem Browser');
	await readRecoveryKey(page);
});

test('stores nothing when the setup is left after the first step', async () => {
	await startSetup(page);
	await page
		.getByRole('radio', { name: 'Nur in diesem Browser' })
		.check({ force: true });
	await button('Weiter').click();
	await field('Master-Passwort').fill(PASSWORD);
	await page.reload();

	await expect(text('Was möchtest du tun?')).toBeVisible();
	expect(await stored('local')).toEqual({});
	expect(await stored('sync')).toEqual({});
	expect(await stored('session')).toEqual({});
});

test('asks to unlock a vault that is already there', async () => {
	await createVault(page, 'browsercloud');
	await lock();
	await page.evaluate(() => chrome.storage.local.remove('savingMethod'));
	await page.reload();

	await startSetup(page);
	await page.getByRole('radio', { name: 'Browsercloud' }).check({
		force: true,
	});
	await button('Weiter').click();
	await field('Master-Passwort').fill(NEW_PASSWORD);
	await field('Wiederholen').fill(NEW_PASSWORD);
	await button('Weiter').click();

	await expect(
		text('Auf diesem Speicherort liegt schon ein Tresor.')
	).toBeVisible();
	// A reset from here starts the setup over at its first step
	await button('Recovery-Key verwenden').click();
	await button('Ich habe auch den Recovery-Key nicht mehr').click();
	await field('Tippe zur Bestätigung: zurücksetzen').fill('zurücksetzen');
	await button('Endgültig zurücksetzen').click();
	await expect(text('Was möchtest du tun?')).toBeVisible();
});

const NEW_VAULT = 'Neuen Tresor anlegen';
const heading = (name: string) =>
	page.getByRole('heading', { name, exact: true });
async function fillPassword(password: string) {
	await field('Master-Passwort').fill(password);
	await field('Wiederholen').fill(password);
	await button('Weiter').click();
}

for (const method of ['browsercloud', 'local'] as const)
	test(`sets up a vault beside another one: ${method}`, async () => {
		const area = method === 'local' ? 'local' : 'sync';
		const vaults = async () =>
			Object.fromEntries(
				Object.entries(await stored(area)).filter(([key]) =>
					key.startsWith('wl1:')
				)
			);
		await createVault(page, method);
		await lock();
		const before = await vaults();

		await button(NEW_VAULT).click();
		await expect(heading(NEW_VAULT)).toBeVisible();
		await expect(field('Master-Passwort')).toBeFocused();
		await expect(page.getByRole('radio')).toHaveCount(0);
		await expect(page.getByText('Speicherort')).toHaveCount(0);
		await expect(
			page.getByText('behält sein eigenes Passwort')
		).toBeVisible();
		await button('Zurück').click();
		await expect(text('WireLock ist gesperrt')).toBeVisible();
		await expect(field('Master-Passwort')).toBeFocused();

		await button(NEW_VAULT).click();
		await fillPassword(PASSWORD);
		await expect(
			text(
				'Dieses Passwort öffnet schon einen Tresor. Nimm ein anderes oder entsperre damit.'
			)
		).toBeVisible();
		await expect(field('Master-Passwort')).toHaveAttribute(
			'aria-invalid',
			'true'
		);
		await expect(field('Wiederholen')).toHaveValue(PASSWORD);
		expect(await vaults()).toEqual(before);

		await fillPassword(NEW_PASSWORD);
		await readRecoveryKey(page);
		await expect(text(ONLY_THIS_KEY)).toBeHidden();
		await expect(page).not.toHaveURL(/#/);
		await text('Ich habe den Key an einem sicheren Ort abgelegt.').click();
		await button('WireLock öffnen').click();
		await expect(heading('Alle Einträge')).toBeVisible();
		const after = await vaults();
		expect(after).toMatchObject(before);
		expect(Object.keys(after)).toHaveLength(4);

		await lock();
		await unlock(PASSWORD);
		await expect(heading('Alle Einträge')).toBeVisible();
	});

test('keeps the input when there is no room for another vault', async () => {
	await createVault(page, 'browsercloud');
	await lock();
	await page.evaluate(async () => {
		const { sync } = chrome.storage;
		for (let i = 0; i < 13; i++)
			await sync.set({ [`item:${i}`]: 'x'.repeat(7_700) });
	});
	const before = await stored('sync');
	await button(NEW_VAULT).click();
	await fillPassword(NEW_PASSWORD);
	await expect(
		page.getByRole('alert').filter({ hasText: '100 KB' })
	).toContainText('Kein Platz mehr in der Browsercloud');
	await expect(field('Master-Passwort')).toHaveValue(NEW_PASSWORD);
	expect(await stored('sync')).toEqual(before);
	expect(await stored('session')).toEqual({});
	await button('Zurück').click();
	await unlock(PASSWORD);
	await expect(heading('Alle Einträge')).toBeVisible();
});

test('leads from the locked popup to a new vault', async () => {
	await createVault(page);
	await lock();
	const popup = await openPopup(context, extensionId);
	await popup.getByRole('button', { name: NEW_VAULT }).click();
	await expect.poll(() => popup.isClosed()).toBe(true);
	await expect(heading(NEW_VAULT)).toBeVisible();
	await expect(page).toHaveURL(/#setup$/);

	// Also in a page which is not open yet
	await page.close();
	page = await openApp(context, extensionId, 'setup');
	await expect(heading(NEW_VAULT)).toBeVisible();
});

test('sets up nothing beside an open vault', async () => {
	const other = await openApp(context, extensionId, 'setup');
	// Nothing is there yet: the first setup
	await expect(other.getByText('Was möchtest du tun?')).toBeVisible();
	await other.close();

	await createVault(page);
	const second = await openApp(context, extensionId, 'setup');
	await expect(
		second.getByRole('heading', { name: 'Alle Einträge' })
	).toBeVisible();
	await expect(second).not.toHaveURL(/#/);
	await page.evaluate(() => (location.hash = '#setup'));
	await expect(heading('Alle Einträge')).toBeVisible();
	await expect(page).not.toHaveURL(/#/);

	// Nor does it wait for the next lock
	await lock();
	await expect(heading(NEW_VAULT)).toBeHidden();
	await expect(second.getByText('WireLock ist gesperrt')).toBeVisible();
	await second.close();
});

test('treats a key shown again after a lock as resumed', async () => {
	await setUpVault(page);
	await expect(text(ONLY_THIS_KEY)).toBeHidden();

	await page.evaluate(() => chrome.storage.session.remove('session:userKey'));
	await unlock(PASSWORD);

	await expect(text('Recovery-Key aufbewahren')).toBeVisible();
	await expect(text(ONLY_THIS_KEY)).toBeVisible();
});

test('marks a wrong password at the field', async () => {
	await createVault(page);
	await lock();
	await expect(field('Master-Passwort')).toBeFocused();

	await unlock('wrong password');

	await expect(text('Das Master-Passwort stimmt nicht.')).toBeVisible();
	await expect(field('Master-Passwort')).toHaveAttribute(
		'aria-invalid',
		'true'
	);
});

test('replaces the password with the recovery key, which then expires', async () => {
	const oldKey = await setUpVault(page);
	await text('Ich habe den Key an einem sicheren Ort abgelegt.').click();
	await button('WireLock öffnen').click();
	await lock();

	await button('Recovery-Key verwenden').click();
	await recover(oldKey);

	await expect(text('Dein neuer Recovery-Key')).toBeVisible();
	expect(await readRecoveryKey(page)).not.toBe(oldKey);
	await button('Ich habe ihn abgelegt').click();
	await lock();

	await button('Recovery-Key verwenden').click();
	await recover(oldKey);
	await expect(text('Der Recovery-Key stimmt nicht.')).toBeVisible();
	await button('Zurück').click();
	await unlock(NEW_PASSWORD);
	await expect(
		page.getByRole('button', { name: 'Sperren', exact: true })
	).toBeVisible();
});

test('says that only the new key works after a recovery in the popup', async () => {
	const oldKey = await setUpVault(page);
	await text('Ich habe den Key an einem sicheren Ort abgelegt.').click();
	await button('WireLock öffnen').click();
	await lock();
	await page.close();

	const popup = await openPopup(context, extensionId);
	await popup.getByRole('button', { name: 'Recovery-Key verwenden' }).click();
	page = popup;
	await recover(oldKey);
	const opened = context.waitForEvent('page');
	await popup.getByRole('button', { name: 'Vollseite öffnen' }).click();
	page = await opened;

	await expect(text('Recovery-Key aufbewahren')).toBeVisible();
	await expect(text(ONLY_THIS_KEY)).toBeVisible();
});

test('resets the vault only after the word is typed', async () => {
	await createVault(page);
	// What a stored entry leaves behind
	await page.evaluate(() =>
		chrome.storage.local.set({ 'wl1:item:x': 'sealed' })
	);
	await lock();
	await button('Recovery-Key verwenden').click();
	await button('Ich habe auch den Recovery-Key nicht mehr').click();

	const confirm = button('Endgültig zurücksetzen');
	await field('Tippe zur Bestätigung: zurücksetzen').fill('zurück');
	await expect(confirm).toBeDisabled();
	await field('Tippe zur Bestätigung: zurücksetzen').fill('zurücksetzen');
	await confirm.click();

	await expect(text('Was möchtest du tun?')).toBeVisible();
	expect(await vaultKeys()).toEqual([]);
	expect(page.url()).not.toContain('#recover');
});

test('locking the full page locks an open popup', async () => {
	await createVault(page);
	const popup = await openPopup(context, extensionId);
	await expect(
		popup.getByRole('button', { name: 'Sperren', exact: true })
	).toBeVisible();

	await lock();

	await expect(popup.getByText('WireLock ist gesperrt')).toBeVisible();
	await expect(
		popup.getByRole('button', { name: 'Sperren', exact: true })
	).toBeHidden();
});

test('hides the master password without a password field', async () => {
	// Also not for a moment: Firefox remembers it
	await page.addInitScript(() => {
		const seen: string[] = [];
		Object.assign(window, { seen });
		new MutationObserver(() => {
			if (document.querySelector('input[type="password"]'))
				seen.push('password');
		}).observe(document, {
			subtree: true,
			childList: true,
			attributeFilter: ['type'],
		});
	});
	await page.reload();
	await startSetup(page);
	await page
		.getByRole('radio', { name: 'Nur in diesem Browser' })
		.check({ force: true });
	await page.getByRole('button', { name: 'Weiter' }).click();
	const secret = page.getByLabel('Master-Passwort', { exact: true });
	const show = page.getByRole('button', { name: 'Passwort anzeigen' });
	await expect(secret).toBeFocused();
	await page.keyboard.type(PASSWORD);

	const isHidden = (hidden: boolean) =>
		expect(secret).toHaveCSS(
			'-webkit-text-security',
			hidden ? 'disc' : 'none'
		);
	await isHidden(true);
	// What the clipboard, or another window, would get
	const taken = () =>
		secret.evaluate((field: HTMLInputElement) => {
			field.select();
			return ['copy', 'cut', 'dragstart'].filter((type) =>
				field.dispatchEvent(
					new Event(type, { bubbles: true, cancelable: true })
				)
			);
		});
	expect(await taken()).toEqual([]);
	await page.keyboard.press('Control+x');
	await expect(secret).toHaveValue(PASSWORD);
	// The menu of the browser names what is selected
	const selected = () =>
		secret.evaluate((field: HTMLInputElement) => {
			field.select();
			field.dispatchEvent(new Event('contextmenu', { bubbles: true }));
			return field.selectionEnd! - field.selectionStart!;
		});
	expect(await selected()).toBe(0);
	// Mouse and keys select nothing by themselves, as Linux would copy that at once
	const selection = () =>
		secret.evaluate((field: HTMLInputElement) => [
			field.selectionStart,
			field.selectionEnd,
		]);
	const end = PASSWORD.length;
	await secret.click({ position: { x: 20, y: 10 } });
	expect(await selection()).toEqual([end, end]);
	await page.keyboard.press('Shift+ArrowLeft');
	expect(await selection()).toEqual([0, end]);
	// On macOS, Ctrl+A goes to the start of the line
	const isTaken = (modifier: 'ctrlKey' | 'metaKey') =>
		secret.evaluate(
			(field, modifier) =>
				!field.dispatchEvent(
					new KeyboardEvent('keydown', {
						key: 'a',
						[modifier]: true,
						bubbles: true,
						cancelable: true,
					})
				),
			modifier
		);
	expect(await isTaken('ctrlKey')).toBe(true);
	await page.evaluate(() =>
		Object.defineProperty(navigator, 'platform', { value: 'MacIntel' })
	);
	expect(await isTaken('ctrlKey')).toBe(false);
	expect(await isTaken('metaKey')).toBe(true);

	await show.first().click();
	await isHidden(false);
	await expect(secret).toBeFocused();
	expect(await taken()).toEqual(['copy', 'cut', 'dragstart']);
	expect(await selected()).toBe(PASSWORD.length);
	await page.getByRole('button', { name: 'Passwort verbergen' }).click();
	await isHidden(true);
	expect(
		await page.evaluate(() => (window as unknown as { seen: [] }).seen)
	).toEqual([]);

	// A browser which cannot hide the characters
	const colors = await secret.evaluate((field) => {
		const style = document.createElement('style');
		style.textContent = [...document.styleSheets]
			.flatMap(({ cssRules }) => [...cssRules])
			.map(({ cssText }) => cssText)
			.join('')
			.replaceAll(
				/not \(-webkit-text-security: ?disc\)/g,
				'(color: red)'
			);
		document.head.append(style);
		return [null, '::selection'].map(
			(part) => getComputedStyle(field, part).color
		);
	});
	expect(colors).toEqual(['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)']);
});

test('hides a shown master password again once it is sent', async () => {
	await createVault(page);
	await lock();
	const secret = field('Master-Passwort');
	await secret.fill('wrong password');
	await button('Passwort anzeigen').click();
	await expect(secret).toHaveCSS('-webkit-text-security', 'none');
	await page.keyboard.press('Enter');
	await expect(text('Das Master-Passwort stimmt nicht.')).toBeVisible();
	await expect(secret).toHaveCSS('-webkit-text-security', 'disc');
	await expect(button('Passwort anzeigen')).toBeVisible();
});

test('replaces the hidden password when the menu of the browser pastes', async () => {
	await createVault(page);
	await lock();
	const secret = field('Master-Passwort');
	// The menu cannot be opened here: what it sends, and what a browser then does by itself
	const paste = (text: string) =>
		secret.evaluate((input, text) => {
			const event = new Event('paste', {
				bubbles: true,
				cancelable: true,
			});
			if (input.dispatchEvent(event))
				document.execCommand('insertText', false, text);
		}, text);

	await secret.fill('wrong password');
	await secret.dblclick();
	await secret.click({ button: 'right' });
	await paste('second');
	await expect(secret).toHaveValue('second');
	// Only for this one paste
	await paste(' third');
	await expect(secret).toHaveValue('second third');
	// Nor after a key or a click, which leave the cursor at the end
	for (const leave of [
		() => page.keyboard.press('End'),
		() => secret.click(),
	]) {
		await secret.fill('one');
		await secret.dblclick();
		await secret.click({ button: 'right' });
		await leave();
		await paste(' two');
		await expect(secret).toHaveValue('one two');
	}
});

test('leads from the popup to the step which its button names', async () => {
	await page.close();
	const press = async (name: string) => {
		const popup = await openPopup(context, extensionId);
		const opened = page.isClosed() && context.waitForEvent('page');
		await popup.getByRole('button', { name }).click();
		if (opened) page = await opened;
		await expect.poll(() => popup.isClosed()).toBe(true);
	};
	const address = () => page.getByLabel('Server-Adresse', { exact: true });

	await press('Einrichten');
	await startSetup(page, 'existing');
	// Only the places which another device can have used
	await expect(page.getByRole('radio')).toHaveCount(2);
	await page
		.getByRole('radio', { name: 'Eigener Server' })
		.check({ force: true });
	await button('Weiter').click();
	await expect(address()).toBeVisible();
	await button('Anderen Speicherort wählen').click();
	await button('Zurück').click();
	await expect(text('Was möchtest du tun?')).toBeVisible();

	// In the same tab
	await startSetup(page);
	await expect(text('Wo sollen deine Einträge liegen?')).toBeVisible();
	await button('Zurück').click();
	await expect(text('Was möchtest du tun?')).toBeVisible();
	await press('Einrichten');
	await expect(text('Was möchtest du tun?')).toBeVisible();
	expect(page.url()).not.toContain('#');
	expect(
		context.pages().filter((p) => p.url().includes('/app.html'))
	).toEqual([page]);
});

test('leads from the popup to one full page tab', async () => {
	await page.close();
	const appTabs = () =>
		context.pages().filter((p) => p.url().includes('/app.html'));

	let popup = await openPopup(context, extensionId);
	await expect(popup.getByText('Willkommen bei WireLock')).toBeVisible();
	const opened = context.waitForEvent('page');
	await popup.getByRole('button', { name: 'Einrichten' }).click();
	page = await opened;
	await expect.poll(() => popup.isClosed()).toBe(true);

	await setUpVault(page);
	popup = await openPopup(context, extensionId);
	await expect(
		popup.getByText('Bewahre deinen neuen Recovery-Key auf')
	).toBeVisible();
	await popup.getByRole('button', { name: 'Vollseite öffnen' }).click();

	await expect.poll(() => popup.isClosed()).toBe(true);
	expect(appTabs()).toHaveLength(1);

	// The tab may close between finding and focusing it
	popup = await openPopup(context, extensionId);
	await popup.evaluate(() => {
		chrome.tabs.update = () => Promise.reject(new Error('No tab'));
	});
	await popup.getByRole('button', { name: 'Vollseite öffnen' }).click();

	await expect.poll(() => appTabs().length).toBe(2);
});

test('saves the recovery key as a file and prints nothing but the key', async () => {
	const key = await setUpVault(page);

	const download = page.waitForEvent('download');
	await button('Als Datei speichern').click();
	// eslint-disable-next-line security/detect-non-literal-fs-filename -- the path of the download
	const file = await readFile(await (await download).path(), 'utf8');
	expect(file).toContain(key);

	await page.emulateMedia({ media: 'print' });
	await expect(
		page.getByRole('group', { name: 'Recovery-Key' })
	).toBeVisible();
	await expect(text('Recovery-Key aufbewahren')).toBeHidden();
	await expect(button('Drucken')).toBeHidden();

	// Without a recovery key the page prints as it is
	await page.emulateMedia({ media: null });
	await text('Ich habe den Key an einem sicheren Ort abgelegt.').click();
	await button('WireLock öffnen').click();
	await page.emulateMedia({ media: 'print' });
	await expect(
		page.getByRole('heading', { name: 'Alle Einträge', exact: true })
	).toBeVisible();
});

test('copies the recovery key, and prints it at the press of a button', async () => {
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	const key = await setUpVault(page);
	await button('Kopieren').click();
	await expect(button('Kopiert')).toBeVisible();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(key);

	// The window of the browser would stay open
	await page.evaluate(() => {
		window.print = () => (document.title += ' printed');
	});
	await button('Drucken').click();
	await expect(page).toHaveTitle(/[^d] printed$/);
});

test('shows a failed acknowledgement of the recovery key', async () => {
	await setUpVault(page);
	await page.evaluate(() => {
		chrome.storage.local.set = () => Promise.reject(new Error('full'));
	});

	await text('Ich habe den Key an einem sicheren Ort abgelegt.').click();
	await button('WireLock öffnen').click();

	await expect(page.getByRole('alert')).toContainText(
		'Das hat nicht geklappt.'
	);
});

// Makes reads of `keys` fail until the returned function is called
async function breakStorage(keys: string[]) {
	// WXT reads each item once when it is defined and leaves that rejection
	// unhandled; only the injected error is tolerated
	page.removeAllListeners('pageerror');
	page.on('pageerror', (error) => {
		if (error.message !== 'unreadable') throw error;
	});
	await page.addInitScript((broken) => {
		const storage = chrome.storage.local;
		const get = storage.get.bind(storage) as (
			key: unknown
		) => Promise<unknown>;
		storage.get = ((key: string) =>
			!('repaired' in window) && broken.includes(key)
				? Promise.reject(new Error('unreadable'))
				: get(key)) as typeof storage.get;
	}, keys);
	await page.reload();
	return () =>
		page.evaluate(() => {
			Object.assign(window, { repaired: true });
		});
}

test('offers a retry when the storage cannot be read', async () => {
	const repair = await breakStorage(['savingMethod']);

	await expect(page.getByRole('alert')).toContainText(
		'WireLock konnte deine Daten nicht laden.'
	);
	await repair();
	await button('Erneut versuchen').click();

	await expect(text('Was möchtest du tun?')).toBeVisible();
});

test('falls back to the system settings when a preference cannot be read', async () => {
	await breakStorage(['language', 'colorMode']);

	await expect(text('Was möchtest du tun?')).toBeVisible();
	await expect(page.locator('html')).toHaveAttribute('lang', 'de');
});

test('sets up in English without German texts', async () => {
	await context.close();
	await start('en-US');
	page = await openApp(context, extensionId);

	await page
		.getByRole('radio', { name: 'Start fresh' })
		.check({ force: true });
	await button('Continue').click();
	await page
		.getByRole('radio', { name: 'Only in this browser' })
		.check({ force: true });
	await button('Continue').click();

	await expect(text('Choose a master password')).toBeVisible();
	await expect(page.locator('html')).toHaveAttribute('lang', 'en');
	await expect(page.locator('body')).not.toContainText(
		/Speicherort|Weiter|Zurück|Wiederholen|Passwort/
	);
});

test('signs in at WireCloud without an address, and goes back', async () => {
	await page.evaluate(() => {
		const asked: string[] = [];
		Object.assign(window, { asked });
		chrome.permissions.request = (({ origins }: { origins: string[] }) => {
			asked.push(...origins);
			return Promise.resolve(false);
		}) as typeof chrome.permissions.request;
	});
	await startSetup(page);
	await page.getByRole('radio', { name: 'WireCloud' }).check({ force: true });
	await button('Weiter').click();
	await expect(field('Server-Adresse')).toHaveCount(0);

	// The click asks the browser for the one address of the hosted server
	await page
		.getByRole('button', { name: 'Mit WireCloud anmelden', exact: true })
		.click();
	await expect(page.getByRole('alert')).toBeVisible();
	expect(await page.evaluate('window.asked')).toEqual([
		'https://wirelock.wirecore.net/*',
	]);

	await button('Zurück').click();
	await expect(text('Wo sollen deine Einträge liegen?')).toBeVisible();
});
