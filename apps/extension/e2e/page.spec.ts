import {
	expect,
	test,
	type BrowserContext,
	type Page,
	type Locator,
} from '@playwright/test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVault, launchExtension, openApp, openPopup } from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const SAVE_FAILED =
	'Der Eintrag konnte nicht gespeichert werden. Deine Eingabe bleibt stehen.';

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let page: Page;
let foreign: string[];

async function start(locale: 'de-DE' | 'en-US' = 'de-DE') {
	const extension = await launchExtension(userDataDir, locale);
	context = extension.context;
	extensionId = extension.extensionId;
	context.on('request', (request) => {
		if (/^(https?|wss?):/.test(request.url())) foreign.push(request.url());
	});
}

async function openPage() {
	const opened = await openApp(context, extensionId);
	await opened.setViewportSize({ width: 1440, height: 900 });
	return opened;
}

test.beforeEach(async () => {
	foreign = [];
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	await start();
	page = await openPage();
	await createVault(page);
});

test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
	expect(foreign).toEqual([]);
});

const button = (name: string | RegExp, root: Page | Locator = page) =>
	root.getByRole('button', { name, exact: true });
const field = (label: string, root: Page | Locator = page) =>
	root.getByLabel(label, { exact: true });
const nav = (root: Page = page) =>
	root.getByRole('navigation', { name: 'Einträge und Ordner' });
// A sidebar entry; its name ends with the number of entries
const side = (name: string, root: Page = page) =>
	nav(root).getByRole('button', { name: new RegExp(`^${name} \\d+$`) });
const list = (root: Page = page) => root.getByRole('region', { name: 'Liste' });
const row = (title: string, root: Page = page) =>
	list(root)
		.locator('li button[data-row]')
		.filter({ has: root.getByText(title, { exact: true }) });
const detail = () => page.getByRole('complementary', { name: 'Eintrag' });
const heading = (name: string, root: Page | Locator = page) =>
	root.getByRole('heading', { name, exact: true });
const dialog = (root: Page = page) =>
	root.getByRole('dialog').or(root.getByRole('alertdialog'));

const storedCount = () =>
	page.evaluate(async () => {
		const all = await chrome.storage.local.get('items:index');
		return ((all['items:index'] ?? []) as string[]).length;
	});
const breakStorage = () =>
	page.evaluate(() => {
		chrome.storage.local.set = () => Promise.reject(new Error('full'));
	});

async function addBookmark(title: string, url: string, folder?: string) {
	await button('Neu').click();
	await field('Titel', dialog()).fill(title);
	await field('Adresse', dialog()).fill(url);
	if (folder) await field('Ordner', dialog()).selectOption({ label: folder });
	await button('Speichern', dialog()).click();
	await expect(dialog()).toBeHidden();
}

async function addNote(content: string) {
	await button('Neu').click();
	await dialog().getByText('Notiz', { exact: true }).click();
	await field('Notiz', dialog().locator('form')).fill(content);
	await button('Speichern', dialog()).click();
	await expect(dialog()).toBeHidden();
}

async function addFolder(name: string) {
	await button('Ordner anlegen', nav()).click();
	await field('Name').fill(name);
	await button('Ordner anlegen', dialog()).click();
	await expect(side(name)).toBeVisible();
}

async function folderAction(name: string) {
	await button('Ordner-Aktionen').click();
	await button(name, dialog()).click();
}

test('shows what to do in an empty vault', async () => {
	await expect(heading('Alle Einträge')).toBeVisible();
	await expect(page.getByText('Noch nichts gespeichert')).toBeVisible();
	await expect(page.getByText('Nur in diesem Browser')).toBeVisible();
	await button('Eintrag anlegen').click();
	await expect(heading('Neuer Eintrag')).toBeVisible();
});

