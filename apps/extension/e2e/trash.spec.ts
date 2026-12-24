import {
	expect,
	test,
	type BrowserContext,
	type Locator,
	type Page,
} from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	PASSWORD,
	createVault,
	failOnPageError,
	launchExtension,
	openApp,
	openPopup,
} from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const FOLDER_TEXT =
	'Der Ordner kommt mit seinen 2 Einträgen in den Papierkorb. 30 Tage lang kannst du ihn vollständig wiederherstellen.';
const EMPTY = 'Der Papierkorb ist leer.';
const UNREADABLE = 'Unlesbarer Eintrag';

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let page: Page;

async function setUp(method: 'local' | 'browsercloud' = 'local') {
	page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1440, height: 900 });
	await createVault(page, method);
}

test.beforeEach(async () => {
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	({ context, extensionId } = await launchExtension(userDataDir));
});

test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
});

const button = (name: string, root: Page | Locator = page) =>
	root.getByRole('button', { name, exact: true });
const field = (label: string, root: Page | Locator = page) =>
	root.getByLabel(label, { exact: true });
const text = (value: string, root: Page | Locator = page) =>
	root.getByText(value, { exact: true });
const heading = (name: string, root: Page = page) =>
	root.getByRole('heading', { name, exact: true });
const dialog = (root: Page = page) =>
	root.getByRole('dialog').or(root.getByRole('alertdialog'));
const nav = () =>
	page.getByRole('navigation', { name: 'Einträge und Tresore' });
const side = (name: string) =>
	nav()
		.getByRole('button')
		.filter({ has: text(name) });
// The button of a list row which opens its entry
const row = (title: string, root: Page = page) =>
	root.locator('li button[data-row]').filter({ has: text(title, root) });
// A row of the trash
const trashed = (title: string, root: Page = page) =>
	root.getByRole('listitem').filter({ has: text(title, root) });
// The toast which follows a deletion
const toast = (title: string, root: Page = page) =>
	root
		.getByRole('status')
		.filter({ has: text('In den Papierkorb gelegt', root) })
		.filter({ has: text(title, root) });

async function addBookmark(title: string, folder?: string) {
	await button('Neu').click();
	await field('Titel', dialog()).fill(title);
	await field('Adresse', dialog()).fill('example.com');
	if (folder) await field('Ordner', dialog()).selectOption({ label: folder });
	await button('Speichern', dialog()).click();
	await expect(dialog()).toBeHidden();
}

async function addFolder(name: string) {
	await button('Ordner anlegen', nav()).click();
	await field('Name').fill(name);
	await button('Ordner anlegen', dialog()).click();
	await expect(side(name)).toBeVisible();
}

// From the list, by the detail column
async function deleteEntry(title: string) {
	await row(title).click();
	await button('Löschen', page.getByRole('complementary')).click();
	await expect(row(title)).toHaveCount(0);
}

async function deleteShownFolder() {
	await button('Ordner-Aktionen').click();
	await button('Ordner löschen', dialog()).click();
}

async function showTrash() {
	await side('Papierkorb').click();
	await expect(heading('Papierkorb')).toBeVisible();
}

test('deleting an entry can be undone from the toast on the full page', async () => {
	await setUp();
	await addFolder('Docs');
	await addBookmark('First', 'Docs');
	await addBookmark('Second', 'Docs');
	await side('Docs').click();

	await deleteEntry('First');
	await expect(dialog()).toHaveCount(0);
	await deleteEntry('Second');

	// Each deletion keeps its own way back
	await button('Rückgängig', toast('First')).click();
	await expect(row('First')).toBeFocused();
	await expect(row('Second')).toHaveCount(0);
	await button('Rückgängig', toast('Second')).click();
	await expect(row('Second')).toBeFocused();
	await expect(side('Docs')).toContainText('2');
	await expect(side('Papierkorb')).toContainText('0');
});

