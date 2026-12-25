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
	createVault,
	launchExtension,
	openApp,
	openPopup,
	seed,
	vaultIds,
} from './helpers';

const PLACEHOLDER = 'Titel, Adresse, Notiz oder Tag';
const LOCAL_ONLY =
	'Gesucht wird nur auf diesem Gerät, in allen entsperrten Tresoren.';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let page: Page;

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
const search = (root: Page = page) =>
	root.getByRole('searchbox', { name: 'Suchen' });
const rows = (root: Page = page) => root.locator('li button[data-row]');
const row = (title: string, root: Page = page) =>
	rows(root).filter({ has: text(title, root) });
// The toggle of a tag, in the sidebar or the filter view of the popup
const toggle = (name: string, root: Page | Locator = nav()) =>
	root
		.getByRole('group', { name: 'Nach Tags filtern, mehrere möglich' })
		.getByRole('button', { name, exact: true });
const without = (name: string, root: Page = page) =>
	button(`Tag ${name} aus dem Filter nehmen`, root);
const count = (value: string, root: Page = page) =>
	root.getByRole('status').filter({ hasText: value });

const tag = (id: string, name: string) => ({
	id,
	type: 'tag',
	name,
	color: 'red',
	parentId: null,
	createdAt: 1,
});
const bookmark = (id: string, title: string, fields: object = {}) => ({
	id,
	type: 'bookmark',
	title,
	url: `https://${id}.example/`,
	note: '',
	parentId: null,
	createdAt: 1,
	...fields,
});

// Two vaults: the first with a folder, the second named "Work"
test.beforeEach(async () => {
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	({ context, extensionId } = await launchExtension(userDataDir));
	page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1280, height: 900 });
	await createVault(page);
	const [home] = await vaultIds(page);
	await button('Neuer Tresor', nav()).click();
	await field('Name', dialog()).fill('Work');
	await button('Tresor anlegen', dialog()).click();
	await expect(side('Work')).toBeVisible();
	const work = (await vaultIds(page)).find((id) => id !== home)!;

	await seed(
		page,
		[
			{
				id: 'docs',
				type: 'folder',
				name: 'Docs',
				parentId: null,
				createdAt: 1,
			},
			tag('a', 'Doku'),
			tag('b', 'Krypto'),
			bookmark('crypto', 'Web Crypto', {
				parentId: 'docs',
				tags: ['a', 'b'],
				createdAt: 2,
			}),
			bookmark('mueller', 'Müller', {
				url: 'https://xn--mller-kva.de/',
			}),
			bookmark('gone', 'Web im Papierkorb'),
		],
		home
	);
	await seed(
		page,
		[
			tag('c', 'doku'),
			bookmark('worker', 'Worker', {
				url: 'https://web.worker.example/',
				tags: ['c'],
				createdAt: 3,
			}),
			{
				id: 'plan',
				type: 'note',
				title: 'Umzug',
				content: 'Web-Server Straße',
				parentId: null,
				createdAt: 4,
			},
		],
		work
	);
	await page.evaluate(async () => {
		const key = 'wl1:item:gone';
		const [[, record]] = Object.entries(
			await chrome.storage.local.get<Record<string, object>>(key)
		);
		await chrome.storage.local.set({
			[key]: { ...record, t: Date.now() },
		});
	});
	await page.reload();
	await expect(row('Müller')).toBeVisible();
});

test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
});