test('filters by the sidebar and counts', async () => {
	await addFolder('Docs');
	await addBookmark('Example', 'example.com', 'Docs');
	await addBookmark('Other', 'example.org/path');
	await addNote('Move web-01\nLower the TTL first');

	await expect(side('Alle Einträge')).toHaveText(/3$/);
	await expect(side('Lesezeichen')).toHaveText(/2$/);
	await expect(side('Notizen')).toHaveText(/1$/);
	await expect(side('Docs')).toHaveText(/1$/);

	await side('Notizen').click();
	await expect(side('Notizen')).toHaveAttribute('aria-current', 'true');
	await expect(heading('Notizen')).toBeVisible();
	await expect(row('Move web-01')).toBeVisible();
	await expect(row('Example')).toBeHidden();
	// Line breaks stay
	await expect(detail().getByText('Lower the TTL first')).toContainText(
		'Move web-01\nLower the TTL first',
		{ useInnerText: true }
	);

	await side('Lesezeichen').click();
	await expect(row('Other')).toBeVisible();
	await expect(row('Move web-01')).toBeHidden();
	await row('Other').click();
	await expect(row('Other')).toHaveAttribute('aria-current', 'true');
	await expect(heading('Other', detail())).toBeVisible();
	await expect(detail().getByText('example.org/path')).toBeVisible();

	await side('Docs').click();
	await expect(heading('Docs')).toBeVisible();
	await expect(row('Example')).toBeVisible();
	await expect(row('Other')).toBeHidden();
	await expect(heading('Example', detail())).toBeVisible();

	await side('Notizen').click();
	await expect(heading('Notizen')).toBeVisible();
	await expect(row('Example')).toBeHidden();
});

test('creates, edits, moves and deletes an entry', async () => {
	await addFolder('Docs');
	await addBookmark('Example', 'example.com');
	await expect(heading('Example', detail())).toBeVisible();

	await button('Bearbeiten', detail()).click();
	await field('Titel', detail()).fill('Changed');
	await button('Speichern', detail()).click();
	await expect(heading('Changed', detail())).toBeVisible();
	await expect(button('Bearbeiten', detail())).toBeFocused();

	await button('Verschieben', detail()).click();
	await expect(heading('„Changed“ verschieben')).toBeVisible();
	await field('Ordner', dialog()).selectOption({ label: 'Docs' });
	await button('Verschieben', dialog()).click();
	await expect(dialog()).toBeHidden();
	await expect(detail().getByRole('definition').first()).toHaveText('Docs');
	await expect(side('Docs')).toHaveText(/1$/);

	await button('Löschen', detail()).click();
	await button('Endgültig löschen').click();
	await expect(dialog()).toBeHidden();
	await expect(page.getByText('Noch nichts gespeichert')).toBeHidden();
	await expect(row('Changed')).toBeHidden();
	expect(await storedCount()).toBe(1);
});

test('opens and copies from the detail column', async () => {
	await addBookmark('Example', 'https://example.com/path');
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);
	await page.evaluate(() => {
		chrome.tabs.create = (options) => {
			document.body.dataset.opened = options.url;
			return Promise.resolve({} as never);
		};
	});

	await button('Link kopieren', detail()).click();
	await expect
		.poll(() => page.evaluate(() => navigator.clipboard.readText()))
		.toBe('https://example.com/path');
	await button('Öffnen', detail()).click();
	await expect(page.locator('body')).toHaveAttribute(
		'data-opened',
		'https://example.com/path'
	);
});