test('deleting an entry can be undone from the toast in the popup', async () => {
	await setUp();
	await addFolder('Docs');
	await addBookmark('First', 'Docs');
	const popup = await openPopup(context, extensionId);
	await popup.setViewportSize({ width: 380, height: 600 });
	await row('Docs', popup).click();
	await button('Details zu „First“', popup).click();

	await button('Löschen', popup).click();
	await expect(row('First', popup)).toHaveCount(0);
	await button('Rückgängig', toast('First', popup)).click();

	await expect(row('First', popup)).toBeFocused();
	await expect(heading('Docs', popup)).toBeVisible();
});

test('a folder goes to the trash after asking and comes back as a whole', async () => {
	await setUp();
	await addFolder('Messe');
	await addFolder('Leer');
	await addBookmark('One', 'Messe');
	await addBookmark('Two', 'Messe');

	await side('Leer').click();
	await deleteShownFolder();
	await expect(toast('Leer')).toBeVisible();
	await expect(dialog()).toHaveCount(0);
	await expect(heading('Alle Einträge')).toBeFocused();

	await side('Messe').click();
	await deleteShownFolder();
	await expect(dialog()).toContainText('Ordner „Messe“ löschen?');
	await expect(dialog()).toContainText(FOLDER_TEXT);
	await button('In den Papierkorb', dialog()).click();
	await expect(side('Messe')).toHaveCount(0);
	await expect(heading('Alle Einträge')).toBeFocused();

	await showTrash();
	await expect(trashed('Messe')).toContainText('Ordner mit 2 Einträgen');
	await expect(trashed('One')).toHaveCount(0);
	await button('Wiederherstellen', trashed('Messe')).click();
	await expect(text('„Messe“ liegt wieder am alten Platz.')).toBeVisible();
	await side('Messe').click();
	await expect(row('One')).toBeVisible();
	await expect(row('Two')).toBeVisible();
});

test('the trash shows the days left, restores and deletes for good', async () => {
	await setUp();
	await addBookmark('First');
	await addBookmark('Second');
	await addBookmark('Third');
	for (const title of ['Third', 'Second', 'First']) await deleteEntry(title);

	await showTrash();
	await expect(
		text(
			'Gelöschtes bleibt hier 30 Tage und wird dann endgültig entfernt. Es taucht in Suche und Tags nicht auf.'
		)
	).toBeVisible();
	await expect(trashed('First')).toContainText('noch 30 Tage');
	await expect(trashed('First')).toContainText('gelöscht am');

	// Newest first: the next row takes the focus
	await button('Wiederherstellen', trashed('First')).press('Enter');
	await expect(trashed('First')).toHaveCount(0);
	await expect(button('Wiederherstellen', trashed('Second'))).toBeFocused();

	await button('Endgültig löschen', trashed('Second')).press('Enter');
	await expect(dialog()).toContainText('„Second“ endgültig löschen?');
	await expect(dialog()).toContainText('nicht rückgängig');
	await button('Abbrechen', dialog()).click();
	await expect(button('Endgültig löschen', trashed('Second'))).toBeFocused();
	await button('Endgültig löschen', trashed('Second')).press('Enter');
	await button('Endgültig löschen', dialog()).click();
	await expect(trashed('Second')).toHaveCount(0);
	await expect(button('Wiederherstellen', trashed('Third'))).toBeFocused();

	await button('Wiederherstellen', trashed('Third')).click();
	await expect(text(EMPTY)).toBeVisible();
	await expect(heading('Papierkorb')).toBeFocused();
	await expect(button('Papierkorb leeren')).toHaveCount(0);
});

test('emptying names what is lost and spares what arrives meanwhile', async () => {
	test.slow();
	await setUp();
	await addFolder('Messe 2025');
	for (let i = 1; i <= 6; i++) await addBookmark(`Stand ${i}`, 'Messe 2025');
	await addBookmark('First');
	await addBookmark('Second');
	await addBookmark('Later');
	await side('Messe 2025').click();
	await deleteShownFolder();
	await button('In den Papierkorb', dialog()).click();
	await side('Alle Einträge').click();
	await deleteEntry('First');
	await deleteEntry('Second');

	await showTrash();
	await button('Papierkorb leeren').click();
	await expect(dialog()).toContainText(
		'2 Einträge und der Ordner „Messe 2025“ mit 6 Einträgen werden endgültig gelöscht.'
	);
	const other = await openApp(context, extensionId);
	await other.setViewportSize({ width: 1440, height: 900 });
	await row('Later', other).click();
	await button('Löschen', other.getByRole('complementary')).click();
	await expect(row('Later', other)).toHaveCount(0);
	await button('Endgültig löschen', dialog()).click();

	await expect(trashed('Later')).toBeVisible();
	await expect(trashed('First')).toHaveCount(0);
	await button('Papierkorb leeren').click();
	await expect(dialog()).toContainText(
		'Ein Eintrag wird endgültig gelöscht.'
	);
	await button('Endgültig löschen', dialog()).click();
	await expect(text(EMPTY)).toBeVisible();
	await expect(heading('Papierkorb')).toBeFocused();
});

