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
	alertOf,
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
// The heading of the view; the sidebar has one of the same name
const title = () => page.getByRole('heading', { name: 'Tags', level: 1 });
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

const tag = (id: string, name: string, color = 'red') => ({
	id,
	type: 'tag',
	name,
	color,
	parentId: null,
	createdAt: 1,
});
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
	await button('Verwalten', nav()).press('Enter');
	await expect(title()).toBeVisible();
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
	await button('Farbe von Handbuch ändern, jetzt Violett').press('Enter');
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
	await expect(title()).toBeFocused();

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

async function addVault(name: string) {
	await button('Neuer Tresor', nav()).click();
	await field('Name', dialog()).fill(name);
	await button('Tresor anlegen', dialog()).click();
	await expect(side(name)).toBeVisible();
}
const removeChip = (name: string, root: Page | Locator) =>
	chip(name, root).getByRole('button').click();
const tagsIn = (root: Page | Locator) =>
	root.locator('dt:text-is("Tags") + dd > *');

test.describe('a form saves what was changed in it', () => {
	test.beforeEach(async () => {
		await setUp();
		await seed(page, [
			tag('doku', 'Doku', 'blue'),
			{ ...bookmark('First'), tags: ['doku'] },
		]);
	});

	test('also of a note, which the filter then finds', async () => {
		await seed(page, [bookmark('Second')]);
		await button('Neu').click();
		const form = dialog().locator('form');
		await dialog()
			.getByLabel('Art des Eintrags')
			.getByText('Notiz', { exact: true })
			.click();
		await field('Notiz', form).fill('Idee');
		await tagInput(form).fill('Doku');
		await tagInput(form).press('ArrowDown');
		await tagInput(form).press('Enter');
		await expect(chip('Doku', form)).toBeVisible();
		await button('Speichern', dialog()).click();
		await expect(dialog()).toHaveCount(0);
		await row('Idee').click();
		await expect(tagsIn(detail())).toHaveText(['Doku']);

		await expect(row('Second')).toBeVisible();
		await page
			.getByRole('group', { name: 'Nach Tags filtern, mehrere möglich' })
			.getByRole('button', { name: 'Doku' })
			.click();
		await expect(row('Second')).toHaveCount(0);
		await expect(row('Idee')).toBeVisible();
	});

	test('keeps a tag which another window has added', async () => {
		await openForm(page, 'First');
		const popup = await showPopup();
		await openForm(popup, 'First');
		await tagInput(popup).fill('Vue');
		await button('Speichern', popup).click();
		await expect(tagsIn(popup)).toHaveText(['Doku', 'Vue']);

		await tagInput(detail()).fill('Node');
		await button('Speichern', detail()).click();

		await expect(tagsIn(detail())).toHaveText(['Doku', 'Node', 'Vue']);
	});

	test('removes a tag of an entry which another window has moved', async () => {
		await addVault('Work');
		await side('Alle Einträge').click();
		const popup = await showPopup();
		await openForm(popup, 'First');
		await openForm(page, 'First');
		await tagInput(detail()).fill('Vue');
		await field('Tresor', detail()).selectOption({ label: 'Work' });
		await button('Speichern', detail()).click();
		await expect(tagsIn(detail())).toHaveText(['Doku', 'Vue']);

		await removeChip('Doku', popup);
		await button('Speichern', popup).click();

		await expect(tagsIn(popup)).toHaveText(['Vue']);
	});

	test('does both with an entry which was given a tag and moved', async () => {
		await addVault('Work');
		await side('Alle Einträge').click();
		await openForm(page, 'First');
		const popup = await showPopup();
		await openForm(popup, 'First');
		await tagInput(popup).fill('Vue');
		await field('Tresor', popup).selectOption({ label: 'Work' });
		await button('Speichern', popup).click();
		await expect(tagsIn(popup)).toHaveText(['Doku', 'Vue']);

		await removeChip('Doku', detail());
		await tagInput(detail()).fill('Node');
		await button('Speichern', detail()).click();

		await expect(tagsIn(detail())).toHaveText(['Node', 'Vue']);
		await expect(detail()).toContainText('TresorWork');
	});

	async function deleteDoku() {
		await button('Verwalten', nav()).click();
		await button('Tag Doku löschen').click();
		await button('Löschen', dialog()).click();
		await expect(tagRow('Doku')).toHaveCount(0);
	}
	async function renameDoku() {
		await button('Verwalten', nav()).click();
		await button('Tag Doku umbenennen').click();
		await field('Name', dialog()).fill('Handbuch');
		await button('Speichern', dialog()).click();
		await expect(tagRow('Handbuch')).toBeVisible();
	}
	async function retype(name: string, root: Page | Locator) {
		await removeChip(name, root);
		await expect(chip(name, root)).toHaveCount(0);
		await tagInput(root).fill(name);
		await tagInput(root).press('Enter');
		await expect(chip(name, root)).toBeVisible();
	}

	test('leaves a tag deleted which the form still shows', async () => {
		const popup = await showPopup();
		await openForm(popup, 'First');
		await deleteDoku();

		await expect(chip('Doku', popup)).toBeVisible();
		await field('Titel', popup).fill('Changed');
		await button('Speichern', popup).click();

		await expect(heading('Changed', popup)).toBeVisible();
		await expect(tagsIn(popup)).toHaveCount(0);
		await expect(text('Es gibt noch keine Tags.')).toBeVisible();
	});

	test('makes a deleted tag again whose name is typed again', async () => {
		const popup = await showPopup();
		await openForm(popup, 'First');
		await deleteDoku();

		await retype('Doku', popup);
		await button('Speichern', popup).click();

		await expect(tagsIn(popup)).toHaveText(['Doku']);
		await expect(tagRow('Doku')).toContainText('1 Eintrag');
		await expect(button('Farbe von Doku ändern, jetzt Blau')).toBeVisible();
	});

	test('gives a tag again which another window took off the entry', async () => {
		await openForm(page, 'First');
		const popup = await showPopup();
		await openForm(popup, 'First');
		await removeChip('Doku', popup);
		await button('Speichern', popup).click();
		await expect(heading('First', popup)).toBeVisible();
		await expect(tagsIn(popup)).toHaveCount(0);

		await retype('Doku', detail());
		await button('Speichern', detail()).click();

		await expect(tagsIn(detail())).toHaveText(['Doku']);
	});

	test('removes a tag which was renamed while the form shows it', async () => {
		const popup = await showPopup();
		await openForm(popup, 'First');
		await renameDoku();

		await removeChip('Doku', popup);
		await button('Speichern', popup).click();

		await expect(heading('First', popup)).toBeVisible();
		await expect(tagsIn(popup)).toHaveCount(0);
		await expect(tagRow('Handbuch')).toContainText('0 Einträge');
	});

	test('keeps a tag which was renamed while the form shows it', async () => {
		const popup = await showPopup();
		await openForm(popup, 'First');
		await renameDoku();

		await field('Titel', popup).fill('Changed');
		await button('Speichern', popup).click();
		await expect(tagsIn(popup)).toHaveText(['Handbuch']);
		await expect(tagRow('Doku')).toHaveCount(0);
	});
});

