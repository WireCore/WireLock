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
	contents,
	createVault,
	launchExtension,
	openApp,
	openPopup,
	seed,
} from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const EXISTS = 'Diesen Tag gibt es in diesem Tresor schon.';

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
const row = (title: string, root: Page = page) =>
	root.locator('li button[data-row]').filter({ has: text(title, root) });
const swatch = (name: string, root: Page | Locator = page) =>
	root.getByRole('radio', { name, exact: true });
const tagInput = (root: Page | Locator = page) =>
	root.getByRole('combobox', { name: 'Tags', exact: true });
// A tag in the form, by the button which takes it away
const chip = (name: string, root: Page | Locator = page) =>
	root.locator('[data-part="item-preview"]').filter({ hasText: name });
// A row of the view which manages the tags
const tagRow = (name: string) =>
	page
		.getByRole('region', { name: 'Tags' })
		.getByRole('listitem')
		.filter({ has: text(name) });
const detail = () => page.getByRole('complementary');

async function openForm(root: Page, title: string) {
	const popup = root !== page;
	if (popup) await button(`Details zu „${title}“`, root).press('Enter');
	else await row(title).press('Enter');
	await button('Bearbeiten', root).press('Enter');
}

async function addTag(name: string) {
	await field('Name').fill(name);
	await field('Name').press('Enter');
	await expect(tagRow(name)).toBeVisible();
	await expect(field('Name')).toHaveValue('');
}

const showPopup = async () => {
	const popup = await openPopup(context, extensionId);
	await popup.setViewportSize({ width: 380, height: 600 });
	return popup;
};

const bookmark = (id: string) => ({
	id,
	type: 'bookmark',
	title: id,
	url: `https://${id}.example/`,
	parentId: null,
	createdAt: 1,
});

test('tags are made, given, changed and deleted with the keyboard', async () => {
	await setUp();
	// A tag which has not arrived
	await seed(page, [{ ...bookmark('First'), tags: ['unknown'] }]);
	await side('Tags').press('Enter');
	await expect(heading('Tags')).toBeVisible();
	await expect(text('Es gibt noch keine Tags.')).toBeVisible();

	await field('Name').pressSequentially('Doku');
	await page.keyboard.press('Tab');
	await expect(swatch('Rot')).toBeFocused();
	await page.keyboard.press('ArrowLeft');
	await page.keyboard.press('ArrowLeft');
	await expect(swatch('Violett')).toBeChecked();
	await page.keyboard.press('Tab');
	await page.keyboard.press('Enter');
	await expect(tagRow('Doku')).toContainText('0 Einträge');
	await expect(field('Name')).toHaveValue('');
	await expect(field('Name')).toBeFocused();

	// A known one and a new one in the popup
	const popup = await showPopup();
	await openForm(popup, 'First');
	await tagInput(popup).pressSequentially('do');
	await popup.keyboard.press('ArrowDown');
	await popup.keyboard.press('Enter');
	await tagInput(popup).pressSequentially('Node');
	await popup.keyboard.press('Enter');
	await expect(chip('Doku', popup)).toBeVisible();
	await expect(chip('Node', popup)).toBeVisible();
	await expect(tagRow('Node')).toHaveCount(0);
	await button('Speichern', popup).press('Enter');
	await expect(text('Doku', popup.getByRole('definition'))).toBeVisible();
	await expect(text('Node', popup.getByRole('definition'))).toBeVisible();
	await popup.close();

	await expect(tagRow('Node')).toContainText('1 Eintrag');
	await button('Tag Doku umbenennen').press('Enter');
	await expect(field('Name', dialog())).toBeFocused();
	await field('Name', dialog()).fill('Handbuch');
	await page.keyboard.press('Enter');
	await expect(dialog()).toHaveCount(0);
	await expect(button('Tag Handbuch umbenennen')).toBeFocused();
	await button('Farbe von Handbuch ändern').press('Enter');
	await expect(swatch('Violett', dialog())).toBeChecked();
	await swatch('Violett', dialog()).press('ArrowRight');
	await expect(swatch('Pink', dialog())).toBeChecked();
	await button('Speichern', dialog()).press('Enter');
	await expect(dialog()).toHaveCount(0);

	await button('Tag Node löschen').press('Enter');
	await expect(dialog()).toContainText('Tag „Node“ löschen?');
	await expect(dialog()).toContainText(
		'„Node“ wird von einem Eintrag entfernt.'
	);
	await button('Löschen', dialog()).press('Enter');
	await expect(tagRow('Node')).toHaveCount(0);
	await expect(heading('Tags')).toBeFocused();

	await side('Alle Einträge').press('Enter');
	await row('First').press('Enter');
	await expect(text('Handbuch', detail())).toBeVisible();
	await expect(text('Node', detail())).toHaveCount(0);
	const [first] = (await contents(page)).filter((i) => i.type === 'bookmark');
	expect(first.tags).toEqual([
		'unknown',
		expect.any(String),
		expect.any(String),
	]);
});