test('the popup has the trash at the end of its list', async () => {
	await setUp();
	await addBookmark('First');
	await addBookmark('Second');
	await deleteEntry('First');
	await deleteEntry('Second');
	const popup = await openPopup(context, extensionId);
	await popup.setViewportSize({ width: 380, height: 600 });
	const trash = popup.locator('[data-row="trash"]');
	await expect(trash).toContainText('2');

	await trash.click();
	await expect(heading('Papierkorb', popup)).toBeVisible();
	await expect(
		text(
			'Einträge bleiben hier 30 Tage und werden dann endgültig gelöscht.',
			popup
		)
	).toBeVisible();
	await expect(trashed('Second', popup)).toContainText('noch 30 Tage');
	await button('Second wiederherstellen', popup).press('Enter');
	await expect(button('First wiederherstellen', popup)).toBeFocused();
	await button('First endgültig löschen', popup).click();
	await button('Endgültig löschen', dialog(popup)).click();
	await expect(text(EMPTY, popup)).toBeVisible();
	await expect(heading('Papierkorb', popup)).toBeFocused();

	await button('Zurück', popup).click();
	await expect(trash).toBeFocused();
	await expect(row('Second', popup)).toBeVisible();
});

test('shows what does not open in the trash', async () => {
	await setUp();
	await addBookmark('First');
	await addBookmark('Second');
	await deleteEntry('First');
	await deleteEntry('Second');
	// Damaged after the deletion
	await page.evaluate(async () => {
		const all = await chrome.storage.local.get(null);
		for (const [key, value] of Object.entries(all))
			if (key.startsWith('wl1:item:'))
				await chrome.storage.local.set({
					[key]: { ...(value as object), d: 'damaged' },
				});
	});

	await showTrash();
	await expect(trashed(UNREADABLE)).toHaveCount(2);
	await button('Wiederherstellen', trashed(UNREADABLE).first()).click();
	await expect(trashed(UNREADABLE)).toHaveCount(1);
	await button('Papierkorb leeren').click();
	await expect(dialog()).toContainText(
		'Ein Eintrag wird endgültig gelöscht.'
	);
	await button('Endgültig löschen', dialog()).click();
	await expect(text(EMPTY)).toBeVisible();
	await side('Alle Einträge').click();
	await expect(row(UNREADABLE)).toHaveCount(1);
});

test('keeps no undo after locking', async () => {
	await setUp();
	await addBookmark('First');
	await deleteEntry('First');
	await expect(toast('First')).toBeVisible();

	await button('Sperren').click();
	await expect(text('WireLock ist gesperrt')).toBeVisible();
	await expect(text('First')).toHaveCount(0);
	await field('Master-Passwort').fill(PASSWORD);
	await button('Entsperren').click();
	await expect(button('Sperren')).toBeVisible();

	await expect(button('Rückgängig')).toHaveCount(0);
});

test('says that deleting a vault deletes its trash too', async () => {
	await setUp();
	await button('Neuer Tresor', nav()).click();
	await field('Name', dialog()).fill('Work');
	await button('Tresor anlegen', dialog()).click();
	await side('Work').click();
	await addBookmark('First');
	await deleteEntry('First');

	await button('Tresor-Aktionen').click();
	await button('Tresor löschen', dialog()).click();

	await expect(dialog()).toContainText('Auch sein Papierkorb wird gelöscht.');
});