test('counts the trash when a tag is deleted', async () => {
	await setUp();
	await seed(page, [
		tag('a', 'Doku'),
		tag('b', 'Vue', 'mauve'),
		{ ...bookmark('Live'), tags: ['a'] },
		{ ...bookmark('Gone'), tags: ['a', 'b'] },
	]);
	await page.evaluate(async () => {
		const key = 'wl1:item:Gone';
		const { [key]: record } = await chrome.storage.local.get(key);
		await chrome.storage.local.set({
			[key]: { ...(record as object), t: Date.now() },
		});
	});
	await button('Verwalten', nav()).click();
	await expect(tagRow('Doku')).toContainText('1 Eintrag');
	await expect(button('Farbe von Vue ändern, jetzt Neutral')).toBeVisible();

	await button('Tag Doku löschen').click();
	await expect(dialog()).toContainText(
		'„Doku“ wird von 2 Einträgen entfernt. Davon im Papierkorb: 1.'
	);
	await button('Abbrechen', dialog()).click();
	await button('Tag Vue löschen').click();
	await expect(dialog()).toContainText(
		'„Vue“ wird von einem Eintrag entfernt. Davon im Papierkorb: 1.'
	);
});

test('focuses the heading when the tag was gone before it is deleted', async () => {
	await setUp();
	await seed(page, [tag('a', 'Doku'), tag('b', 'Vue')]);
	await button('Verwalten', nav()).click();
	await button('Tag Doku löschen').click();
	await page.evaluate(() => chrome.storage.local.remove('wl1:item:a'));
	await expect(page.locator('[data-remove="a"]')).toHaveCount(0);

	await button('Löschen', dialog()).click();

	await expect(dialog()).toHaveCount(0);
	await expect(title()).toBeFocused();
});