test('searches every vault and folder of the full page', async () => {
	await side('Work').click();
	await search().fill('web');

	await expect(heading('Suche')).toBeVisible();
	await expect(rows()).toHaveCount(3);
	await expect(row('Web Crypto')).toContainText('Privat / Docs');
	await expect(row('Umzug')).toContainText('Work / Ohne Ordner');
	await expect(count('3 Treffer')).toHaveCount(1);
	// The trash is not searched, and the folder is left
	await expect(row('Web im Papierkorb')).toHaveCount(0);
	await expect(side('Work')).not.toHaveAttribute('aria-current', 'true');
	await search().press('Enter');
	expect(page.url()).toBe(`chrome-extension://${extensionId}/app.html`);

	// A kind narrows the result; a folder, vault or view ends the search
	await side('Notizen').click();
	await expect(rows()).toHaveCount(1);
	await expect(search()).toHaveValue('web');
	await side('Docs').click();
	await expect(search()).toHaveValue('');
	await expect(heading('Docs')).toBeVisible();
	await search().fill('müller.de');
	await expect(row('Müller')).toBeVisible();
	await expect(rows()).toHaveCount(1);
	await side('Papierkorb').click();
	await expect(search()).toHaveValue('');
	// Typing returns to the list
	await search().fill('strasse');
	await expect(row('Umzug')).toBeVisible();

	await search().press('Escape');
	await expect(search()).toHaveValue('');
	await expect(heading('Alle Einträge')).toBeVisible();
	await expect(rows()).toHaveCount(4);
});

test('filters by all chosen tags on the full page', async () => {
	await toggle('Doku').press('Enter');
	await expect(toggle('Doku')).toHaveAttribute('aria-pressed', 'true');
	await expect(rows()).toHaveCount(2);
	await expect(count('2 Treffer')).toHaveCount(1);
	await toggle('Krypto').press('Enter');
	await expect(text('Mit allen Tags:')).toBeVisible();
	await expect(rows()).toHaveCount(1);
	await expect(without('Doku')).toBeVisible();
	await expect(without('Krypto')).toBeVisible();

	// The chip after the one which left, else the heading
	await without('Doku').press('Enter');
	await expect(without('Krypto')).toBeFocused();
	await without('Krypto').press('Enter');
	await expect(heading('Alle Einträge')).toBeFocused();
	await toggle('Doku').click();
	await toggle('Krypto').click();
	await without('Krypto').press('Enter');
	await expect(heading('Alle Einträge')).toBeFocused();
	await expect(rows()).toHaveCount(2);
	await expect(toggle('Krypto')).toHaveAttribute('aria-pressed', 'false');
	await button('Filter aufheben').press('Enter');
	await expect(text('Mit allen Tags:')).toHaveCount(0);
	await expect(search()).toBeFocused();
	await expect(rows()).toHaveCount(4);

	// A tag which is gone leaves the filter
	await toggle('Krypto').click();
	await button('Verwalten', nav()).click();
	await button('Tag Krypto löschen').click();
	await button('Löschen', dialog()).click();
	await expect(toggle('Krypto')).toHaveCount(0);
	await side('Alle Einträge').click();
	await expect(text('Mit allen Tags:')).toHaveCount(0);
});

test('says when nothing is found and empties search and filter', async () => {
	await toggle('Doku').click();
	await search().fill('nirgends');

	await expect(heading('Nichts gefunden')).toBeVisible();
	await expect(text(LOCAL_ONLY)).toBeVisible();
	await button('Suche und Filter leeren').press('Enter');

	await expect(search()).toHaveValue('');
	await expect(search()).toBeFocused();
	await expect(toggle('Doku')).toHaveAttribute('aria-pressed', 'false');
	await expect(rows()).toHaveCount(4);

	// A chosen kind is named, and left along with search and filter
	await side('Notizen').click();
	await search().fill('müller');
	await expect(
		text(`${LOCAL_ONLY} Gerade wird nur in Notizen gesucht.`)
	).toBeVisible();
	await button('Suche und Filter leeren').press('Enter');
	await expect(heading('Alle Einträge')).toBeVisible();
	await expect(rows()).toHaveCount(4);
});

test('keeps the search while results are changed and deleted', async () => {
	await search().fill('web');
	await row('Web Crypto').click();
	const detail = page.getByRole('complementary');
	await button('Bearbeiten', detail).click();
	await field('Titel', detail).fill('Anders');
	await field('Adresse', detail).fill('https://other.example/');
	await button('Speichern', detail).click();

	// It does not match any more: on to the next one
	await expect(row('Anders')).toHaveCount(0);
	await expect(row('Worker')).toBeFocused();
	await expect(search()).toHaveValue('web');

	await button('Löschen', detail).click();
	await expect(row('Worker')).toHaveCount(0);
	await expect(row('Umzug')).toBeFocused();
	await button('Rückgängig').click();
	await expect(row('Worker')).toBeFocused();
	await expect(search()).toHaveValue('web');
});