test('creates a subfolder, renames, moves and deletes folders', async () => {
	await addFolder('Work');
	await addFolder('Other');
	await side('Work').click();
	await folderAction('Unterordner anlegen');
	await field('Name').fill('Old');
	await button('Ordner anlegen', dialog()).click();
	await side('Old').click();
	await addBookmark('Example', 'example.com');
	await expect(side('Old')).toHaveText(/1$/);

	await folderAction('Umbenennen');
	await field('Name').fill('Archive');
	await button('Speichern', dialog()).click();
	await expect(heading('Archive')).toBeVisible();
	await expect(button('Ordner-Aktionen')).toBeFocused();

	await side('Work').click();
	await folderAction('In anderen Ordner verschieben');
	const targets = field('Ordner', dialog()).locator('option');
	await expect(targets).toHaveText(['Ohne Ordner', 'Other']);
	await field('Ordner', dialog()).selectOption({ label: 'Other' });
	await button('Verschieben', dialog()).click();
	await expect(dialog()).toBeHidden();

	await side('Other').click();
	await folderAction('Ordner löschen');
	await expect(
		page.getByText('Der Ordner wird mit seinen 3 Einträgen gelöscht.')
	).toBeVisible();
	await button('Endgültig löschen').click();

	await expect(heading('Alle Einträge')).toBeVisible();
	await expect(side('Archive')).toBeHidden();
	expect(await storedCount()).toBe(0);
});

test('opens all links of a folder from its actions', async () => {
	await addFolder('Docs');
	await side('Docs').click();
	await addBookmark('Example', 'example.com');
	await page.evaluate(() => {
		chrome.tabs.create = (options) => {
			document.body.dataset.opened = options.url;
			return Promise.resolve({} as never);
		};
	});

	await folderAction('Alle Links in Tabs öffnen');

	await expect(page.locator('body')).toHaveAttribute(
		'data-opened',
		'https://example.com/'
	);
});

test('moves entries by dragging onto the sidebar', async () => {
	await addFolder('Docs');
	await addBookmark('Example', 'example.com');

	await row('Example').dragTo(side('Docs'));
	await expect(side('Docs')).toHaveText(/1$/);
	await row('Example').dragTo(side('Alle Einträge'));
	await expect(side('Docs')).toHaveText(/0$/);
});

test('shows what the popup saves without a reload', async () => {
	const popup = await openPopup(context, extensionId);
	await button('Neue Notiz', popup).click();
	await field('Notiz', popup).fill('From the popup');
	await button('Speichern', popup).click();

	await expect(row('From the popup')).toBeVisible();
});

test('keeps the input when saving or moving fails', async () => {
	await addFolder('Docs');
	await addBookmark('Example', 'example.com');
	await breakStorage();

	await button('Bearbeiten', detail()).click();
	await field('Titel', detail()).fill('Kept');
	await button('Speichern', detail()).click();
	await expect(detail().getByRole('alert')).toContainText(SAVE_FAILED);
	await expect(field('Titel', detail())).toHaveValue('Kept');
	await button('Abbrechen', detail()).click();

	await button('Verschieben', detail()).click();
	await field('Ordner', dialog()).selectOption({ label: 'Docs' });
	await button('Verschieben', dialog()).click();
	await expect(dialog().getByRole('alert')).toContainText(SAVE_FAILED);
	await button('Abbrechen', dialog()).click();

	await button('Neu').click();
	await field('Adresse', dialog()).fill('example.org');
	await button('Speichern', dialog()).click();
	await expect(dialog().getByRole('alert')).toContainText(SAVE_FAILED);
	await expect(field('Adresse', dialog())).toHaveValue('example.org');
});

test('selects the first entry when another window deletes the chosen one', async () => {
	await addBookmark('First', 'example.com/1');
	await addBookmark('Second', 'example.com/2');
	await expect(heading('Second', detail())).toBeVisible();
	const other = await openPage();
	await row('Second', other).click();
	await other
		.getByRole('complementary')
		.getByRole('button', { name: 'Löschen' })
		.click();
	await button('Endgültig löschen', other).click();

	await expect(heading('First', detail())).toBeVisible();
});

test('keeps an open form when another window deletes its entry', async () => {
	await addBookmark('Example', 'example.com');
	await button('Bearbeiten', detail()).click();
	await field('Titel', detail()).fill('Still typing');
	const other = await openPage();
	await other
		.getByRole('complementary')
		.getByRole('button', { name: 'Löschen' })
		.click();
	await button('Endgültig löschen', other).click();
	await expect(row('Example')).toBeHidden();

	await expect(field('Titel', detail())).toHaveValue('Still typing');
});

