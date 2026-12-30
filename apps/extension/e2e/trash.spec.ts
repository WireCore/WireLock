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
	contents,
	createVault,
	failOnPageError,
	launchExtension,
	openApp,
	openPopup,
	seed,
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
	await button('Messe wiederherstellen', trashed('Messe')).click();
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
	await button('First wiederherstellen', trashed('First')).press('Enter');
	await expect(trashed('First')).toHaveCount(0);
	await expect(
		button('Second wiederherstellen', trashed('Second'))
	).toBeFocused();

	await button('Second endgültig löschen', trashed('Second')).press('Enter');
	await expect(dialog()).toContainText('„Second“ endgültig löschen?');
	await expect(dialog()).toContainText('nicht rückgängig');
	await button('Abbrechen', dialog()).click();
	await expect(
		button('Second endgültig löschen', trashed('Second'))
	).toBeFocused();
	await button('Second endgültig löschen', trashed('Second')).press('Enter');
	await button('Endgültig löschen', dialog()).click();
	await expect(trashed('Second')).toHaveCount(0);
	await expect(
		button('Third wiederherstellen', trashed('Third'))
	).toBeFocused();

	await button('Third wiederherstellen', trashed('Third')).click();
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

test('the popup empties the trash', async () => {
	await setUp();
	for (const title of ['First', 'Second']) {
		await addBookmark(title);
		await deleteEntry(title);
	}
	const popup = await openPopup(context, extensionId);
	await popup.locator('[data-row="trash"]').click();
	await button('Leeren', popup).click();
	await expect(dialog(popup)).toContainText(
		'2 Einträge werden endgültig gelöscht.'
	);
	expect(await contents(page)).toHaveLength(2);
	await button('Endgültig löschen', dialog(popup)).click();
	await expect(text(EMPTY, popup)).toBeVisible();
	expect(await contents(page)).toEqual([]);
});

test('shows a long trash in steps', async () => {
	await setUp();
	await seed(
		page,
		Array.from({ length: 120 }, (_, i) => ({
			id: `e${i}`,
			type: 'note',
			content: `Notiz ${i}`,
			parentId: null,
			createdAt: 1,
		}))
	);
	// Deleted one by one, the first one last
	await page.evaluate(async (now) => {
		const all = await chrome.storage.local.get<Record<string, object>>();
		await chrome.storage.local.set(
			Object.fromEntries(
				Object.entries(all)
					.filter(([key]) => key.startsWith('wl1:item:e'))
					.map(([key, record]) => [
						key,
						{ ...record, t: now - Number(key.slice(10)) },
					])
			)
		);
	}, Date.now());
	const popup = await openPopup(context, extensionId);
	await popup.locator('[data-row="trash"]').click();
	await showTrash();
	for (const root of [page, popup]) {
		await expect(root.locator('[data-restore]')).toHaveCount(100);
		await button('Weitere anzeigen (20)', root).press('Enter');
		await expect(root.locator('[data-restore]')).toHaveCount(120);
		await expect(button('Notiz 100 wiederherstellen', root)).toBeFocused();
		await expect(root.getByText(/^Weitere anzeigen/)).toHaveCount(0);
	}
});