const many = async (count: number) => {
	await seed(
		page,
		Array.from({ length: count }, (_, i) =>
			bookmark(`n${i}`, `Seite ${i}`, { createdAt: 10 + i })
		)
	);
	await page.reload();
	await expect(rows()).toHaveCount(100);
};

test('renders every list in steps', async () => {
	await many(250);
	// Without a search as well; the count keeps all
	await expect(side('Alle Einträge')).toHaveText(/254$/);
	await button('Weitere anzeigen (154)').press('Enter');
	await expect(rows()).toHaveCount(200);
	await expect(rows().nth(100)).toBeFocused();
	await button('Weitere anzeigen (54)').press('Enter');
	await expect(rows()).toHaveCount(254);
	await expect(rows().nth(200)).toBeFocused();

	// Another list starts at the top again
	await side('Lesezeichen').click();
	await expect(rows()).toHaveCount(100);
	await search().fill('seite');
	await expect(rows()).toHaveCount(100);
	await expect(count('250 Treffer')).toHaveCount(1);
	await button('Weitere anzeigen (150)').click();
	await expect(rows()).toHaveCount(200);
	await search().fill('');
	await expect(rows()).toHaveCount(100);
});

test('shows a row beyond the limit which gets the focus', async () => {
	await many(150);
	await button('Weitere anzeigen (54)').click();
	await row('Seite 120').click();
	const detail = page.getByRole('complementary');
	await button('Löschen', detail).click();
	await expect(heading('Seite 121')).toBeVisible();
	// Back to the start of the list, then undone
	await side('Notizen').click();
	await side('Alle Einträge').click();
	await expect(rows()).toHaveCount(100);
	await button('Rückgängig').click();
	await expect(row('Seite 120')).toBeFocused();
	await expect(heading('Seite 120')).toBeVisible();
});

test('selects the neighbour of a deleted entry', async () => {
	const detail = page.getByRole('complementary');
	for (const word of ['', 'web']) {
		await search().fill(word);
		await row('Worker').click();
		await button('Löschen', detail).click();
		await expect(row('Worker')).toHaveCount(0);
		await expect(heading('Umzug')).toBeVisible();
		await button('Rückgängig').click();
		await expect(heading('Worker')).toBeVisible();
		// The next round shows one of its own
		await expect(button('Rückgängig')).toHaveCount(0);
	}
});

test('selects the neighbour also after deleting for good', async () => {
	await page.evaluate(async () => {
		const key = 'wl1:item:worker';
		const [[, record]] = Object.entries(
			await chrome.storage.local.get<Record<string, object>>(key)
		);
		await chrome.storage.local.set({
			'wl1:item:broken': { ...record, d: 'broken' },
		});
	});
	// The unreadable one is last: its neighbour is the one before
	await row('Unlesbarer Eintrag').click();
	const detail = page.getByRole('complementary');
	await button('Löschen', detail).click();
	await button('Endgültig löschen', dialog()).click();
	await expect(row('Unlesbarer Eintrag')).toHaveCount(0);
	await expect(
		detail.getByRole('heading', { name: 'Umzug', exact: true })
	).toBeVisible();
});