test('keeps nothing of the page after locking', async () => {
	await addFolder('Secretfolder');
	await addBookmark('Secret', 'example.com');
	await button('Löschen', detail()).click();
	const other = await openPage();

	await button('Sperren', other).click();

	await expect(page.getByText('WireLock ist gesperrt')).toBeVisible();
	await expect(dialog()).toHaveCount(0);
	await expect(page.locator('body')).not.toContainText(/Secret/);
});

test('leads to the settings and back', async () => {
	await button('Einstellungen', nav()).click();
	await expect(page.getByText('Speichermethode')).toBeVisible();
	await side('Alle Einträge').click();
	await expect(heading('Alle Einträge')).toBeVisible();
});

test('is usable by keyboard from creating to deleting', async () => {
	const press = (key: string) => page.keyboard.press(key);
	const type = (value: string) => page.keyboard.type(value);

	await button('Neu').press('Enter');
	await expect(field('Titel', dialog())).toBeFocused();
	await type('Example');
	await press('Tab');
	await type('example.com');
	await press('Enter');
	await expect(row('Example')).toBeFocused();

	await button('Bearbeiten', detail()).press('Enter');
	await expect(field('Titel', detail())).toBeFocused();
	await type(' two');
	await press('Enter');
	await expect(button('Bearbeiten', detail())).toBeFocused();

	await button('Verschieben', detail()).press('Enter');
	await press('Escape');
	await expect(button('Verschieben', detail())).toBeFocused();

	await button('Löschen', detail()).press('Enter');
	await button('Endgültig löschen').press('Enter');
	await expect(heading('Alle Einträge')).toBeFocused();

	await button('Ordner anlegen', nav()).press('Enter');
	await type('Docs');
	await press('Enter');
	await side('Docs').press('Enter');
	await button('Ordner-Aktionen').press('Enter');
	await button('Ordner löschen', dialog()).press('Enter');
	await button('Endgültig löschen').press('Enter');
	await expect(heading('Alle Einträge')).toBeFocused();
});

async function noSidewaysScroll() {
	expect(
		await page.evaluate(
			() =>
				document.documentElement.scrollWidth <=
				document.documentElement.clientWidth
		)
	).toBe(true);
}

test('drops the columns on small screens', async () => {
	await addBookmark('x'.repeat(300), 'example.com');
	for (const width of [1440, 1000, 700]) {
		await page.setViewportSize({ width, height: 900 });
		await expect(nav()).toBeVisible({ visible: width > 760 });
		await expect(detail()).toBeVisible({ visible: width > 1060 });
		await noSidewaysScroll();
	}

	// Detail and sidebar as dialogs
	await list().locator('li button[data-row]').click();
	await expect(button('Bearbeiten', dialog())).toBeVisible();
	await noSidewaysScroll();
	await button('Bearbeiten', dialog()).click();
	await field('Titel', dialog()).fill('Short');
	await button('Speichern', dialog()).click();
	await expect(heading('Short', dialog())).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(row('Short')).toBeFocused();

	await row('Short').click();
	await button('Verschieben', dialog()).click();
	await expect(heading('„Short“ verschieben')).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(button('Verschieben', dialog())).toBeFocused();
	await button('Löschen', dialog()).click();
	await button('Endgültig löschen').click();
	// Both close at once
	await expect(dialog()).toHaveCount(0);
	await expect(heading('Alle Einträge')).toBeFocused();

	await button('Menü').click();
	await button('Ordner anlegen', nav()).click();
	await field('Name').fill('Docs');
	await page.keyboard.press('Escape');
	await expect(button('Menü')).toBeFocused();

	await button('Menü').click();
	await side('Notizen').click();
	await expect(dialog()).toBeHidden();
	await expect(heading('Notizen')).toBeVisible();
	await expect(button('Sperren')).toBeVisible();
});