test('shows what has no date in the trash, restores and deletes it', async () => {
	await setUp();
	const note = (id: string) => ({
		id,
		type: 'note',
		content: `Notiz ${id}`,
		parentId: null,
		createdAt: 1,
	});
	await seed(page, ['a', 'b', 'c', 'd', 'e'].map(note));
	// Anything can write the time. What is no number is not in the trash.
	await page.evaluate(async () => {
		const all = await chrome.storage.local.get<Record<string, object>>();
		const times = { a: 1e300, b: 8.64e15 + 1, c: -9e15, d: -1e300, e: 'x' };
		await chrome.storage.local.set(
			Object.fromEntries(
				Object.entries(times).map(([id, t]) => {
					const key = `wl1:item:${id}`;
					const record = Object.entries(all).find(
						([k]) => k === key
					)!;
					return [key, { ...record[1], t }];
				})
			)
		);
	});
	const popup = await openPopup(context, extensionId);
	await popup.locator('[data-row="trash"]').click();
	await showTrash();
	let left = 4;
	for (const [root, back, gone] of [
		[page, 'a', 'b'],
		[popup, 'c', 'd'],
	] as const) {
		await expect(root.locator('[data-restore]')).toHaveCount(left);
		await expect(trashed(`Notiz ${back}`, root)).toContainText(
			'noch 30 Tage'
		);
		await expect(trashed(`Notiz ${back}`, root)).not.toContainText(
			'gelöscht am'
		);
		await button(`Notiz ${back} wiederherstellen`, root).click();
		await expect(trashed(`Notiz ${back}`, root)).toHaveCount(0);
		await button(`Notiz ${gone} endgültig löschen`, root).click();
		await button('Endgültig löschen', dialog(root)).click();
		await expect(trashed(`Notiz ${gone}`, root)).toHaveCount(0);
		left -= 2;
	}
	await expect(text(EMPTY)).toBeVisible();
	await expect(text(EMPTY, popup)).toBeVisible();
	const keys = await page.evaluate(async () =>
		Object.keys(await chrome.storage.local.get(null)).filter((key) =>
			key.startsWith('wl1:item:')
		)
	);
	expect(keys.sort()).toEqual(['a', 'c', 'e'].map((id) => `wl1:item:${id}`));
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
	await button(
		`${UNREADABLE} wiederherstellen`,
		trashed(UNREADABLE).first()
	).click();
	await expect(trashed(UNREADABLE)).toHaveCount(1);
	await button('Papierkorb leeren').click();
	await expect(dialog()).toContainText(
		'Ein unlesbarer Eintrag wird endgültig gelöscht.'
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

	await expect(dialog()).toContainText(
		'Der Tresor wird mit einem Eintrag oder Ordner gelöscht. Auch sein Papierkorb wird gelöscht, darin liegt eines davon.'
	);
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

// Writes of this page wait until `release`
const holdWrites = (root: Page) =>
	root.evaluate(() => {
		const set = chrome.storage.local.set.bind(chrome.storage.local);
		const held: (() => void)[] = [];
		Object.assign(window, {
			release: () => {
				chrome.storage.local.set = set;
				held.forEach((write) => write());
			},
		});
		chrome.storage.local.set = (data: Record<string, unknown>) =>
			new Promise<void>((resolve, reject) =>
				held.push(() => void set(data).then(resolve, reject))
			);
	});
const release = (root: Page) =>
	root.evaluate(() => (window as unknown as { release(): void }).release());

test('says that a restored entry has lost its folder', async () => {
	await setUp();
	await button('Neuer Tresor', nav()).click();
	await field('Name', dialog()).fill('Work');
	await button('Tresor anlegen', dialog()).click();
	await side('Privat').click();
	await addFolder('Docs');
	await addBookmark('First', 'Docs');
	await side('Docs').click();
	await deleteEntry('First');
	await button('Ordner-Aktionen').click();
	await button('In anderen Tresor oder Ordner verschieben', dialog()).click();
	await field('Tresor', dialog()).selectOption({ label: 'Work' });
	await button('Verschieben', dialog()).click();
	await expect(dialog()).toHaveCount(0);

	await showTrash();
	const region = page.getByRole('region', { name: 'Papierkorb' });
	// The live region is there before it has anything to say
	await expect(region.getByRole('status')).toHaveCount(1);
	await button('First wiederherstellen').click();

	await expect(region.getByRole('status')).toHaveText(
		'„First“ liegt jetzt ohne Ordner.'
	);
});

test('empties nothing whose vault is not here', async () => {
	await setUp();
	await addBookmark('First');
	await addBookmark('Early');
	await deleteEntry('Early');
	// Its vault has not arrived
	await page.evaluate(async () => {
		const all = await chrome.storage.local.get(null);
		for (const [key, value] of Object.entries(all))
			if (key.startsWith('wl1:item:') && 't' in (value as object))
				await chrome.storage.local.set({
					[key]: { ...(value as object), v: 'missing' },
				});
	});
	await showTrash();
	await expect(trashed(UNREADABLE)).toBeVisible();
	// Nothing clears it by itself
	await expect(trashed(UNREADABLE)).not.toContainText('Tag');
	await expect(button('Papierkorb leeren')).toHaveCount(0);

	await side('Alle Einträge').click();
	await deleteEntry('First');
	await showTrash();
	await button('Papierkorb leeren').click();
	await expect(dialog()).toContainText(
		'Ein Eintrag wird endgültig gelöscht.'
	);
	await button('Endgültig löschen', dialog()).click();

	await expect(trashed('First')).toHaveCount(0);
	await expect(trashed(UNREADABLE)).toBeVisible();
});

for (const where of ['popup', 'full page'])
	test(`cancelling the question for a folder keeps it in the ${where}`, async () => {
		await setUp();
		await addFolder('Docs');
		await addBookmark('First', 'Docs');
		let root = page;
		if (where === 'popup') {
			root = await openPopup(context, extensionId);
			await row('Docs', root).click();
		} else await side('Docs').click();
		const trigger = button(
			where === 'popup' ? 'Ordner bearbeiten' : 'Ordner-Aktionen',
			root
		);
		const ask = async () => {
			await trigger.click();
			await (
				where === 'popup'
					? root.getByRole('menuitem', { name: 'Ordner löschen' })
					: button('Ordner löschen', dialog(root))
			).click();
			await expect(dialog(root)).toContainText('Ordner „Docs“ löschen?');
		};

		await ask();
		await button('Abbrechen', dialog(root)).click();
		await expect(dialog(root)).toHaveCount(0);
		await expect(trigger).toBeFocused();
		await ask();
		await root.keyboard.press('Escape');
		await expect(dialog(root)).toHaveCount(0);
		await expect(trigger).toBeFocused();

		await expect(heading('Docs', root)).toBeVisible();
		await expect(row('First', root)).toBeVisible();
	});

for (const where of ['popup', 'full page'])
	test(`keeps a form opened while an entry is deleted in the ${where}`, async () => {
		await setUp();
		await addBookmark('First');
		let root = page;
		if (where === 'popup') {
			root = await openPopup(context, extensionId);
			await button('Details zu „First“', root).click();
		}
		await holdWrites(root);
		await button('Löschen', root).click();
		await button('Bearbeiten', root).click();
		await field('Titel', root).fill('Typed');

		await release(root);

		await expect(toast('First', root)).toBeVisible();
		await expect(field('Titel', root)).toHaveValue('Typed');
	});

test('keeps a note typed while it is deleted in the popup', async () => {
	await setUp();
	await writeNote('Old text');
	await expect(dialog()).toBeHidden();
	const popup = await openPopup(context, extensionId);
	await row('Old text', popup).click();
	await holdWrites(popup);
	await button('Löschen', popup).click();
	await field('Notiz', popup).fill('Typed');

	await release(popup);

	await expect(toast('Old text', popup)).toBeVisible();
	await expect(field('Notiz', popup)).toHaveValue('Typed');
});

test('returns to the field when the way to the trash is not taken', async () => {
	await setUp('browsercloud');
	await addFolder('Docs');
	await addBookmark('Inside', 'Docs');
	await addBookmark('Gone');
	await deleteEntry('Gone');
	await side('Docs').click();
	const detail = page.getByRole('complementary');
	await button('Bearbeiten', detail).click();
	const title = field('Titel', detail);
	await title.fill('Typed');
	await leaveFree(0);
	await deleteShownFolder();
	await button('In den Papierkorb', dialog()).click();
	await button('Papierkorb öffnen', dialog()).click();

	await button('Weiter bearbeiten').click();

	await expect(title).toBeFocused();
	await expect(title).toHaveValue('Typed');
});

test('deleting a folder beside an open form keeps the input and the focus', async () => {
	await setUp();
	await addFolder('Docs');
	await addBookmark('Inside', 'Docs');
	await side('Docs').click();
	const detail = page.getByRole('complementary');
	await button('Bearbeiten', detail).click();
	await field('Titel', detail).fill('Typed');

	await deleteShownFolder();
	await button('In den Papierkorb', dialog()).click();

	await expect(heading('Alle Einträge')).toBeFocused();
	await expect(field('Titel', detail)).toHaveValue('Typed');
});

test('counts what arrives in a deleted folder while emptying asks', async () => {
	await setUp();
	await addFolder('Docs');
	await addBookmark('One', 'Docs');
	await addBookmark('Two', 'Docs');
	await side('Docs').click();
	await deleteShownFolder();
	await button('In den Papierkorb', dialog()).click();
	await showTrash();
	await expect(trashed('Docs')).toContainText('Ordner mit 2 Einträgen');
	// One of them has not arrived yet
	const late = await page.evaluate(async () => {
		const all =
			await chrome.storage.local.get<Record<string, object>>(null);
		const [last] = Object.entries(all)
			.filter(([key]) => key.startsWith('wl1:item:'))
			.sort(
				([, a], [, b]) =>
					JSON.stringify(b).length - JSON.stringify(a).length
			);
		await chrome.storage.local.remove(last[0]);
		return last;
	});
	await expect(trashed('Docs')).toContainText('Ordner mit einem Eintrag');
	await button('Papierkorb leeren').click();
	await expect(dialog()).toContainText('mit einem Eintrag');

	await page.evaluate(
		([key, value]) => chrome.storage.local.set({ [key]: value }),
		late
	);

	await expect(dialog()).toContainText('mit 2 Einträgen');
	await button('Endgültig löschen', dialog()).click();
	await expect(text(EMPTY)).toBeVisible();
});

// Makes the record of each entry so large that a time stamp does not fit
const pad = () =>
	page.evaluate(async () => {
		const { sync } = chrome.storage;
		for (const [key, value] of Object.entries(await sync.get(null))) {
			if (!key.startsWith('wl1:item:')) continue;
			const size = key.length + JSON.stringify(value).length;
			await sync.set({
				[key]: {
					...(value as object),
					pad: 'x'.repeat(8_192 - size - ',"pad":""'.length - 5),
				},
			});
		}
	});

test('says that an entry is too large for the trash', async () => {
	await setUp('browsercloud');
	await addBookmark('First');
	await pad();

	await deleteShownEntry('First');

	await expect(dialog()).toContainText(
		'Für den Papierkorb ist der Eintrag zu groß.'
	);
	await expect(button('Papierkorb öffnen', dialog())).toHaveCount(0);
	await button('Endgültig löschen', dialog()).click();
	await expect(row('First')).toHaveCount(0);
});

test('says that an entry in a folder is too large for the trash', async () => {
	await setUp('browsercloud');
	await addFolder('Docs');
	await addBookmark('First', 'Docs');
	await pad();
	await side('Docs').click();
	await deleteShownFolder();
	await button('In den Papierkorb', dialog()).click();

	await expect(dialog()).toContainText(
		'Ein Eintrag darin ist zu groß für den Papierkorb. Verschiebe oder lösche ihn zuerst einzeln.'
	);
	await expect(button('Endgültig löschen', dialog())).toBeVisible();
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