// Fills the browser cloud until `free` bytes of what a save may use are left
const leaveFree = (free: number) =>
	page.evaluate(async (bytes) => {
		const { sync } = chrome.storage;
		for (;;) {
			const room =
				102_400 - 1_024 - bytes - (await sync.getBytesInUse(null));
			const key = `rest${crypto.randomUUID()}`;
			const size = Math.min(8_000, room);
			// Too little for another key
			if (size < key.length + 3) return;
			await sync.set({ [key]: 'x'.repeat(size - key.length - 2) });
		}
	}, free);

async function writeNote(content: string) {
	await button('Neu').click();
	await text('Notiz', dialog().getByLabel('Art des Eintrags')).click();
	await field('Notiz', dialog().locator('form')).fill(content);
	await button('Speichern', dialog()).click();
}

test('a full browser cloud offers the trash', async () => {
	await setUp('browsercloud');
	await writeNote('y'.repeat(3000));
	await expect(dialog()).toBeHidden();
	await deleteEntry('y'.repeat(60));
	await leaveFree(500);

	// Too much even for an empty trash
	const note = 'x'.repeat(5500);
	await writeNote(note);
	const alert = dialog().getByRole('alert');
	await expect(alert).toContainText('Kein Platz mehr in der Browsercloud');
	await expect(button('Papierkorb öffnen', alert)).toHaveCount(0);

	const input = field('Notiz', dialog().locator('form'));
	const fits = 'x'.repeat(2000);
	await input.fill(fits);
	await button('Speichern', dialog()).click();
	await expect(alert).toContainText(
		/Im Papierkorb liegen \d+(,\d)? KB\. Wenn du ihn leerst, passt der Eintrag wieder\./
	);
	await button('Papierkorb öffnen', alert).click();
	await button('Weiter bearbeiten').click();
	await expect(input).toHaveValue(fits);
	await button('Papierkorb öffnen', alert).click();
	await button('Verwerfen').click();
	await expect(dialog()).toHaveCount(0);
	await expect(heading('Papierkorb')).toBeVisible();
});

test('offers to delete for good what does not fit into the trash', async () => {
	await setUp('browsercloud');
	for (const title of ['First', 'Second', 'Third']) await addBookmark(title);
	await leaveFree(0);

	await deleteShownEntry('First');
	await expect(dialog()).toContainText('„First“ endgültig löschen?');
	await expect(dialog()).toContainText('Kein Platz mehr in der Browsercloud');
	await expect(button('Papierkorb öffnen', dialog())).toHaveCount(0);
	await button('Endgültig löschen', dialog()).click();
	await expect(row('First')).toHaveCount(0);

	// Room for one time stamp, not for two
	await leaveFree(30);
	await deleteEntry('Second');
	await leaveFree(0);
	await deleteShownEntry('Third');
	const popup = await openPopup(context, extensionId);
	await popup.setViewportSize({ width: 380, height: 600 });
	await button('Details zu „Third“', popup).click();
	await button('Löschen', popup).click();
	await button('Papierkorb öffnen', dialog(popup)).click();
	await expect(button('Zurück', popup)).toBeFocused();
	await expect(trashed('Second', popup)).toBeVisible();
	await popup.close();

	await button('Papierkorb öffnen', dialog()).click();
	await expect(heading('Papierkorb')).toBeFocused();
	await expect(trashed('Second')).toBeVisible();
});

async function deleteShownEntry(title: string) {
	await row(title).click();
	await button('Löschen', page.getByRole('complementary')).click();
}

test('says in the popup form what the trash holds', async () => {
	await setUp('browsercloud');
	await writeNote('y'.repeat(3000));
	await expect(dialog()).toBeHidden();
	await deleteEntry('y'.repeat(60));
	await leaveFree(500);
	const popup = await openPopup(context, extensionId);
	failOnPageError(popup);
	await popup.setViewportSize({ width: 380, height: 600 });

	await button('Neue Notiz', popup).click();
	await field('Notiz', popup).fill('x'.repeat(2000));
	await button('Speichern', popup).click();
	await button('Papierkorb öffnen', popup.getByRole('alert')).click();
	await expect(text('Änderungen verwerfen?', popup)).toBeVisible();
	await button('Verwerfen', popup).click();

	await expect(heading('Papierkorb')).toBeVisible();
});