// Only for the review, against the design screens
test('takes screenshots', async () => {
	const dir = process.env.EVIDENCE;
	test.skip(!dir, 'EVIDENCE names no folder');
	// Creating 200 entries takes a while
	test.setTimeout(300_000);
	await mkdir(dir!, { recursive: true });
	const shot = async (name: string) => {
		for (const colorScheme of ['light', 'dark'] as const) {
			await page.emulateMedia({ colorScheme });
			// Transitions of the dialogs
			await page.waitForTimeout(300);
			await page.screenshot({
				path: `${dir}/${name}-${colorScheme}.png`,
			});
		}
	};

	await shot('Main-leer');
	await addFolder('Entwicklung');
	await side('Entwicklung').click();
	await folderAction('Unterordner anlegen');
	await field('Name').fill('Infrastruktur');
	await button('Ordner anlegen', dialog()).click();
	await addFolder('Privat');
	await addBookmark(
		'Caddy: Reverse Proxy',
		'https://caddyserver.com/docs/caddyfile/directives/reverse_proxy',
		'Entwicklung / Infrastruktur'
	);
	await addBookmark(
		'Web Crypto API',
		'https://developer.mozilla.org/docs/Web/API/Web_Crypto_API',
		'Entwicklung'
	);
	await addNote(
		'Umzug web-01\n1. DNS-TTL auf 300 senken\n2. Dump ziehen und einspielen'
	);
	await side('Alle Einträge').click();
	await row('Caddy: Reverse Proxy').click();
	await shot('Main');
	for (const width of [1000, 700]) {
		await page.setViewportSize({ width, height: 900 });
		await shot(`Main-${width}`);
	}
	await button('Menü').click();
	await shot('Main-700-drawer');
	await page.keyboard.press('Escape');
	await page.setViewportSize({ width: 1440, height: 900 });

	await button('Neu').click();
	await shot('Neu');
	await page.keyboard.press('Escape');
	await side('Infrastruktur').click();
	await button('Ordner-Aktionen').click();
	await shot('Ordner-Menue');
	await page.keyboard.press('Escape');
	await button('Ordner anlegen', nav()).click();
	await field('Name').fill('Monitoring');
	await shot('Ordner-anlegen');
	await page.keyboard.press('Escape');
	await folderAction('Ordner löschen');
	await expect(button('Endgültig löschen')).toBeEnabled();
	await shot('Ordner-loeschen');
	await page.keyboard.press('Escape');
	await side('Alle Einträge').click();
	await row('Caddy: Reverse Proxy').click();
	await button('Verschieben', detail()).click();
	await shot('Verschieben');
	await page.keyboard.press('Escape');

	await addBookmark('Unteilbar'.repeat(30), 'example.com/' + 'a'.repeat(300));
	await shot('Main-long-title');
	await page.setViewportSize({ width: 700, height: 900 });
	await shot('Main-long-title-700');
	await page.setViewportSize({ width: 1440, height: 900 });

	for (let i = 1; i <= 196; i++)
		await addBookmark(`Link ${i}`, `example.com/${i}`);
	await expect(side('Alle Einträge')).toHaveText(/200$/);
	await shot('Main-200');
});

test('takes the English screenshot', async () => {
	const dir = process.env.EVIDENCE;
	test.skip(!dir, 'EVIDENCE names no folder');
	await context.close();
	await start('en-US');
	page = await openPage();
	await page.getByLabel('Master password').fill('correct horse battery');
	await page.getByRole('button', { name: 'Unlock' }).click();
	await button('New').click();
	await field('Title').fill('Caddy: Reverse Proxy');
	await field('Address').fill('https://caddyserver.com/docs');
	await button('Save').click();
	await expect(dialog()).toBeHidden();
	await page.screenshot({ path: `${dir}/Main-en-light.png` });
	await page.emulateMedia({ colorScheme: 'dark' });
	await page.screenshot({ path: `${dir}/Main-en-dark.png` });
});