test('the names stay when the form changes the vault', async () => {
	await setUp();
	await button('Neuer Tresor', nav()).click();
	await field('Name', dialog()).fill('Work');
	await button('Tresor anlegen', dialog()).click();
	await side('Tags').click();
	await addTag('Doku');

	await button('Neu').click();
	await field('Titel', dialog()).fill('First');
	await field('Adresse', dialog()).fill('example.com');
	await tagInput(dialog()).fill('doku');
	await page.keyboard.press('Enter');
	// As the tag is written already
	await expect(chip('Doku', dialog())).toBeVisible();
	await field('Tresor', dialog()).selectOption({ label: 'Work' });
	await expect(chip('Doku', dialog())).toBeVisible();
	// Not confirmed with Enter
	await tagInput(dialog()).fill('Offen');
	await button('Speichern', dialog()).click();

	await expect(dialog()).toHaveCount(0);
	await expect(text('Doku', detail())).toBeVisible();
	await expect(text('Offen', detail())).toBeVisible();
	await side('Tags').click();
	// One in each vault, which now have headings
	await expect(tagRow('Doku')).toHaveCount(2);
	await expect(heading('Privat')).toBeVisible();
	await expect(heading('Work')).toBeVisible();
	await expect(tagRow('Offen')).toHaveCount(1);
});

test('the popup makes a tag with a colour from its form', async () => {
	await setUp();
	await seed(page, [bookmark('First')]);
	const popup = await showPopup();
	await openForm(popup, 'First');
	await field('Titel', popup).fill('Typed');
	await tagInput(popup).fill('Node');

	await button('Tag anlegen', popup).press('Enter');
	await expect(heading('Neuer Tag', popup)).toBeVisible();
	await expect(field('Titel', popup)).toBeHidden();
	await expect(field('Name', popup)).toBeFocused();
	await expect(field('Name', popup)).toHaveValue('Node');
	await swatch('Rot', popup).press('ArrowRight');
	await expect(swatch('Orange', popup)).toBeChecked();
	await button('Tag anlegen', popup).press('Enter');

	await expect(heading('Eintrag bearbeiten', popup)).toBeVisible();
	await expect(button('Tag anlegen', popup)).toBeFocused();
	await expect(chip('Node', popup)).toBeVisible();
	await expect(tagInput(popup)).toHaveValue('');
	await expect(field('Titel', popup)).toHaveValue('Typed');

	// Taken: the input stays
	await button('Tag anlegen', popup).press('Enter');
	await field('Name', popup).fill('node');
	await button('Tag anlegen', popup).press('Enter');
	await expect(text(EXISTS, popup)).toBeVisible();
	await expect(field('Name', popup)).toHaveValue('node');
	await button('Zurück', popup).press('Enter');
	await expect(button('Tag anlegen', popup)).toBeFocused();

	await button('Speichern', popup).press('Enter');
	await expect(text('Node', popup.getByRole('definition'))).toBeVisible();
	await side('Tags').click();
	await expect(tagRow('Node')).toContainText('1 Eintrag');
});

test('shows the suggestion which the arrow keys reach', async () => {
	await setUp();
	await seed(page, [
		bookmark('First'),
		...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({
			id: `t${n}`,
			type: 'tag',
			name: `Tag ${n}`,
			color: 'red',
			parentId: null,
			createdAt: n,
		})),
	]);
	const popup = await showPopup();
	await openForm(popup, 'First');
	await tagInput(popup).focus();
	await popup.keyboard.press('ArrowDown');
	const list = popup.getByRole('listbox');
	// It moves in
	await list.evaluate((el) =>
		Promise.all(el.getAnimations().map((a) => a.finished))
	);
	for (let i = 0; i < 7; i++) await popup.keyboard.press('ArrowDown');
	const last = popup.getByRole('option', { name: 'Tag 8' });
	await expect(last).toHaveAttribute('aria-selected', 'true');
	await expect(last).toBeInViewport({ ratio: 0.9 });
});

test('asks before it drops a tag which is only typed', async () => {
	await setUp();
	await button('Neu').click();
	await tagInput(dialog()).fill('Node');
	await button('Schließen', dialog()).click();
	await expect(text('Änderungen verwerfen?')).toBeVisible();
	await button('Weiter bearbeiten').click();
	await expect(tagInput(dialog())).toHaveValue('Node');
});

test('keeps the input when a tag cannot be saved', async () => {
	await setUp('browsercloud');
	await side('Tags').click();
	await addTag('Doku');
	await field('Name').fill(' DOKU ');
	await button('Tag anlegen').click();
	await expect(text(EXISTS)).toBeVisible();
	await expect(tagRow('Doku')).toHaveCount(1);

	// Nothing fits any more
	await page.evaluate(async () => {
		const { sync } = chrome.storage;
		for (let i = 0; ; i++) {
			const room = 102_400 - 1_024 - (await sync.getBytesInUse(null));
			if (room < 20) return;
			const key = `rest${i}`;
			const size = Math.min(8_000, room) - key.length - 2;
			await sync.set({ [key]: 'x'.repeat(size) });
		}
	});
	await field('Name').fill('Node');
	await expect(text(EXISTS)).toHaveCount(0);
	await button('Tag anlegen').click();
	await expect(page.getByRole('alert')).toContainText(
		'Kein Platz mehr in der Browsercloud'
	);
	await expect(field('Name')).toHaveValue('Node');
	await expect(tagRow('Node')).toHaveCount(0);
});
