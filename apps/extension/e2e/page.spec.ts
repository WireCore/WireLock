import {
	expect,
	test,
	type BrowserContext,
	type Page,
	type Locator,
} from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	alertOf,
	createVault,
	holdReading,
	launchExtension,
	openApp,
	openPopup,
	seed,
	PASSWORD,
} from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const SAVE_FAILED =
	'Das Speichern hat nicht geklappt. Deine Eingabe bleibt stehen.';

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
	root.getByRole('navigation', { name: 'Einträge und Tresore' });
// A sidebar entry, by its own text
const side = (name: string, root: Page = page) =>
	nav(root)
		.getByRole('button')
		.filter({ has: root.getByText(name, { exact: true }) });
const list = (root: Page = page) => root.getByRole('region', { name: 'Liste' });
const row = (title: string, root: Page = page) =>
	list(root)
		.locator('li button[data-row]')
		.filter({ has: root.getByText(title, { exact: true }) });
const detail = (root: Page = page) =>
	root.getByRole('complementary', { name: 'Eintrag' });
const heading = (name: string, root: Page | Locator = page) =>
	root.getByRole('heading', { name, exact: true });
const dialog = (root: Page = page) =>
	root.getByRole('dialog').or(root.getByRole('alertdialog'));

const storedCount = () =>
	page.evaluate(async () => {
		const all = await chrome.storage.local.get(null);
		return Object.keys(all).filter((k) => k.startsWith('wl1:item:')).length;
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
	await dialog()
		.getByLabel('Art des Eintrags')
		.getByText('Notiz', { exact: true })
		.click();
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
	await expect(row('Changed')).toBeHidden();
	await expect(dialog()).toHaveCount(0);
	await expect(page.getByText('Noch nichts gespeichert')).toBeHidden();
	// The folder and the entry in the trash
	expect(await storedCount()).toBe(2);
});

test('keeps a note on a bookmark, also when moved', async () => {
	await addFolder('Docs');
	await button('Neu').click();
	await field('Adresse', dialog()).fill('example.com');
	await field('Notiz', dialog().locator('form')).fill(
		'first line\nsecond line'
	);
	await button('Speichern', dialog()).click();
	await expect(dialog()).toBeHidden();
	const note = () => detail().getByRole('paragraph');
	// Line breaks stay
	await expect(note()).toHaveText('first line\nsecond line', {
		useInnerText: true,
	});

	await button('Verschieben', detail()).click();
	await field('Ordner', dialog()).selectOption({ label: 'Docs' });
	await button('Verschieben', dialog()).click();
	await expect(dialog()).toBeHidden();
	await expect(note()).toContainText('second line');

	await button('Bearbeiten', detail()).click();
	await field('Notiz', detail()).fill('changed');
	await button('Speichern', detail()).click();
	await expect(note()).toHaveText('changed');

	await button('Bearbeiten', detail()).click();
	await field('Notiz', detail()).fill('');
	await button('Speichern', detail()).click();
	await expect(button('Bearbeiten', detail())).toBeVisible();
	await expect(note()).toHaveCount(0);
});

test('gives a note a title and takes it away again', async () => {
	await button('Neu').click();
	await dialog().getByLabel('Art des Eintrags').getByText('Notiz').click();
	await field('Titel', dialog()).fill('Move');
	await button('Speichern', dialog()).click();
	await expect(dialog()).toBeHidden();
	await expect(heading('Move', detail())).toBeVisible();
	await expect(detail().getByRole('paragraph')).toHaveCount(0);

	await button('Bearbeiten', detail()).click();
	await field('Notiz', detail()).fill('web-01');
	await button('Speichern', detail()).click();
	await expect(row('Move')).toContainText('web-01');

	await button('Bearbeiten', detail()).click();
	await field('Titel', detail()).fill('');
	await button('Speichern', detail()).click();
	await expect(heading('web-01', detail())).toBeVisible();
});

test('asks before leaving a changed note field or note title', async () => {
	await addNote('text');
	await addBookmark('Example', 'example.com');
	for (const [title, label] of [
		['Example', 'Notiz'],
		['text', 'Titel'],
	]) {
		await row(title).click();
		await button('Bearbeiten', detail()).click();
		await field(label, detail()).fill('typed');
		await side('Alle Einträge').click();
		await discard().click();
		await expect(field(label, detail())).toBeHidden();
	}
});