test('names the tags of a vault before it is deleted', async () => {
	await setUp();
	await seed(page, [tag('a', 'Doku')]);
	await addVault('Work');
	await side('Privat').click();
	const ask = async () => {
		await button('Tresor-Aktionen').click();
		await button('Tresor löschen', dialog()).click();
	};

	await ask();
	await expect(dialog()).toContainText(
		'Der Tresor wird mit einem Tag gelöscht. Das lässt'
	);
	await expect(dialog()).not.toContainText('Der Tresor ist leer.');
	await button('Abbrechen', dialog()).click();

	await button('Neu').click();
	await field('Adresse', dialog()).fill('example.com');
	await tagInput(dialog()).fill('Vue');
	await button('Speichern', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await ask();
	await expect(dialog()).toContainText(
		'Der Tresor wird mit einem Eintrag oder Ordner gelöscht. Auch seine 2 Tags werden gelöscht. Das lässt'
	);
});

test('the names stay when the form changes the vault', async () => {
	await setUp();
	await addVault('Work');
	await button('Verwalten', nav()).click();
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
	await button('Verwalten', nav()).click();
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
	await button('Verwalten', nav()).click();
	await expect(tagRow('Node')).toContainText('1 Eintrag');
});

test('shows the suggestion which the arrow keys reach', async () => {
	await setUp();
	await seed(page, [
		bookmark('First'),
		...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => tag(`t${n}`, `Tag ${n}`)),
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

test('shows what another window has made of the same tag', async () => {
	await setUp();
	await seed(page, [tag('t', 'Doku')]);
	await button('Verwalten', nav()).click();
	await button('Tag Doku umbenennen').click();
	await field('Name', dialog()).fill('Mine');
	await seed(page, [tag('t', 'Theirs', 'blue')]);
	await expect(swatch('Blau', dialog())).toBeChecked();
	await button('Speichern', dialog()).click();

	const notice = alertOf(page).filter({
		hasText: 'Inzwischen woanders geändert',
	});
	await expect(notice).toHaveCount(1);
	await expect(notice).toContainText('Theirs');
	await expect(field('Name', dialog())).toHaveValue('Mine');
	// The color which was picked next is meant so
	await swatch('Rot', dialog()).press('Space');
	await button('Speichern', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await expect(button('Farbe von Mine ändern, jetzt Rot')).toBeVisible();

	// The color alone
	await button('Farbe von Mine ändern, jetzt Rot').click();
	await swatch('Pink', dialog()).press('Space');
	await seed(page, [tag('t', 'Mine', 'green')]);
	await button('Speichern', dialog()).click();
	await expect(notice).toHaveCount(1);
	await button('Anderen Stand übernehmen', notice).click();
	await expect(swatch('Grün', dialog())).toBeChecked();
	await button('Speichern', dialog()).click();
	await expect(button('Farbe von Mine ändern, jetzt Grün')).toBeVisible();
});

test('keeps the input when a tag cannot be saved', async () => {
	await setUp('browsercloud');
	await button('Verwalten', nav()).click();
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