test('keeps the focus in the narrow dialog when a result goes', async () => {
	await page.setViewportSize({ width: 900, height: 800 });
	await search().fill('web');
	await row('Web Crypto').click();
	await button('Bearbeiten', dialog()).click();
	await field('Titel', dialog()).fill('Anders');
	await field('Adresse', dialog()).fill('https://other.example/');
	await button('Speichern', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await expect(row('Worker')).toBeFocused();
	await row('Worker').click();
	await button('Löschen', dialog()).click();
	await expect(row('Umzug')).toBeFocused();
});

test('drops a non-result from the detail when editing ends', async () => {
	const detail = page.getByRole('complementary');
	await row('Müller').click();
	await button('Bearbeiten', detail).click();
	await search().fill('web');
	await button('Abbrechen', detail).click();
	await expect(heading('Web Crypto')).toBeVisible();
	await expect(row('Web Crypto')).toBeFocused();
});

test('says the count inside the drawer and marks the tags view', async () => {
	await button('Verwalten', nav()).click();
	await expect(button('Verwalten', nav())).toHaveCSS(
		'text-decoration-line',
		'underline'
	);
	await page.setViewportSize({ width: 360, height: 800 });
	await button('Menü').click();
	await toggle('Doku', dialog()).click();
	await expect(dialog().getByRole('status')).toHaveText('2 Treffer');
});

test('shows a result next to the results', async () => {
	const detail = page.getByRole('complementary');
	await row('Müller').click();
	await search().fill('web');
	await expect(heading('Web Crypto')).toBeVisible();
	await expect(text('Müller', detail)).toHaveCount(0);
});

test('forgets the search when it locks', async () => {
	await search().fill('web');
	await toggle('Doku').click();
	await button('Sperren').click();
	await field('Master-Passwort').fill('correct horse battery');
	await field('Master-Passwort').press('Enter');

	await expect(search()).toHaveValue('');
	await expect(toggle('Doku')).toHaveAttribute('aria-pressed', 'false');
});

test('searches and filters in the popup', async () => {
	const popup = await openPopup(context, extensionId);
	await popup.setViewportSize({ width: 380, height: 600 });
	await expect(search(popup)).toHaveAttribute('placeholder', PLACEHOLDER);
	await search(popup).fill('web');

	await expect(rows(popup)).toHaveCount(3);
	await expect(row('Web Crypto', popup)).toContainText('Privat / Docs');
	await expect(row('Umzug', popup)).toContainText('Work / Ohne Ordner');
	await expect(count('3 Treffer', popup)).toHaveCount(1);
	await expect(button('Papierkorb 1', popup)).toHaveCount(0);

	// Back from a result, the search and the focus are still there
	await row('Umzug', popup).press('Enter');
	await button('Zurück', popup).press('Enter');
	await expect(search(popup)).toHaveValue('web');
	await expect(row('Umzug', popup)).toBeFocused();

	// Deleted: on to the next one, here the one before
	await row('Umzug', popup).press('Enter');
	await button('Löschen', popup).press('Enter');
	await expect(row('Umzug', popup)).toHaveCount(0);
	await expect(row('Worker', popup)).toBeFocused();
	await expect(search(popup)).toHaveValue('web');
	await button('Rückgängig', popup).click();
	await expect(row('Umzug', popup)).toBeFocused();

	await button('Nach Tags filtern', popup).press('Enter');
	await expect(heading('Nach Tags filtern', popup)).toBeFocused();
	await expect(button('2 Einträge anzeigen', popup)).toHaveCount(0);
	await toggle('Doku', popup).press('Enter');
	await expect(button('2 Einträge anzeigen', popup)).toBeVisible();
	await expect(count('2 Treffer', popup)).toHaveCount(1);
	await toggle('Krypto', popup).press('Enter');
	await expect(
		text('Gezeigt wird, was alle gewählten Tags trägt.', popup)
	).toBeVisible();
	await expect(rows(popup)).toHaveCount(1);
	await button('1 Eintrag anzeigen', popup).press('Enter');

	await expect(button('Nach Tags filtern', popup)).toBeFocused();
	await expect(text('Mit allen Tags:', popup)).toBeVisible();
	await expect(rows(popup)).toHaveCount(1);
	await button('Filter aufheben', popup).press('Enter');
	await expect(rows(popup)).toHaveCount(3);

	await search(popup).fill('nirgends');
	await expect(text(LOCAL_ONLY, popup)).toBeVisible();
	await button('Suche und Filter leeren', popup).press('Enter');
	await expect(search(popup)).toHaveValue('');
	await expect(search(popup)).toBeFocused();
	await expect(button('Papierkorb 1', popup)).toBeVisible();

	// A new note which does not match leaves no row to go to
	await search(popup).fill('web');
	await row('Umzug', popup).press('Enter');
	await button('Zurück', popup).press('Enter');
	await button('Neue Notiz', popup).click();
	await popup.getByRole('textbox', { name: 'Notiz' }).fill('anders');
	await button('Speichern', popup).click();
	await expect(rows(popup)).toHaveCount(3);
	await expect(heading('WireLock', popup)).toBeFocused();

	await search(popup).fill('web');
	await button('Sperren', popup).click();
	await field('Master-Passwort', popup).fill('correct horse battery');
	await field('Master-Passwort', popup).press('Enter');
	await expect(search(popup)).toHaveValue('');
});

test('steps through long lists and empty filters in the popup', async () => {
	await seed(page, [tag('d', 'Leer')]);
	await many(150);
	const popup = await openPopup(context, extensionId);
	await popup.setViewportSize({ width: 380, height: 600 });
	await expect(rows(popup)).toHaveCount(100);
	await button('Weitere anzeigen (54)', popup).press('Enter');
	await expect(rows(popup)).toHaveCount(154);
	await expect(rows(popup).nth(100)).toBeFocused();

	// Anew: the limit stays as long as the list does not change
	await popup.reload();
	await button('Nach Tags filtern', popup).click();
	await expect(rows(popup)).toHaveCount(100);
	await button('Weitere anzeigen (54)', popup).press('Enter');
	await expect(rows(popup).nth(100)).toBeFocused();
	await toggle('Leer', popup).click();
	await expect(heading('Nichts gefunden', popup)).toBeVisible();
	await button('Suche und Filter leeren', popup).press('Enter');
	await expect(heading('Nach Tags filtern', popup)).toBeFocused();
	await expect(rows(popup)).toHaveCount(100);
});

test('undo leaves the shown entry if the restored one is not in the list', async () => {
	const detail = page.getByRole('complementary');
	await row('Worker').click();
	await button('Löschen', detail).click();
	await expect(row('Worker')).toHaveCount(0);
	await side('Docs').click();
	await expect(detail.getByText('Web Crypto')).toBeVisible();
	await button('Rückgängig').click();
	await expect(side('Work').getByText('2', { exact: true })).toBeVisible();
	await expect(detail.getByText('Web Crypto')).toBeVisible();
	await expect(detail.getByText('Worker')).toHaveCount(0);
});

test('a new entry beyond the limit does not raise it', async () => {
	await many(150);
	await button('Neu').click();
	await field('Titel', dialog()).fill('Ganz neu');
	await field('Adresse', dialog()).fill('new.example');
	await button('Speichern', dialog()).click();
	await expect(dialog()).toBeHidden();
	await expect(heading('Ganz neu')).toBeVisible();
	await expect(heading('Alle Einträge')).toBeFocused();
	await expect(rows()).toHaveCount(100);
	await expect(text('Gespeichert', page.getByRole('status'))).toHaveCount(0);

	// Nor does the detail show it while another entry is edited there
	const detail = page.getByRole('complementary');
	await button('Bearbeiten', detail).click();
	await button('Neu').click();
	await field('Adresse', dialog()).fill('editing.example');
	await button('Speichern', dialog()).click();
	const toast = page.getByRole('status').filter({ hasText: 'Gespeichert' });
	await expect(toast).toContainText('Privat / Ohne Ordner');
	await expect(field('Titel', detail)).toHaveValue('Ganz neu');
	await button('Schließen', toast).click();
	await expect(toast).toHaveCount(0);
	await button('Abbrechen', detail).click();

	// Without the detail beside the list a message says it
	await page.setViewportSize({ width: 1000, height: 900 });
	await expect(page.getByRole('complementary')).toHaveCount(0);
	await button('Neu').click();
	await field('Adresse', dialog()).fill('narrow.example');
	await button('Speichern', dialog()).click();
	await expect(toast).toContainText('Privat / Ohne Ordner');
	await expect(dialog()).toHaveCount(0);
	await expect(heading('Alle Einträge')).toBeFocused();
	await expect(rows()).toHaveCount(100);

	const popup = await openPopup(context, extensionId);
	await expect(rows(popup)).toHaveCount(100);
	await button('Neue Notiz', popup).click();
	await field('Notiz', popup).fill('Kurz');
	await button('Speichern', popup).click();
	await expect(text('Gespeichert', popup)).toBeVisible();
	await expect(heading('WireLock', popup)).toBeFocused();
	await expect(rows(popup)).toHaveCount(100);
});