test('reaches the fields by keyboard in the order they show', async () => {
	const tab = async (...fields: Locator[]) => {
		for (const next of fields) {
			await page.keyboard.press('Tab');
			await expect(next).toBeFocused();
		}
	};
	const form = () => dialog().locator('form');

	await button('Neu').click();
	await expect(field('Titel', form())).toBeFocused();
	await tab(
		field('Adresse', form()),
		field('Ordner', form()),
		field('Tags', form()),
		field('Notiz', form()),
		button('Speichern', form())
	);
	await dialog().getByLabel('Art des Eintrags').getByText('Notiz').click();
	await field('Titel', form()).focus();
	await tab(
		field('Notiz', form()),
		field('Ordner', form()),
		field('Tags', form()),
		button('Speichern', form())
	);

	// A new note starts in the text, below its title
	await button('Abbrechen', form()).click();
	await side('Notizen').click();
	await button('Neu').click();
	await expect(field('Notiz', form())).toBeFocused();
	await page.keyboard.press('Shift+Tab');
	await expect(field('Titel', form())).toBeFocused();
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
	// The depth is not only the indent
	await expect(side('Old')).toHaveAccessibleName(/^Work \/ Old 0$/);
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
		page.getByText(
			'Der Ordner kommt mit seinen 3 Einträgen in den Papierkorb. 30 Tage lang kannst du ihn vollständig wiederherstellen.'
		)
	).toBeVisible();
	await button('In den Papierkorb', dialog()).click();

	await expect(heading('Alle Einträge')).toBeVisible();
	await expect(side('Archive')).toBeHidden();
	await expect(side('Papierkorb')).toContainText('1');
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

test('opens the links of a folder from its menu in the sidebar', async () => {
	await addFolder('Docs');
	const menu = page.getByRole('menuitem', { name: 'In Fenster öffnen' });
	await side('Docs').click({ button: 'right' });
	// Nothing to open yet
	await expect(menu).toBeHidden();

	await addBookmark('First', 'example.com/1', 'Docs');
	await addBookmark('Elsewhere', 'example.com/2');
	await addBookmark('Second', 'example.com/3', 'Docs');
	await page.evaluate(() => {
		chrome.windows.create = ((options: { url: string[] }) => {
			document.body.dataset.opened = options.url.join(' ');
			return Promise.resolve({});
		}) as typeof chrome.windows.create;
	});
	await side('Docs').click({ button: 'right' });
	await menu.click();

	await expect(page.locator('body')).toHaveAttribute(
		'data-opened',
		'https://example.com/1 https://example.com/3'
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

	// A drag has no input which could stay
	await row('Example').dragTo(side('Docs'));
	await expect(
		page.getByText('Das Verschieben hat nicht geklappt.', { exact: true })
	).toBeVisible();

	await button('Neu').click();
	await field('Adresse', dialog()).fill('example.org');
	await button('Speichern', dialog()).click();
	await expect(dialog().getByRole('alert')).toContainText(SAVE_FAILED);
	await expect(field('Adresse', dialog())).toHaveValue('example.org');
});

// Every read fails until the returned function is called: a late reload would
// use up a single failure
async function breakReading() {
	await page.evaluate(() => {
		const get = chrome.storage.local.get.bind(chrome.storage.local);
		Object.assign(window, {
			repair: () => (chrome.storage.local.get = get),
		});
		chrome.storage.local.get = () => Promise.reject(new Error('gone'));
	});
	return () =>
		page.evaluate(() => (window as unknown as { repair(): void }).repair());
}

test('offers to read again when moving cannot load', async () => {
	await addBookmark('Example', 'example.com');
	// The list has read it
	await expect(row('Example')).toBeFocused();
	const repair = await breakReading();

	await button('Verschieben', detail()).click();
	await expect(dialog().getByRole('alert')).toContainText(
		'WireLock konnte deine Daten nicht laden.'
	);
	await repair();
	await button('Erneut versuchen', dialog()).click();

	await expect(dialog().getByRole('alert')).toBeHidden();
	await expect(button('Verschieben', dialog())).toBeEnabled();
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

	await expect(heading('First', detail())).toBeVisible();
});

test('shows what another window has changed in the same field', async () => {
	await addBookmark('Example', 'example.com');
	const other = await openPage();
	for (const window of [page, other]) {
		await row('Example', window).click();
		await button('Bearbeiten', detail(window)).click();
	}
	const save = (window: Page) => button('Speichern', detail(window)).click();

	// Another field: both stay
	await field('Notiz', detail(other)).fill('From the other window');
	await save(other);
	await expect(button('Bearbeiten', detail(other))).toBeVisible();
	await field('Titel', detail()).fill('Mine');
	await save(page);
	await expect(heading('Mine', detail())).toBeVisible();
	await expect(detail().getByText('From the other window')).toBeVisible();

	// The same field: nothing is saved before the user knows
	await button('Bearbeiten', detail()).click();
	await button('Bearbeiten', detail(other)).click();
	await field('Titel', detail(other)).fill('Theirs');
	await save(other);
	await expect(row('Theirs')).toBeVisible();
	await field('Titel', detail()).fill('Mine again');
	await field('Adresse', detail()).fill('example.org');
	await save(page);
	const notice = alertOf(page).filter({
		hasText: 'Inzwischen woanders geändert',
	});
	await expect(notice).toContainText('Theirs');
	await expect(field('Titel', detail())).toHaveValue('Mine again');
	await expect(row('Theirs')).toBeVisible();

	// One click takes the other value, the rest stays as typed
	await button('Anderen Stand übernehmen', notice).click();
	await expect(notice).toBeHidden();
	await expect(field('Titel', detail())).toHaveValue('Theirs');
	await expect(field('Adresse', detail())).toHaveValue('example.org');
	await save(page);
	await expect(heading('Theirs', detail())).toBeVisible();
	await expect(detail().getByText('example.org').first()).toBeVisible();

	// Saving once more keeps what was typed
	await button('Bearbeiten', detail(other)).click();
	await button('Bearbeiten', detail()).click();
	await field('Titel', detail()).fill('Third');
	await save(page);
	await expect(row('Third', other)).toBeVisible();
	await field('Titel', detail(other)).fill('Fourth');
	await save(other);
	await expect(alertOf(other).filter({ hasText: 'Third' })).toBeVisible();
	await save(other);
	await expect(row('Fourth')).toBeVisible();
});

test('moves an entry back if the form says so after another window has moved it', async () => {
	await addFolder('Docs');
	await side('Alle Einträge').click();
	await addBookmark('Example', 'example.com');
	const other = await openPage();
	await row('Example').click();
	await button('Bearbeiten', detail()).click();
	await row('Example', other).click();
	await button('Verschieben', detail(other)).click();
	await field('Ordner', dialog(other)).selectOption({ label: 'Docs' });
	await button('Verschieben', dialog(other)).click();
	const folder = field('Ordner', detail());
	await expect(folder.locator('option:checked')).toHaveText('Docs');
	await folder.selectOption({ label: 'Ohne Ordner' });
	await button('Speichern', detail()).click();
	await expect(row('Example')).toContainText('Ohne Ordner');
	await expect(row('Example', other)).toContainText('Ohne Ordner');
});

test('shows what another window has named a folder or a vault', async () => {
	await addFolder('Docs');
	const other = await openPage();
	for (const window of [page, other]) await side('Docs', window).click();
	const rename = async (window: Page, menu: string, from: string) => {
		await button(menu, window).click();
		await button('Umbenennen', dialog(window)).click();
		await expect(field('Name', window)).toHaveValue(from);
	};
	const notice = alertOf(page).filter({
		hasText: 'Inzwischen woanders geändert',
	});
	for (const [menu, start, theirs] of [
		['Ordner-Aktionen', 'Docs', 'Papers'],
		['Tresor-Aktionen', 'Privat', 'Home'],
	]) {
		for (const window of [page, other]) {
			await side(start, window).click();
			await rename(window, menu, start);
		}
		await field('Name', other).fill(theirs);
		await button('Speichern', dialog(other)).click();
		await expect(dialog(other)).toBeHidden();
		await field('Name').fill('Mine');
		await button('Speichern', dialog()).click();
		await expect(notice).toContainText(theirs);
		await expect(field('Name')).toHaveValue('Mine');
		await button('Anderen Stand übernehmen', notice).click();
		await expect(field('Name')).toHaveValue(theirs);
		await button('Speichern', dialog()).click();
		await expect(dialog()).toBeHidden();
		await expect(side(theirs)).toBeVisible();
	}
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
	await expect(row('Example')).toBeHidden();

	await expect(field('Titel', detail())).toHaveValue('Still typing');
});

test('keeps nothing of the page after locking', async () => {
	await addFolder('Secretfolder');
	await addBookmark('Secret', 'example.com', 'Secretfolder');
	await side('Secretfolder').click();
	await folderAction('Ordner löschen');
	await expect(dialog()).toBeVisible();
	const other = await openPage();

	await button('Sperren', other).click();

	await expect(page.getByText('WireLock ist gesperrt')).toBeVisible();
	await expect(dialog()).toHaveCount(0);
	await expect(page.locator('body')).not.toContainText(/Secret/);
});

test('leads to the settings and back', async () => {
	await button('Einstellungen', nav()).click();
	await expect(heading('Einstellungen')).toBeVisible();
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

	await button('Ordner anlegen', nav()).press('Enter');
	await press('Escape');
	await expect(button('Ordner anlegen', nav())).toBeFocused();

	await button('Löschen', detail()).press('Enter');
	await expect(heading('Alle Einträge')).toBeFocused();

	await button('Ordner anlegen', nav()).press('Enter');
	await type('Docs');
	await press('Enter');
	await side('Docs').press('Enter');
	await button('Ordner-Aktionen').press('Enter');
	await button('Ordner löschen', dialog()).press('Enter');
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

	// No row is marked while no detail shows
	await page.setViewportSize({ width: 1000, height: 900 });
	await expect(list().locator('[aria-current]')).toHaveCount(0);
	await page.setViewportSize({ width: 700, height: 900 });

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

const question = () =>
	page.getByRole('alertdialog', { name: 'Änderungen verwerfen?' });
const keep = () => button('Weiter bearbeiten', question());
const discard = () => button('Verwerfen', question());

async function editTitle(value: string, root: Locator = detail()) {
	await button('Bearbeiten', root).click();
	await field('Titel', root).fill(value);
}

async function twoBookmarks() {
	await addBookmark('First', 'example.com/1');
	await addBookmark('Second', 'example.com/2');
	await row('First').click();
}

for (const [name, leave, arrived] of [
	[
		'another row',
		() => row('Second').click(),
		() => heading('Second', detail()),
	],
	['the sidebar', () => side('Notizen').click(), () => heading('Notizen')],
	[
		'the settings',
		() => button('Einstellungen', nav()).click(),
		() => heading('Einstellungen'),
	],
] as const) {
	test(`asks before leaving a changed form for ${name}`, async () => {
		await twoBookmarks();
		await editTitle('Typed');

		await leave();
		await expect(keep()).toBeFocused();
		await expect(question()).toContainText(
			'Deine Eingabe ist noch nicht gespeichert.'
		);
		await keep().click();
		await expect(field('Titel', detail())).toBeFocused();
		await expect(field('Titel', detail())).toHaveValue('Typed');

		await leave();
		await discard().click();
		await expect(arrived()).toBeVisible();
		await expect(field('Titel', detail())).toBeHidden();
	});
}

test('asks nothing when nothing was changed', async () => {
	await twoBookmarks();
	await button('Bearbeiten', detail()).click();
	await field('Titel', detail()).fill('Typed');
	await field('Titel', detail()).fill('First');
	await row('Second').click();
	await expect(heading('Second', detail())).toBeVisible();

	await button('Neu').click();
	await page.keyboard.press('Escape');
	await expect(dialog()).toHaveCount(0);

	await page.setViewportSize({ width: 1000, height: 900 });
	await row('First').click();
	await button('Bearbeiten', dialog()).click();
	await page.keyboard.press('Escape');
	await expect(dialog()).toHaveCount(0);
});

test('discards without a question on cancel', async () => {
	await addBookmark('Example', 'example.com');
	await editTitle('Typed');
	await button('Abbrechen', detail()).click();
	await expect(heading('Example', detail())).toBeVisible();

	await button('Neu').click();
	await field('Titel', dialog()).fill('Typed');
	await button('Abbrechen', dialog()).click();
	await expect(dialog()).toHaveCount(0);
});

test('asks before closing a changed new entry', async () => {
	const newEntry = () => page.getByRole('dialog', { name: 'Neuer Eintrag' });
	await button('Neu').click();
	await newEntry()
		.getByLabel('Art des Eintrags')
		.getByText('Notiz', { exact: true })
		.click();
	await field('Notiz', newEntry().locator('form')).fill('Keep me');

	await page.keyboard.press('Escape');
	await keep().click();
	await expect(field('Notiz', newEntry().locator('form'))).toBeFocused();
	await expect(field('Notiz', newEntry().locator('form'))).toHaveValue(
		'Keep me'
	);
	await button('Schließen', newEntry()).click();
	await discard().click();

	await expect(dialog()).toHaveCount(0);
	await expect(button('Neu')).toBeFocused();
});

test('asks before closing a changed detail dialog', async () => {
	await addBookmark('Example', 'example.com');
	await page.setViewportSize({ width: 1000, height: 900 });
	await row('Example').click();
	const entry = () => page.getByRole('dialog', { name: 'Eintrag' });
	await editTitle('Typed', entry());

	await page.keyboard.press('Escape');
	await keep().click();
	await expect(field('Titel', entry())).toBeFocused();
	await button('Schließen', entry()).click();
	await expect(question()).toBeVisible();
	await discard().click();

	await expect(dialog()).toHaveCount(0);
	await expect(row('Example')).toBeFocused();
});

test('keeps a changed form over deleting a folder and a new entry', async () => {
	await addBookmark('Example', 'example.com');
	await addFolder('Docs');
	await side('Docs').click();
	await side('Alle Einträge').click();
	await editTitle('Typed');

	await button('Neu').click();
	await field('Adresse', dialog()).fill('example.org');
	await button('Speichern', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await expect(field('Titel', detail())).toHaveValue('Typed');

	await side('Docs').click();
	await discard().click();
	await expect(row('Example')).toBeHidden();
	await side('Alle Einträge').click();
	await row('Example').click();
	await side('Docs').click();
	await addBookmark('Inside', 'example.net');
	await editTitle('Typed again');
	await folderAction('Ordner löschen');
	await button('In den Papierkorb', dialog()).click();

	await expect(dialog()).toHaveCount(0);
	await expect(field('Titel', detail())).toHaveValue('Typed again');
});

test('keeps a move made while editing', async () => {
	await addFolder('Docs');
	await addBookmark('Example', 'example.com');
	await editTitle('Changed');
	await row('Example').dragTo(side('Docs'));
	await expect(side('Docs')).toHaveText(/1$/);

	await button('Speichern', detail()).click();

	await expect(heading('Changed', detail())).toBeVisible();
	await expect(side('Docs')).toHaveText(/1$/);
});

test('closes the detail dialog after cancelling a deleted entry', async () => {
	await twoBookmarks();
	const other = await openPage();
	await page.setViewportSize({ width: 1000, height: 900 });
	await row('Second').click();
	await button('Bearbeiten', dialog()).click();
	await row('Second', other).click();
	await other
		.getByRole('complementary')
		.getByRole('button', { name: 'Löschen' })
		.click();
	await expect(list().getByText('Second')).toHaveCount(0);

	await button('Abbrechen', dialog()).click();

	await expect(dialog()).toHaveCount(0);
	await expect(heading('Alle Einträge')).toBeFocused();
});

test('keeps the input while resizing and focuses the row after', async () => {
	await twoBookmarks();
	await editTitle('Typed');

	await page.setViewportSize({ width: 1000, height: 900 });
	await expect(field('Titel', detail())).toHaveValue('Typed');
	// The sidebar is a drawer now; it closes for the question
	await page.setViewportSize({ width: 700, height: 900 });
	await button('Menü').click();
	await side('Notizen').click();
	await keep().click();
	await expect(field('Titel', detail())).toBeFocused();
	await page.setViewportSize({ width: 1000, height: 900 });
	await button('Speichern', detail()).click();

	await expect(detail()).toBeHidden();
	await expect(row('Typed')).toBeFocused();
});

test('does not reopen the drawer after widening', async () => {
	await page.setViewportSize({ width: 700, height: 900 });
	await button('Menü').click();
	await expect(nav()).toBeVisible();
	await page.setViewportSize({ width: 1000, height: 900 });
	await expect(dialog()).toHaveCount(0);
	await page.setViewportSize({ width: 700, height: 900 });

	await expect(button('Menü')).toBeVisible();
	await expect(dialog()).toHaveCount(0);
});

test('stays in the kind switch when it is used by keyboard', async () => {
	await button('Neu').click();
	await expect(field('Titel', dialog())).toBeFocused();
	const bookmark = dialog().getByRole('radio', { name: 'Lesezeichen' });
	await bookmark.focus();
	await page.keyboard.press('ArrowRight');

	await expect(dialog().getByRole('radio', { name: 'Notiz' })).toBeFocused();
});

test('follows a shown folder which another window moves or deletes', async () => {
	await addFolder('Work');
	await addFolder('Docs');
	await side('Docs').click();
	await addBookmark('Example', 'example.com');
	const other = await openPage();
	await side('Docs', other).click();
	await button('Ordner-Aktionen', other).click();
	await button('In anderen Ordner verschieben', dialog(other)).click();
	await field('Ordner', dialog(other)).selectOption({ label: 'Work' });
	await button('Verschieben', dialog(other)).click();

	await expect(
		detail().getByText('Work / Docs', { exact: true })
	).toBeVisible();
	await expect(heading('Docs')).toBeVisible();

	await button('Ordner-Aktionen', other).click();
	await button('Ordner löschen', dialog(other)).click();
	await button('In den Papierkorb', other).click();

	await expect(heading('Work')).toBeVisible();
});

test('cannot be left while it saves', async () => {
	await twoBookmarks();
	await editTitle('Typed');
	await page.evaluate(() => {
		chrome.storage.local.set = () => new Promise(() => {});
	});
	await button('Speichern', detail()).click();

	await row('Second').click();
	await side('Notizen').click();
	await button('Einstellungen', nav()).click();

	await expect(dialog()).toHaveCount(0);
	await expect(field('Titel', detail())).toHaveValue('Typed');
	await expect(heading('Alle Einträge')).toBeVisible();

	await page.reload();
	await page.evaluate(() => {
		chrome.storage.local.set = () => new Promise(() => {});
	});
	await button('Neu').click();
	await field('Adresse', dialog()).fill('example.org');
	await button('Speichern', dialog()).click();
	await page.keyboard.press('Escape');

	await expect(field('Adresse', dialog())).toHaveValue('example.org');
	await expect(question()).toBeHidden();
});

test('takes the question away when locked', async () => {
	await twoBookmarks();
	await editTitle('Secret');
	await row('Second').click();
	await expect(question()).toBeVisible();
	const other = await openPage();

	await button('Sperren', other).click();

	await expect(page.getByText('WireLock ist gesperrt')).toBeVisible();
	await expect(dialog()).toHaveCount(0);
	await expect(page.locator('body')).not.toContainText(/Secret/);
});

const folderIn = (id: string, name: string, parentId: string | null) => ({
	id,
	type: 'folder',
	name,
	parentId,
	createdAt: 0,
});

for (const [name, action, submit] of [
	['moving', 'In anderen Ordner verschieben', 'Verschieben'],
	['renaming', 'Umbenennen', 'Speichern'],
] as const) {
	test(`leaves a cycle of folders by ${name} one of them`, async () => {
		await seed(page, [
			folderIn('a', 'Left', 'b'),
			folderIn('b', 'Right', 'a'),
		]);
		await side('Left').click();
		await folderAction(action);
		await expect(dialog().locator('select')).toHaveValue('');

		await button(submit, dialog()).click();

		await expect(dialog()).toHaveCount(0);
		await expect(side('Left')).not.toContainText('/');
		await expect(side('Right')).toContainText('Left /');
	});
}

test('saves a folder although the entries could not be read before', async () => {
	await button('Sperren').click();
	await field('Master-Passwort').fill(PASSWORD);
	// Only the entries are read under this lock
	await page.evaluate(() => {
		const { locks } = navigator;
		const request = locks.request.bind(locks);
		Object.assign(window, { repair: () => (locks.request = request) });
		locks.request = ((name: string, task: LockGrantedCallback<unknown>) =>
			name === 'wirelock-items'
				? Promise.reject(new Error('gone'))
				: request(name, task)) as typeof locks.request;
	});
	await button('Entsperren').click();
	await button('Ordner anlegen', nav()).click();
	await field('Name').fill('Kept');
	await button('Ordner anlegen', dialog()).click();
	await expect(dialog().getByRole('alert')).toContainText(SAVE_FAILED);
	await expect(field('Name')).toHaveValue('Kept');

	await page.evaluate(() =>
		(window as unknown as { repair(): void }).repair()
	);
	await button('Ordner anlegen', dialog()).click();

	await expect(dialog()).toHaveCount(0);
	await expect(side('Kept')).toBeVisible();
});

test('counts, shows and deletes an unreadable entry', async () => {
	await addBookmark('Broken', 'https://broken.example');
	await expect(row('Broken')).toBeVisible();
	const key = await page.evaluate(async () => {
		const all = await chrome.storage.local.get(null);
		const [found, record] = Object.entries(all).find(([k]) =>
			k.startsWith('wl1:item:')
		)!;
		await chrome.storage.local.set({
			[found]: { ...(record as object), d: 'damaged' },
		});
		return found;
	});

	const unreadable = row('Unlesbarer Eintrag');
	await expect(unreadable).toBeVisible();
	await expect(side('Alle Einträge')).toHaveText(/1$/);
	await expect(unreadable.locator('xpath=ancestor::li')).not.toHaveAttribute(
		'draggable',
		'true'
	);
	await unreadable.click();
	await expect(heading('Unlesbarer Eintrag', detail())).toBeVisible();
	await expect(detail()).toContainText(
		'Die Daten sind beschädigt oder mit einem anderen Schlüssel gespeichert. WireLock behält sie, bis du sie selbst löschst.'
	);
	await expect(button('Bearbeiten', detail())).toHaveCount(0);
	await expect(button('Verschieben', detail())).toHaveCount(0);
	await button('Erneut versuchen', detail()).click();
	await expect(unreadable).toBeVisible();

	await button('Löschen', detail()).click();
	await button('Endgültig löschen', dialog()).click();

	await expect(dialog()).toHaveCount(0);
	await expect(unreadable).toHaveCount(0);
	expect(
		await page.evaluate((k) => chrome.storage.local.get(k), key)
	).toEqual({});
});

test('leads on to the buttons of an entry which reads again', async () => {
	await addBookmark('Broken', 'https://broken.example');
	await expect(row('Broken')).toBeVisible();
	// Only this page reads it damaged, from the next change on
	await page.evaluate(async () => {
		const area = chrome.storage.local;
		const get = area.get.bind(area);
		const [damaged] = Object.keys(await get(null)).filter((k) =>
			k.startsWith('wl1:item:')
		);
		Object.assign(window, { repair: () => (area.get = get) });
		area.get = (async (keys: null) =>
			Object.fromEntries(
				Object.entries(await get(keys)).map(([key, value]) => [
					key,
					key === damaged
						? { ...(value as object), d: 'damaged' }
						: value,
				])
			)) as typeof area.get;
	});
	await addFolder('Docs');
	await row('Unlesbarer Eintrag').click();
	await page.evaluate(() =>
		(window as unknown as { repair(): void }).repair()
	);

	await button('Erneut versuchen', detail()).click();

	await expect(button('Bearbeiten', detail())).toBeFocused();
});

test('keeps the folder of a moved entry which has not arrived', async () => {
	await seed(page, [
		{
			id: 'a',
			type: 'bookmark',
			title: 'Child',
			url: 'https://example.com',
			parentId: 'gone',
			createdAt: 0,
		},
	]);
	await row('Child').click();
	await button('Verschieben', detail()).click();
	await button('Verschieben', dialog()).click();
	await expect(dialog()).toHaveCount(0);

	await seed(page, [folderIn('gone', 'Parent', null)]);

	await expect(side('Parent')).toContainText('1');
});

test('closes the dialog of an unreadable entry which turns out a folder', async () => {
	await page.setViewportSize({ width: 900, height: 800 });
	await addBookmark('Other', 'https://other.example');
	await seed(page, [folderIn('f', 'Folder', null)]);
	const damaged = await page.evaluate(async () => {
		const data = await chrome.storage.local.get('wl1:item:f');
		const [record] = Object.values(data) as object[];
		await chrome.storage.local.set({
			'wl1:item:f': { ...record, d: 'damaged' },
		});
		return data;
	});
	await row('Unlesbarer Eintrag').click();
	await expect(dialog()).toBeVisible();

	await page.evaluate((data) => chrome.storage.local.set(data), damaged);

	await expect(side('Folder')).toBeVisible();
	await expect(dialog()).toHaveCount(0);
});

test('keeps the place of a folder whose dialog could not read the entries', async () => {
	await addFolder('Parent');
	await side('Parent').click();
	await folderAction('Unterordner anlegen');
	await field('Name').fill('Child');
	await button('Ordner anlegen', dialog()).click();
	await side('Child').click();
	const repair = await breakReading();
	const failed = page.waitForEvent('console', (m) => m.type() === 'error');

	await folderAction('Umbenennen');
	await failed;
	await repair();
	await field('Name').fill('Renamed');
	await button('Speichern', dialog()).click();

	await expect(dialog()).toHaveCount(0);
	await expect(side('Renamed')).toContainText('Parent /');
});

// What the browser asks before it closes or reloads the page
const asksBeforeClosing = () =>
	page.evaluate(
		() =>
			!window.dispatchEvent(
				new Event('beforeunload', { cancelable: true })
			)
	);

test('has the browser ask before closing over changed input', async () => {
	await addBookmark('Example', 'example.com');
	await button('Bearbeiten', detail()).click();
	expect(await asksBeforeClosing()).toBe(false);
	await field('Titel', detail()).fill('Typed');
	await expect.poll(asksBeforeClosing).toBe(true);
	await button('Abbrechen', detail()).click();
	await expect.poll(asksBeforeClosing).toBe(false);

	await button('Neu').click();
	expect(await asksBeforeClosing()).toBe(false);
	await field('Adresse', dialog()).fill('example.org');
	await expect.poll(asksBeforeClosing).toBe(true);
	await page.keyboard.press('Escape');
	await discard().click();
	await expect.poll(asksBeforeClosing).toBe(false);

	await editTitle('Typed');
	await button('Sperren').click();
	await expect(page.getByText('WireLock ist gesperrt')).toBeVisible();
	expect(await asksBeforeClosing()).toBe(false);
});

test('keeps a changed form while another window moves the vault', async () => {
	await addBookmark('Example', 'example.com');
	await editTitle('Typed');
	const other = await openPage();

	await button('Einstellungen', nav(other)).click();
	await button('Umziehen', other).click();
	await button('Umziehen', dialog(other)).click();
	await expect(dialog(other)).toHaveCount(0);

	await expect(page.getByText('Browsercloud')).toBeVisible();
	await expect(field('Titel', detail())).toHaveValue('Typed');
	await button('Speichern', detail()).click();
	await expect(heading('Typed', detail())).toBeVisible();
	await expect(row('Typed')).toBeVisible();
	expect(
		await page.evaluate(async () =>
			Object.keys(await chrome.storage.local.get(null)).filter((k) =>
				k.startsWith('wl1:')
			)
		)
	).toEqual([]);
});

async function addVault(name: string) {
	await button('Neuer Tresor', nav()).click();
	await field('Name', dialog()).fill(name);
	await button('Tresor anlegen', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await expect(side(name)).toBeVisible();
}

async function vaultAction(name: string) {
	await button('Tresor-Aktionen').click();
	await button(name, dialog()).click();
}

// What the detail says of the place: vault and folder
const places = () => detail().getByRole('definition');

test('creates, renames and deletes a vault', async () => {
	await addBookmark('Private', 'example.com');
	await side('Privat').click();
	await expect(heading('Privat')).toBeVisible();
	await button('Tresor-Aktionen').click();
	// The last one stays
	await expect(button('Umbenennen', dialog())).toBeVisible();
	await expect(button('Tresor löschen', dialog())).toHaveCount(0);
	await page.keyboard.press('Escape');

	await button('Neuer Tresor', nav()).click();
	await expect(dialog()).toContainText(
		'Jeder Tresor hat einen eigenen Schlüssel.'
	);
	await field('Name', dialog()).fill('  ');
	await expect(button('Tresor anlegen', dialog())).toBeDisabled();
	await field('Name', dialog()).fill('x'.repeat(70));
	await expect(field('Name', dialog())).toHaveValue('x'.repeat(60));
	await button('Abbrechen', dialog()).click();
	await expect(button('Neuer Tresor', nav())).toBeFocused();

	await addVault(' Work ');
	await side('Work').click();
	await addFolder('Docs');
	await addBookmark('Example', 'example.org');
	await expect(side('Work')).toHaveText(/1$/);
	await expect(side('Privat')).toHaveText(/1$/);
	await expect(row('Private')).toBeHidden();
	await expect(row('Example')).toContainText('Work / Ohne Ordner');

	await vaultAction('Umbenennen');
	await field('Name', dialog()).fill('Office');
	await button('Speichern', dialog()).click();
	await expect(heading('Office')).toBeVisible();
	await expect(button('Tresor-Aktionen')).toBeFocused();

	await vaultAction('Tresor löschen');
	await expect(dialog()).toContainText(
		'Der Tresor wird mit 2 Einträgen und Ordnern gelöscht. Das lässt sich nicht rückgängig machen.'
	);
	const confirm = field('Tippe zur Bestätigung: Office', dialog());
	await confirm.fill('Work');
	await expect(button('Endgültig löschen')).toBeDisabled();
	await confirm.fill('Office');
	await button('Endgültig löschen').click();

	await expect(heading('Alle Einträge')).toBeFocused();
	await expect(side('Office')).toHaveCount(0);
	await expect(row('Private')).toBeVisible();
	await expect(row('Example')).toHaveCount(0);
	expect(await storedCount()).toBe(1);
});

test('offers no choice of a vault while there is only one', async () => {
	const choice = () => page.getByLabel('Tresor', { exact: true });
	await addFolder('Docs');
	await addBookmark('Example', 'example.com');
	await expect(places()).toHaveCount(2);
	await expect(row('Example')).not.toContainText('Privat');
	for (const open of [
		() => button('Neu').click(),
		() => button('Ordner anlegen', nav()).click(),
		() => button('Verschieben', detail()).click(),
	]) {
		await open();
		await expect(dialog().locator('select')).toHaveCount(1);
		await expect(choice()).toHaveCount(0);
		await button('Abbrechen', dialog()).click();
	}
});

test('moves entries between vaults by dialog and by dragging', async () => {
	await addFolder('Home');
	await addVault('Work');
	await side('Work').click();
	await addFolder('Docs');

	// Into the vault shown, a note with a title
	await button('Neu').click();
	await dialog().getByLabel('Art des Eintrags').getByText('Notiz').click();
	await expect(
		field('Tresor', dialog()).locator('option:checked')
	).toHaveText('Work');
	await expect(field('Ordner', dialog()).locator('option')).toHaveText([
		'Ohne Ordner',
		'Docs',
	]);
	await field('Titel', dialog()).fill('Heading');
	await field('Notiz', dialog().locator('form')).fill('note text');
	await field('Ordner', dialog()).selectOption({ label: 'Docs' });
	await button('Speichern', dialog()).click();
	await expect(places().nth(0)).toHaveText('Work');
	await expect(places().nth(1)).toHaveText('Docs');

	await button('Verschieben', detail()).click();
	await expect(
		field('Ordner', dialog()).locator('option:checked')
	).toHaveText('Docs');
	await field('Tresor', dialog()).selectOption({ label: 'Privat' });
	await expect(field('Ordner', dialog())).toHaveValue('');
	await expect(field('Ordner', dialog()).locator('option')).toHaveText([
		'Ohne Ordner',
		'Home',
	]);
	await field('Ordner', dialog()).selectOption({ label: 'Home' });
	await button('Verschieben', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await side('Home').click();
	await expect(heading('Heading', detail())).toBeVisible();
	await expect(detail().getByRole('paragraph')).toHaveText('note text');
	await expect(places().nth(0)).toHaveText('Privat');
	await expect(places().nth(1)).toHaveText('Home');

	// Onto a folder of the other vault, a bookmark with a note
	await side('Privat').click();
	await button('Neu').click();
	await field('Titel', dialog()).fill('Example');
	await field('Adresse', dialog()).fill('example.com');
	await field('Notiz', dialog().locator('form')).fill('about it');
	await button('Speichern', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await row('Example').dragTo(side('Docs'));
	await expect(side('Docs')).toHaveText(/1$/);
	await expect(row('Example')).toHaveCount(0);
	await row('Heading').dragTo(side('Docs'));
	await expect(side('Docs')).toHaveText(/2$/);

	// Onto a vault: to its top level, there and back
	await side('Work').click();
	for (const [title, text] of [
		['Example', 'about it'],
		['Heading', 'note text'],
	]) {
		await row(title).dragTo(side('Work'));
		await expect(row(title)).toContainText('Work / Ohne Ordner');
		await row(title).dragTo(side('Privat'));
		await expect(row(title)).toHaveCount(0);
		await side('Privat').click();
		await row(title).click();
		await expect(heading(title, detail())).toBeVisible();
		await expect(detail().getByRole('paragraph')).toHaveText(text);
		await expect(places().nth(1)).toHaveText('Ohne Ordner');
		await side('Work').click();
	}
	expect(await storedCount()).toBe(4);
});

test('moves a folder with its entries into another vault', async () => {
	await addVault('Work');
	await addFolder('Docs');
	await side('Docs').click();
	await addBookmark('Example', 'example.com');
	await expect(side('Work')).toHaveText(/0$/);
	await expect(side('Privat')).toHaveText(/1$/);

	await side('Docs').dragTo(side('Work'));
	await expect(side('Work')).toHaveText(/1$/);
	await expect(heading('Docs')).toBeVisible();
	await expect(places().nth(0)).toHaveText('Work');

	await folderAction('In anderen Tresor oder Ordner verschieben');
	await field('Tresor', dialog()).selectOption({ label: 'Privat' });
	await button('Verschieben', dialog()).click();
	await expect(side('Privat')).toHaveText(/1$/);
	await expect(places().nth(0)).toHaveText('Privat');

	await folderAction('Umbenennen');
	await field('Name', dialog()).fill('Manuals');
	await field('Tresor', dialog()).selectOption({ label: 'Work' });
	await button('Speichern', dialog()).click();
	await expect(side('Work')).toHaveText(/1$/);
	await expect(heading('Manuals')).toBeVisible();
	await expect(row('Example')).toBeVisible();
});

test('changes the vault of an entry in its form', async () => {
	await addVault('Work');
	await addBookmark('Example', 'example.com');
	await button('Bearbeiten', detail()).click();
	await field('Titel', detail()).fill('Changed');
	await field('Tresor', detail()).selectOption({ label: 'Work' });
	await button('Speichern', detail()).click();

	await expect(heading('Changed', detail())).toBeVisible();
	await expect(places().nth(0)).toHaveText('Work');
	expect(await storedCount()).toBe(1);
});

async function deleteVaultElsewhere(name: string) {
	const other = await openPage();
	await side(name, other).click();
	await button('Tresor-Aktionen', other).click();
	await button('Tresor löschen', dialog(other)).click();
	await field(`Tippe zur Bestätigung: ${name}`, dialog(other)).fill(name);
	await button('Endgültig löschen', other).click();
	// An open dialog hides the sidebar: only then it can tell
	await expect(dialog(other)).toHaveCount(0);
	await expect(side(name, other)).toHaveCount(0);
	await other.close();
}
const goesTo = (name: string) =>
	`Diesen Tresor gibt es nicht mehr. Beim nächsten Versuch wird in „${name}“ gespeichert.`;

test('keeps the input when another window deletes the vault', async () => {
	await addVault('Work');
	await side('Work').click();
	await button('Neu').click();
	await field('Titel', dialog()).fill('Kept');
	await field('Adresse', dialog()).fill('example.com');
	await deleteVaultElsewhere('Work');

	await button('Speichern', dialog()).click();
	// With one vault left only the message says where it goes
	await expect(dialog().getByRole('alert')).toHaveText(goesTo('Privat'));
	await expect(field('Tresor', dialog())).toHaveCount(0);
	await expect(field('Titel', dialog())).toHaveValue('Kept');
	expect(await storedCount()).toBe(0);

	await button('Speichern', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await expect(row('Kept')).toBeVisible();
});

test('says in the move and the folder dialog that the vault is gone', async () => {
	await addVault('Work');
	await addVault('Third');
	await addFolder('Docs');
	await addBookmark('Example', 'example.com');

	await button('Verschieben', detail()).click();
	await field('Tresor', dialog()).selectOption({ label: 'Work' });
	await deleteVaultElsewhere('Work');
	await button('Verschieben', dialog()).click();
	const alert = dialog().getByRole('alert');
	await expect(alert).toHaveText(goesTo('Privat'));
	// The message follows the field
	await field('Tresor', dialog()).selectOption({ label: 'Third' });
	await expect(alert).toHaveText(goesTo('Third'));
	await button('Verschieben', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await expect(places().nth(0)).toHaveText('Third');

	await side('Docs').click();
	await folderAction('Umbenennen');
	await field('Name', dialog()).fill('Kept');
	await field('Tresor', dialog()).selectOption({ label: 'Third' });
	await deleteVaultElsewhere('Third');
	await button('Speichern', dialog()).click();
	await expect(alert).toHaveText(goesTo('Privat'));
	await expect(field('Name', dialog())).toHaveValue('Kept');
	await button('Speichern', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await expect(side('Kept')).toBeVisible();
});

test('moves an entry although its chosen folder went to another vault', async () => {
	await addVault('Work');
	await addFolder('Outer');
	await addFolder('Docs');
	await side('Outer').click();
	await addBookmark('Example', 'example.com');
	await button('Verschieben', detail()).click();
	await field('Ordner', dialog()).selectOption({ label: 'Docs' });
	const other = await openPage();
	await side('Docs', other).dragTo(side('Work', other));
	await expect(field('Ordner', dialog())).toHaveValue('');

	await button('Verschieben', dialog()).click();

	await expect(dialog()).toHaveCount(0);
	await expect(side('Outer')).toHaveText(/0$/);
	await side('Alle Einträge').click();
	await expect(row('Example')).toContainText('Privat / Ohne Ordner');
});

test('closes the question when the vault to delete is already gone', async () => {
	await addVault('Work');
	await side('Work').click();
	// This page does not learn of it before the dialog reads
	await page.evaluate(async () => {
		const area = chrome.storage.local;
		const get = area.get.bind(area);
		const before = await get(null);
		Object.assign(window, { repair: () => (area.get = get) });
		area.get = ((keys: null) =>
			keys === null
				? Promise.resolve(before)
				: get(keys)) as typeof area.get;
	});
	await deleteVaultElsewhere('Work');
	await button('Tresor-Aktionen').click();
	await page.evaluate(() =>
		(window as unknown as { repair(): void }).repair()
	);

	await button('Tresor löschen', dialog()).click();

	await expect(dialog()).toHaveCount(0);
	await expect(heading('Alle Einträge')).toBeFocused();
	await expect(side('Privat')).toBeVisible();
});

test('closes the question when the vault is gone on confirming', async () => {
	await addVault('Work');
	await side('Work').click();
	await vaultAction('Tresor löschen');
	await expect(dialog()).toContainText('Der Tresor ist leer.');
	await deleteVaultElsewhere('Work');

	await field('Tippe zur Bestätigung: Work', dialog()).fill('Work');
	await button('Endgültig löschen').click();

	await expect(dialog()).toHaveCount(0);
	await expect(heading('Alle Einträge')).toBeFocused();
});

for (const [name, before] of [
	['before the question', true],
	['on confirming', false],
] as const) {
	test(`does not take a vault which stops opening ${name} for deleted`, async () => {
		await addVault('Work');
		await side('Work').click();
		const damage = () =>
			page.evaluate(async () => {
				const all =
					await chrome.storage.local.get<Record<string, object>>(
						null
					);
				// Of the vault without entries
				const used = Object.entries(all)
					.filter(([k]) => k.startsWith('wl1:item:'))
					.map(([, r]) => Reflect.get(r, 'v') as unknown);
				const [key, record] = Object.entries(all).find(
					([k]) =>
						k.startsWith('wl1:vault:') &&
						!used.includes(k.slice('wl1:vault:'.length))
				)!;
				await chrome.storage.local.set({
					[key]: { ...record, key: 'damaged' },
				});
				return key;
			});
		await side('Privat').click();
		await addBookmark('Example', 'example.com');
		await side('Work').click();
		await button('Tresor-Aktionen').click();
		// The dialog reads what is stored when it opens
		const reads = page.evaluate(() => {
			const { locks } = navigator;
			const request = locks.request.bind(locks);
			const held: (() => void)[] = [];
			Object.assign(window, {
				release: () => {
					locks.request = request;
					held.forEach((go) => go());
				},
			});
			locks.request = ((
				name: string,
				task: LockGrantedCallback<unknown>
			) =>
				new Promise<void>((go) => held.push(go)).then(() =>
					request(name, task)
				)) as typeof locks.request;
		});
		const release = () =>
			page.evaluate(() =>
				(window as unknown as { release(): void }).release()
			);
		await reads;
		if (!before) await release();
		await button('Tresor löschen', dialog()).click();
		if (!before)
			await expect(dialog()).toContainText('Der Tresor ist leer.');
		const key = await damage();
		if (before) await release();
		else {
			await field('Tippe zur Bestätigung: Work', dialog()).fill('Work');
			await button('Endgültig löschen').click();
		}

		await expect(dialog().getByRole('alert')).toHaveText(
			'Das Löschen hat nicht geklappt. Versuch es noch einmal.'
		);
		await expect(dialog()).toBeVisible();
		expect(
			await page.evaluate((k) => chrome.storage.local.get(k), key)
		).toHaveProperty([key]);
	});
}

// Both forms first see the vaults when they save
for (const [name, start, label, save] of [
	['folder dialog', 'Ordner anlegen', 'Name', 'Ordner anlegen'],
	['entry form', 'Neu', 'Adresse', 'Speichern'],
]) {
	test(`shows the vault before the ${name} saves after a late load`, async () => {
		await addVault('Work');
		await button('Sperren').click();
		await field('Master-Passwort').fill(PASSWORD);
		// Only the entries are read under this lock
		await page.evaluate(() => {
			const { locks } = navigator;
			const request = locks.request.bind(locks);
			Object.assign(window, {
				repair: () => (locks.request = request),
			});
			locks.request = ((
				name: string,
				task: LockGrantedCallback<unknown>
			) =>
				name === 'wirelock-items'
					? Promise.reject(new Error('gone'))
					: request(name, task)) as typeof locks.request;
		});
		await button('Entsperren').click();
		await button(start).first().click();
		await field(label, dialog()).fill('example.com');
		await expect(field('Tresor', dialog())).toHaveCount(0);
		await page.evaluate(() =>
			(window as unknown as { repair(): void }).repair()
		);

		await button(save, dialog()).click();
		await expect(field('Tresor', dialog())).toBeFocused();
		await expect(button(save, dialog())).toBeEnabled();
		expect(await storedCount()).toBe(0);

		await button(save, dialog()).click();
		await expect(dialog()).toHaveCount(0);
		expect(await storedCount()).toBe(1);
	});
}

test('speaks of no entry when a vault or a folder cannot be saved', async () => {
	await breakStorage();
	await button('Neuer Tresor', nav()).click();
	await field('Name', dialog()).fill('Work');
	await button('Tresor anlegen', dialog()).click();
	await expect(dialog().getByRole('alert')).toHaveText(SAVE_FAILED);
	await button('Abbrechen', dialog()).click();
	await button('Ordner anlegen', nav()).click();
	await field('Name', dialog()).fill('Docs');
	await button('Ordner anlegen', dialog()).click();
	await expect(dialog().getByRole('alert')).toHaveText(SAVE_FAILED);
});

test('creates a vault for an account without one', async () => {
	await page.evaluate(async () => {
		const all = Object.keys(await chrome.storage.local.get(null));
		await chrome.storage.local.remove(
			all.filter((k) => k.startsWith('wl1:vault:'))
		);
	});
	await expect(side('Privat')).toHaveCount(0);
	await button('Neu').click();
	await field('Adresse', dialog()).fill('example.com');
	await button('Speichern', dialog()).click();
	await expect(dialog().getByRole('alert')).toHaveText(
		'Es gibt keinen Tresor. Lege mit „Neuer Tresor“ einen an.'
	);
	await button('Abbrechen', dialog()).click();

	await addVault('Work');
	await addBookmark('Example', 'example.com');

	await expect(side('Work')).toHaveText(/1$/);
});

test('names the vault of an unreadable entry only beside others', async () => {
	await addBookmark('Broken', 'https://broken.example');
	await page.evaluate(async () => {
		const all = await chrome.storage.local.get(null);
		const [key, record] = Object.entries(all).find(([k]) =>
			k.startsWith('wl1:item:')
		)!;
		await chrome.storage.local.set({
			[key]: { ...(record as object), d: 'damaged' },
		});
	});
	await side('Privat').click();
	await row('Unlesbarer Eintrag').click();
	await expect(heading('Unlesbarer Eintrag', detail())).toBeVisible();
	await expect(places()).toHaveCount(0);

	await addVault('Work');
	await expect(places()).toHaveText('Privat');
	await expect(row('Unlesbarer Eintrag')).toContainText('Privat');
	await expect(side('Privat')).toHaveText(/1$/);
	await side('Work').click();
	await expect(row('Unlesbarer Eintrag')).toHaveCount(0);
});

test('handles vaults by keyboard', async () => {
	const press = (key: string) => page.keyboard.press(key);
	const type = (value: string) => page.keyboard.type(value);
	await addBookmark('Example', 'example.com');
	await expect(row('Example')).toBeFocused();

	await button('Neuer Tresor', nav()).press('Enter');
	await expect(field('Name', dialog())).toBeFocused();
	await type('Work');
	await press('Enter');
	await expect(dialog()).toHaveCount(0);
	await expect(button('Neuer Tresor', nav())).toBeFocused();

	await button('Verschieben', detail()).press('Enter');
	await expect(field('Tresor', dialog())).toBeFocused();
	await type('Work');
	await expect(
		field('Tresor', dialog()).locator('option:checked')
	).toHaveText('Work');
	await press('Tab');
	await expect(field('Ordner', dialog())).toBeFocused();
	await button('Verschieben', dialog()).press('Enter');
	await expect(places().nth(0)).toHaveText('Work');

	await side('Work').press('Enter');
	await expect(heading('Work')).toBeVisible();
	await button('Tresor-Aktionen').press('Enter');
	await button('Umbenennen', dialog()).press('Enter');
	// Closing, the first dialog takes the focus back for a moment
	await expect(page.getByText('Tresor „Work“')).toHaveCount(0);
	await expect(field('Name', dialog())).toBeFocused();
	await press('ControlOrMeta+a');
	await type('Office');
	await press('Enter');
	await expect(heading('Office')).toBeVisible();

	await button('Tresor-Aktionen').press('Enter');
	await button('Tresor löschen', dialog()).press('Enter');
	await expect(
		page.getByText('Tresor „Office“', { exact: true })
	).toHaveCount(0);
	await expect(
		field('Tippe zur Bestätigung: Office', dialog())
	).toBeFocused();
	await type('Office');
	await press('Enter');
	await expect(heading('Alle Einträge')).toBeFocused();
	expect(await storedCount()).toBe(0);
});

test('keeps the header in one line on a phone', async () => {
	await page.setViewportSize({ width: 360, height: 740 });
	const place = page.getByText('Nur in diesem Browser', { exact: true });
	expect((await place.boundingBox())!.height).toBeLessThan(24);
	await expect(button('Sperren')).toBeInViewport({ ratio: 1 });
	// As far from the edge as the menu on the other side
	const last = (await button('Neu').boundingBox())!;
	expect(last.x + last.width).toBeLessThanOrEqual(360 - 16);
});

test.describe('while the list is read again after adding an entry', () => {
	let release: () => Promise<void>;
	const add = async (title: string) => {
		release = await holdReading(page);
		await addBookmark(title, 'example.com');
	};
	const finish = async () => {
		await release();
		await expect(side('Lesezeichen')).toContainText('1');
		// Can only miss that something still moves, never fail wrongly
		await page.waitForTimeout(500);
	};

	test('stays in a section which was opened', async () => {
		await add('Example');
		await button('Einstellungen', nav()).click();
		await finish();
		await expect(heading('Einstellungen')).toBeVisible();
		await expect(page).toHaveURL(/#settings$/);
	});

	// As from the popup, or with "back": the browser changes the address first and tells
	// the page a little later
	test('goes to a section of which the page has not heard yet', async () => {
		await add('Example');
		await page.evaluate(() => history.replaceState(null, '', '#settings'));
		await finish();
		await page.evaluate(() =>
			window.dispatchEvent(new HashChangeEvent('hashchange'))
		);
		await expect(heading('Einstellungen')).toBeVisible();
		await expect(page).toHaveURL(/#settings$/);
	});

	test('stays with the kind which was chosen', async () => {
		await add('Example');
		await side('Notizen').click();
		await finish();
		await expect(heading('Notizen')).toBeVisible();
	});

	test('leaves the section in which it was added', async () => {
		await button('Einstellungen', nav()).click();
		await add('Example');
		await release();
		await expect(row('Example')).toBeFocused();
	});
});

test.describe('while the list is read again', () => {
	const search = () => page.getByRole('dialog').getByRole('combobox');
	const openSearch = () => page.locator('[data-search]').click();
	// Can only miss that something still moves, never fail wrongly
	const settle = () => page.waitForTimeout(500);
	// Whether an entry in the storage is in the trash
	const hasTrash = () =>
		context.serviceWorkers()[0].evaluate(async () => {
			const all =
				await chrome.storage.local.get<Record<string, { t?: number }>>(
					null
				);
			return Object.entries(all).some(
				([key, { t }]) => key.startsWith('wl1:item:') && !!t
			);
		});
	const edit = async (title: string) => {
		await row(title).click();
		await button('Bearbeiten', detail()).click();
	};

	test.beforeEach(async () => {
		await addBookmark('First', 'example.com');
		await addBookmark('Second', 'example.org');
	});

	test('after a change, keeps the entry which was chosen', async () => {
		await edit('First');
		await field('Titel', detail()).fill('Changed');
		const release = await holdReading(page);
		await button('Speichern', detail()).click();
		await expect(row('Changed')).toBeVisible();
		await row('Second').click();
		await release();
		await settle();
		await expect(dialog()).toHaveCount(0);
		await expect(heading('Second', detail())).toBeVisible();
	});

	test('after a change, keeps what is typed into another entry', async () => {
		await edit('First');
		await field('Titel', detail()).fill('Changed');
		const release = await holdReading(page);
		await button('Speichern', detail()).click();
		await expect(row('Changed')).toBeVisible();
		await edit('Second');
		await field('Titel', detail()).fill('Do not lose me');
		await release();
		await settle();
		await expect(field('Titel', detail())).toHaveValue('Do not lose me');
		await expect(field('Titel', detail())).toBeFocused();
	});

	test('after adding, keeps what is searched for', async () => {
		const release = await holdReading(page);
		await addBookmark('Third', 'example.net');
		await openSearch();
		await search().fill('Second');
		await release();
		await settle();
		await expect(search()).toHaveValue('Second');
		await expect(search()).toBeFocused();
	});

	test('after adding, keeps the focus in the entry which is changed', async () => {
		const release = await holdReading(page);
		await addBookmark('Third', 'example.net');
		await edit('First');
		await field('Titel', detail()).fill('Do not lose me');
		await release();
		await settle();
		await expect(field('Titel', detail())).toHaveValue('Do not lose me');
		await expect(field('Titel', detail())).toBeFocused();
	});

	test('after deleting, keeps the focus where the user has gone', async () => {
		await row('First').click();
		const release = await holdReading(page);
		await button('Löschen', detail()).click();
		await expect.poll(hasTrash).toBe(true);
		await openSearch();
		await search().fill('Second');
		await release();
		await expect(row('First')).toHaveCount(0);
		await settle();
		await expect(search()).toBeFocused();
	});

	test('after undoing, keeps the focus where the user has gone', async () => {
		await row('First').click();
		await button('Löschen', detail()).click();
		await expect(button('Rückgängig')).toBeVisible();
		const release = await holdReading(page);
		await button('Rückgängig').click();
		await expect.poll(hasTrash).toBe(false);
		await button('Einstellungen', nav()).click();
		await release();
		await settle();
		await expect(heading('Einstellungen')).toBeVisible();
		await expect(button('Einstellungen', nav())).toBeFocused();
	});
});

// The browser would send the entries to its translation service
test('is not offered for translation, and has the text size of the design', async () => {
	const popup = await openPopup(context, extensionId);
	for (const place of [page, popup]) {
		await expect(place.locator('html')).toHaveAttribute('translate', 'no');
		await expect(
			place.locator('meta[name="google"][content="notranslate"]')
		).toHaveCount(1);
		await expect(place.locator('body')).toHaveCSS('font-size', '14px');
	}
});
