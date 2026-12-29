import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	PASSWORD,
	alertOf,
	contents,
	createVault,
	failOnPageError,
	holdReading,
	launchExtension,
	openApp,
	seed as seedVault,
} from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const SAVE_FAILED =
	'Das Speichern hat nicht geklappt. Deine Eingabe bleibt stehen.';
const PAGE = {
	title: 'Worker threads',
	url: 'https://nodejs.org/api/worker_threads.html',
};

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let popup: Page;
let foreign: string[];

async function start() {
	const extension = await launchExtension(userDataDir);
	context = extension.context;
	extensionId = extension.extensionId;
	context.on('request', (request) => {
		if (/^(https?|wss?):/.test(request.url())) foreign.push(request.url());
	});
}

// The popup is a tab here: the current page of the browser is faked
async function openPopup(current: { title?: string; url?: string } = PAGE) {
	const page = await context.newPage();
	failOnPageError(page);
	await page.setViewportSize({ width: 380, height: 600 });
	await page.addInitScript((tab) => {
		const query = chrome.tabs.query.bind(chrome.tabs);
		chrome.tabs.query = ((info: { active?: boolean }) =>
			info.active
				? Promise.resolve([tab])
				: query(info)) as typeof chrome.tabs.query;
	}, current);
	await page.goto(`chrome-extension://${extensionId}/popup.html`);
	return page;
}

test.beforeEach(async () => {
	foreign = [];
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	await start();
	const app = await openApp(context, extensionId);
	await createVault(app);
	await app.close();
	popup = await openPopup();
});

test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
	expect(foreign).toEqual([]);
});

const button = (name: string, page = popup) =>
	page.getByRole('button', { name, exact: true });
const field = (label: string, page = popup) =>
	page.getByLabel(label, { exact: true });
const text = (value: string, page = popup) =>
	page.getByText(value, { exact: true });
// The button of a row which opens its entry
const row = (title: string, page = popup) =>
	page.locator('li button:not([aria-label])').filter({
		has: page.getByText(title, { exact: true }),
	});

const storedItems = () =>
	popup.evaluate(async () => {
		const all = await chrome.storage.local.get(null);
		return {
			all: JSON.stringify(all),
			ids: Object.keys(all).filter((k) => k.startsWith('wl1:item:')),
		};
	});

const breakStorage = () =>
	popup.evaluate(() => {
		chrome.storage.local.set = chrome.storage.local.remove = () =>
			Promise.reject(new Error('full'));
	});

async function addBookmark(title: string, url: string, folder?: string) {
	// In an empty vault the button is called `Diese Seite speichern`
	await popup.getByRole('button', { name: /Seite speichern$/ }).click();
	await field('Titel').fill(title);
	await field('Adresse').fill(url);
	if (folder) await field('Ordner').selectOption({ label: folder });
	await button('Speichern').click();
	await expect(button('Neue Notiz')).toBeVisible();
}

async function addFolder(name: string, page = popup) {
	await button('Neuer Ordner', page).click();
	await field('Name', page).fill(name);
	await button('Ordner anlegen', page).click();
	await expect(row(name, page)).toBeVisible();
}

// An empty one, which goes without a question
async function deleteFolder(page: Page, name: string) {
	await row(name, page).click();
	await button('Ordner bearbeiten', page).click();
	await page.getByRole('menuitem', { name: 'Ordner löschen' }).click();
	await expect(row(name, page)).toBeHidden();
}

test('shows what to do in an empty vault', async () => {
	await expect(text('Noch nichts gespeichert')).toBeVisible();
	await button('Diese Seite speichern').click();

	await expect(field('Titel')).toHaveValue(PAGE.title);
	await expect(field('Adresse')).toHaveValue(PAGE.url);
});

test('saves the current page and keeps it after a browser restart', async () => {
	await button('Diese Seite speichern').click();
	await button('Speichern').click();

	await expect(text('Gespeichert')).toBeVisible();
	await expect(text('Ohne Ordner')).toBeVisible();
	await expect(row(PAGE.title)).toBeVisible();
	await expect(text('nodejs.org')).toBeVisible();

	const stored = await storedItems();
	expect(stored.ids).toHaveLength(1);
	expect(stored.all).not.toContain('Worker');
	expect(stored.all).not.toContain('nodejs.org');

	await context.close();
	await start();
	popup = await openPopup();
	await field('Master-Passwort').fill(PASSWORD);
	await button('Entsperren').click();
	await expect(row(PAGE.title)).toBeVisible();
});

for (const [name, current] of [
	['the new tab page', { title: 'New Tab', url: 'chrome://newtab/' }],
	['the new tab page of Edge', { title: 'New Tab', url: 'edge://newtab/' }],
	['the start page of Firefox', { title: 'Home', url: 'about:home' }],
	['a page without an address', { title: 'Empty' }],
] as const) {
	test(`offers to save nothing on ${name}`, async () => {
		await popup.close();
		popup = await openPopup(current);

		await expect(text('Noch nichts gespeichert')).toBeVisible();
		await expect(button('Diese Seite speichern')).toBeHidden();
		await expect(button('Seite speichern')).toBeHidden();
	});
}

test('creates, edits, moves and deletes a bookmark', async () => {
	await addFolder('Docs');
	await addBookmark('Example', 'example.com');

	await button('Details zu „Example“').click();
	await expect(text('example.com')).toBeVisible();
	await expect(popup.getByRole('definition').first()).toHaveText(
		'Ohne Ordner'
	);
	await button('Bearbeiten').click();
	await expect(field('Adresse')).toHaveValue('https://example.com/');
	await field('Titel').fill('Changed');
	await field('Ordner').selectOption({ label: 'Docs' });
	await button('Speichern').click();

	await expect(popup.getByRole('heading', { name: 'Changed' })).toBeVisible();
	await expect(popup.getByRole('definition').first()).toHaveText('Docs');
	await button('Zurück').click();
	await expect(row('Changed')).toBeHidden();
	await row('Docs').click();
	await expect(row('Changed')).toBeVisible();

	await button('Details zu „Changed“').click();
	await button('Löschen').click();

	await expect(popup.getByRole('heading', { name: 'Docs' })).toBeVisible();
	await expect(row('Changed')).toBeHidden();
	await expect(popup.getByRole('alertdialog')).toHaveCount(0);
});

test('opens a bookmark on click and copies its link', async () => {
	await addBookmark('Example', 'https://example.com/path');
	await context.grantPermissions(['clipboard-read', 'clipboard-write']);

	await button('Link zu „Example“ kopieren').click();
	await expect
		.poll(() => popup.evaluate(() => navigator.clipboard.readText()))
		.toBe('https://example.com/path');

	await popup.evaluate(() => {
		chrome.tabs.create = (options) => {
			document.body.dataset.opened = options.url;
			return Promise.resolve({} as never);
		};
	});
	await row('Example').click();
	await expect(popup.locator('body')).toHaveAttribute(
		'data-opened',
		'https://example.com/path'
	);
});

test('creates and changes a note', async () => {
	await button('Neue Notiz').click();
	await button('Speichern').click();
	await expect(text('Schreib etwas in die Notiz.')).toBeVisible();
	await field('Notiz').fill('Move web-01\nLower the TTL first');
	await button('Speichern').click();

	await expect(text('Lower the TTL first')).toBeVisible();
	await row('Move web-01').click();
	await field('Notiz').fill('Move web-02');
	await button('Speichern').click();

	await expect(row('Move web-02')).toBeVisible();
	const stored = await storedItems();
	expect(stored.ids).toHaveLength(1);
	expect(stored.all).not.toContain('web-02');
});

test('keeps a note on a bookmark until it is emptied', async () => {
	await button('Diese Seite speichern').click();
	await field('Notiz').fill('  first line\nsecond line  ');
	await button('Speichern').click();
	await button(`Details zu „${PAGE.title}“`).click();
	// Line breaks stay
	await expect(popup.getByRole('paragraph')).toHaveText(
		'first line\nsecond line',
		{ useInnerText: true }
	);
	expect(await contents(popup)).toMatchObject([
		{ note: 'first line\nsecond line' },
	]);

	await button('Bearbeiten').click();
	await expect(field('Notiz')).toHaveValue('first line\nsecond line');
	await field('Notiz').fill('changed');
	await button('Speichern').click();
	await expect(popup.getByRole('paragraph')).toHaveText('changed');

	await button('Bearbeiten').click();
	await field('Notiz').fill('  ');
	await button('Speichern').click();
	await expect(button('Link kopieren')).toBeVisible();
	await expect(popup.getByRole('paragraph')).toHaveCount(0);
	expect((await contents(popup))[0]).not.toHaveProperty('note');
});

test('gives a note a title, which may stand alone', async () => {
	await button('Neue Notiz').click();
	await field('Titel').fill('  ');
	await button('Speichern').click();
	await expect(text('Schreib etwas in die Notiz.')).toBeVisible();
	await field('Titel').fill(' Move ');
	await button('Speichern').click();
	await expect(row('Move')).toBeVisible();
	expect(await contents(popup)).toMatchObject([
		{ title: 'Move', content: '' },
	]);

	await row('Move').click();
	await expect(field('Titel')).toHaveValue('Move');
	await expect(button('Kopieren')).toBeDisabled();
	await field('Notiz').fill('web-01\nweb-02');
	await button('Speichern').click();
	// The first line of the text is below the title
	await expect(row('Move')).toContainText('web-01');
	await expect(row('Move')).not.toContainText('web-02');

	await row('Move').click();
	await field('Titel').fill('');
	await button('Speichern').click();
	await expect(row('web-01')).toContainText('web-02');
	expect((await contents(popup))[0]).not.toHaveProperty('title');
});

test('rejects an address which would run script', async () => {
	await button('Diese Seite speichern').click();
	await field('Adresse').fill('javascript:alert(1)');
	await button('Speichern').click();

	await expect(
		text('Diese Adresse kann nicht gespeichert werden.')
	).toBeVisible();
	await expect(field('Adresse')).toHaveValue('javascript:alert(1)');
	expect((await storedItems()).ids).toHaveLength(0);
});

test('keeps the input when saving fails', async () => {
	await button('Neue Notiz').click();
	await field('Notiz').fill('Do not lose me');
	await breakStorage();
	await button('Speichern').click();

	await expect(alertOf(popup)).toContainText(SAVE_FAILED);
	// Below the fold of the form, scrolled into view
	await expect(alertOf(popup)).toBeInViewport({ ratio: 1 });
	await expect(field('Notiz')).toHaveValue('Do not lose me');
});

test('saves although the entries could not be read before', async () => {
	await button('Sperren').click();
	await field('Master-Passwort').fill(PASSWORD);
	// Only the entries are read under this lock
	await popup.evaluate(() => {
		const { locks } = navigator;
		const request = locks.request.bind(locks);
		Object.assign(window, { repair: () => (locks.request = request) });
		locks.request = ((name: string, task: LockGrantedCallback<unknown>) =>
			name === 'wirelock-items'
				? Promise.reject(new Error('gone'))
				: request(name, task)) as typeof locks.request;
	});
	await button('Entsperren').click();
	await expect(alertOf(popup)).toBeVisible();
	await button('Neue Notiz').click();
	await field('Notiz').fill('Do not lose me');
	await button('Speichern').click();
	await expect(alertOf(popup)).toContainText(SAVE_FAILED);

	await popup.evaluate(() =>
		(window as unknown as { repair(): void }).repair()
	);
	await button('Speichern').click();

	// The list has read them by now: its error is gone
	await expect(row('Do not lose me')).toBeVisible();
	await expect(alertOf(popup)).toHaveCount(0);
	expect((await storedItems()).ids).toHaveLength(1);
});

test('keeps the folder of a renamed folder which has not arrived', async () => {
	const inGone = (id: string, name: string) => ({
		id,
		type: 'folder',
		name,
		parentId: id === 'gone' ? null : 'gone',
		createdAt: 0,
	});
	await seedVault(popup, [inGone('a', 'Child')]);
	await row('Child').click();
	await button('Ordner bearbeiten').click();
	await popup.getByRole('menuitem', { name: 'Umbenennen' }).click();
	await field('Name').fill('Renamed');
	await button('Speichern').click();
	await expect(popup.getByRole('dialog')).toHaveCount(0);

	await seedVault(popup, [inGone('gone', 'Parent')]);
	await button('Zurück').click();

	await expect(popup.getByRole('heading', { name: 'Parent' })).toBeVisible();
	await expect(row('Renamed')).toBeVisible();
});

const UNREADABLE = 'Unlesbarer Eintrag';

// What another device could have left behind; returns the record as it was
const damage = (id: string, change: Record<string, unknown>) =>
	popup.evaluate(
		async ([key, change]) => {
			const data = await chrome.storage.local.get(key);
			const [record] = Object.values(data) as object[];
			await chrome.storage.local.set({
				[key]: { ...record, ...change },
			});
		},
		[`wl1:item:${id}`, change] as const
	);
const storedId = async () =>
	(await storedItems()).ids[0].slice('wl1:item:'.length);

test('shows an unreadable entry and reads it again', async () => {
	await addBookmark('Broken', 'https://broken.example');
	const id = await storedId();
	// Only this page reads it damaged: repairing it writes nothing
	await popup.evaluate((key) => {
		const area = chrome.storage.local;
		const get = area.get.bind(area);
		Object.assign(window, { repair: () => (area.get = get) });
		area.get = (async (keys: null) => {
			const data = await get(keys);
			const record = new Map(Object.entries(data)).get(key) as
				object | undefined;
			return record
				? { ...data, [key]: { ...record, d: 'damaged' } }
				: data;
		}) as typeof area.get;
	}, `wl1:item:${id}`);
	await button('Neue Notiz').click();
	await field('Notiz').fill('Kept');
	await button('Speichern').click();

	await row(UNREADABLE).click();
	await expect(text('Lässt sich nicht entschlüsseln')).toBeVisible();
	await expect(button('Bearbeiten')).toHaveCount(0);
	await popup.evaluate(() =>
		(window as unknown as { repair(): void }).repair()
	);
	await button('Erneut versuchen').click();

	await expect(popup.getByRole('heading', { name: 'Broken' })).toBeVisible();
	await expect(button('Zurück')).toBeFocused();
});

test('deletes only the unreadable entry', async () => {
	await addBookmark('Broken', 'https://broken.example');
	const id = await storedId();
	await button('Neue Notiz').click();
	await field('Notiz').fill('Kept');
	await button('Speichern').click();
	await expect(row('Kept')).toBeVisible();
	// Of a vault which this device does not know
	await damage(id, { v: 'unknown' });

	await row(UNREADABLE).click();
	await button('Löschen').click();
	await expect(popup.getByRole('alertdialog')).toContainText(
		`„${UNREADABLE}“ endgültig löschen?`
	);
	await button('Endgültig löschen').click();

	await expect(row('Kept')).toBeVisible();
	await expect(row(UNREADABLE)).toHaveCount(0);
	expect((await storedItems()).ids).toHaveLength(1);
});

test('shows a failed folder and a failed delete', async () => {
	await addFolder('Docs');
	await breakStorage();
	await button('Neuer Ordner').click();
	await field('Name').fill('Kept');
	await button('Ordner anlegen').click();
	await expect(alertOf(popup)).toContainText(SAVE_FAILED);
	await expect(field('Name')).toHaveValue('Kept');
	await button('Abbrechen').click();

	await row('Docs').click();
	await button('Ordner bearbeiten').click();
	await popup.getByRole('menuitem', { name: 'Ordner löschen' }).click();
	await expect(alertOf(popup)).toContainText(
		'Das Löschen hat nicht geklappt.'
	);
});

test('renames, moves and deletes folders', async () => {
	await addFolder('Work');
	await addFolder('Docs');

	await row('Docs').click();
	await button('Ordner bearbeiten').click();
	await popup.getByRole('menuitem', { name: 'Umbenennen' }).click();
	await field('Name').fill('Manuals');
	await field('Liegt in').selectOption({ label: 'Work' });
	await button('Speichern').click();
	await expect(popup.getByRole('heading', { name: 'Manuals' })).toBeVisible();
	await expect(popup.locator('header').getByText('Work')).toBeVisible();

	await button('Ordner bearbeiten').click();
	await popup.getByRole('menuitem', { name: 'Unterordner anlegen' }).click();
	await field('Name').fill('Old');
	await button('Ordner anlegen').click();
	await expect(row('Old')).toBeVisible();

	await button('Zurück').click();
	await expect(popup.getByRole('heading', { name: 'Work' })).toBeVisible();
	await button('Ordner bearbeiten').click();
	await popup.getByRole('menuitem', { name: 'Ordner löschen' }).click();
	await expect(
		popup.getByText(
			'Der Ordner kommt mit seinen 2 Einträgen in den Papierkorb. 30 Tage lang kannst du ihn vollständig wiederherstellen.'
		)
	).toBeVisible();
	await button('In den Papierkorb').click();

	await expect(text('Noch nichts gespeichert')).toBeVisible();
});

test('moves entries by dragging', async () => {
	await addFolder('Docs');
	await addBookmark('Example', 'example.com');

	await row('Example').dragTo(row('Docs'));
	await expect(row('Example')).toBeHidden();

	await row('Docs').click();
	await row('Example').dragTo(button('Zurück'));
	await expect(row('Example')).toBeHidden();
	await button('Zurück').click();
	await expect(row('Example')).toBeVisible();
});

test('opens a menu for links by right click and by keyboard', async () => {
	await addBookmark('Example', 'example.com');
	await popup.evaluate(() => {
		chrome.windows.create = ((options: unknown) => {
			document.body.dataset.window = JSON.stringify(options);
			return Promise.resolve({});
		}) as typeof chrome.windows.create;
	});

	await row('Example').click({ button: 'right' });
	await popup
		.getByRole('menuitem', { name: 'In privatem Fenster öffnen' })
		.click();
	await expect(popup.locator('body')).toHaveAttribute(
		'data-window',
		JSON.stringify({ url: ['https://example.com/'], incognito: true })
	);

	await row('Example').press('Shift+F10');
	await expect(
		popup.getByRole('menuitem', { name: 'In Fenster öffnen' })
	).toBeVisible();
});

test('opens all links of a folder, asking from eleven on', async () => {
	test.slow();
	await addFolder('Docs');
	await row('Docs').click();
	await expect(popup.getByRole('button', { name: /in Tabs/ })).toBeHidden();
	await button('Zurück').click();

	for (let i = 1; i <= 11; i++)
		await addBookmark(`Link ${i}`, `example.com/${i}`, 'Docs');
	await popup.evaluate(() => {
		chrome.tabs.create = (options) => {
			document.body.dataset.opened =
				(document.body.dataset.opened ?? '') + options.url + ' ';
			return Promise.resolve({} as never);
		};
	});
	const opened = async () =>
		(await popup.locator('body').getAttribute('data-opened'))
			?.trim()
			.split(' ').length ?? 0;

	await row('Docs').click({ button: 'right' });
	await popup.getByRole('menuitem', { name: 'In Tab öffnen' }).click();
	await expect(text('11 Links öffnen?')).toBeVisible();
	expect(await opened()).toBe(0);
	await button('Öffnen').click();
	await expect.poll(opened).toBe(11);
	await popup.evaluate(() => delete document.body.dataset.opened);

	await row('Docs').click();
	await button('Alle 11 Links in Tabs öffnen').click();
	await expect(text('11 Links öffnen?')).toBeVisible();
	expect(await opened()).toBe(0);
	await button('Öffnen').click();
	await expect.poll(opened).toBe(11);

	await button('Details zu „Link 11“').click();
	await button('Löschen').click();
	await popup.evaluate(() => delete document.body.dataset.opened);
	await button('Alle 10 Links in Tabs öffnen').click();
	await expect.poll(opened).toBe(10);
});

test('counts what is in a folder, and opens the links of those inside it too', async () => {
	const countOf = (name: string) => row(name).locator('.font-mono');
	await addFolder('Docs');
	await expect(countOf('Docs')).toHaveText('0');
	await addBookmark('First', 'example.com/1', 'Docs');
	await row('Docs').click();
	await button('Ordner bearbeiten').click();
	await popup.getByRole('menuitem', { name: 'Unterordner anlegen' }).click();
	await field('Name').fill('Inner');
	await button('Ordner anlegen').click();
	await button('Zurück').click();
	await addBookmark('Second', 'example.com/2', 'Docs / Inner');
	await addBookmark('Third', 'example.com/3', 'Docs');
	await expect(countOf('Docs')).toHaveText('3');

	await popup.evaluate(() => {
		chrome.windows.create = ((options: { url: string[] }) => {
			document.body.dataset.opened = options.url.join(' ');
			return Promise.resolve({});
		}) as typeof chrome.windows.create;
	});
	await row('Docs').click({ button: 'right' });
	await popup.getByRole('menuitem', { name: 'In Fenster öffnen' }).click();
	await expect(popup.locator('body')).toHaveAttribute(
		'data-opened',
		'https://example.com/1 https://example.com/2 https://example.com/3'
	);
});

test('says when the browser refuses to open an address', async () => {
	await addBookmark('Example', 'example.com');
	await popup.evaluate(() => {
		chrome.tabs.create = () => Promise.reject(new Error('refused'));
	});

	await row('Example').click();

	await expect(text('Öffnen hat nicht geklappt.')).toBeVisible();
});

test('leaves a folder which another window deletes', async () => {
	await addFolder('Outer');
	await row('Outer').click();
	await button('Ordner bearbeiten').click();
	await popup.getByRole('menuitem', { name: 'Unterordner anlegen' }).click();
	await field('Name').fill('Inner');
	await button('Ordner anlegen').click();
	await row('Inner').click();
	const other = await openPopup();

	await row('Outer', other).click();
	await deleteFolder(other, 'Inner');

	await expect(popup.getByRole('heading', { name: 'Outer' })).toBeVisible();

	await deleteFolder(await openPopup(), 'Outer');

	await expect(text('Noch nichts gespeichert')).toBeVisible();
});

test('saves at the start into a folder which another window deletes', async () => {
	await addFolder('Docs');
	await button('Neue Notiz').click();
	await field('Ordner').selectOption({ label: 'Docs' });
	await field('Notiz').fill('Still here');

	await deleteFolder(await openPopup(), 'Docs');

	await expect(field('Ordner')).toHaveValue('');
	await button('Speichern').click();
	await expect(row('Still here')).toBeVisible();
});

test('keeps nothing of an open form after locking', async () => {
	await addFolder('Docs');
	await button('Neue Notiz').click();
	await field('Notiz').fill('secret text');
	const other = await openPopup();

	await button('Sperren', other).click();

	await expect(text('WireLock ist gesperrt')).toBeVisible();
	await expect(popup.locator('body')).not.toContainText(/secret|Docs/);
	await expect(popup.locator('textarea')).toHaveCount(0);
});

test('closes an open dialog and the toast when locked', async () => {
	await addFolder('Worker');
	await button('Seite speichern').click();
	await field('Ordner').selectOption({ label: 'Worker' });
	await button('Speichern').click();
	await expect(text('Gespeichert')).toBeVisible();
	await row('Worker').click();
	await button('Ordner bearbeiten').click();
	await popup.getByRole('menuitem', { name: 'Ordner löschen' }).click();
	await expect(popup.getByRole('alertdialog')).toBeVisible();
	const other = await openPopup();

	await button('Sperren', other).click();

	await expect(text('WireLock ist gesperrt')).toBeVisible();
	await expect(popup.getByRole('alertdialog')).toHaveCount(0);
	await expect(popup.locator('body')).not.toContainText(/Worker|Gespeichert/);
});

test('saves a folder at the second try after a refused move', async () => {
	await addFolder('Alpha');
	await addFolder('Beta');
	await row('Alpha').click();
	await button('Ordner bearbeiten').click();
	await popup.getByRole('menuitem', { name: 'Umbenennen' }).click();
	await field('Liegt in').selectOption({ label: 'Beta' });
	const other = await openPopup();
	await row('Beta', other).click();
	await button('Ordner bearbeiten', other).click();
	await other.getByRole('menuitem', { name: 'Umbenennen' }).click();
	await field('Liegt in', other).selectOption({ label: 'Alpha' });
	await button('Speichern', other).click();
	await expect(other.getByRole('dialog')).toBeHidden();

	await button('Speichern').click();
	await expect(alertOf(popup)).toContainText(
		'Ein Ordner kann nicht in sich selbst verschoben werden.'
	);
	await button('Speichern').click();

	await expect(popup.getByRole('dialog')).toBeHidden();
});

test('opens no links one by one when the browser refuses a window', async () => {
	await addBookmark('Example', 'example.com');
	await popup.evaluate(() => {
		let calls = 0;
		chrome.windows.create = () => {
			document.body.dataset.calls = String(++calls);
			return Promise.reject(new Error('refused'));
		};
	});

	await row('Example').click({ button: 'right' });
	await popup.getByRole('menuitem', { name: 'In Fenster öffnen' }).click();

	await expect(text('Öffnen hat nicht geklappt.')).toBeVisible();
	await expect(popup.locator('body')).toHaveAttribute('data-calls', '1');
});

test('rejects a wrong password', async () => {
	await button('Sperren').click();
	await field('Master-Passwort').fill('wrong password');
	await button('Entsperren').click();

	await expect(text('Das Master-Passwort stimmt nicht.')).toBeVisible();
	await expect(button('Neue Notiz')).toBeHidden();
});

test('locking removes the key from the session storage', async () => {
	const session = () =>
		popup.evaluate(() => chrome.storage.session.get(null));
	await expect
		.poll(session)
		.toHaveProperty(['session:userKey'], expect.any(String));

	await button('Sperren').click();

	await expect.poll(session).toEqual({});
});

test('fits a long title and many entries without sideways scrolling', async () => {
	const long = 'x'.repeat(80);
	await seed([
		folderItem('folder', 'y'.repeat(80)),
		link('seed-0', long, `https://${long}.com/0`, 1),
		...Array.from({ length: 199 }, (_: unknown, i) =>
			link(
				`seed-${i + 1}`,
				`Entry ${i + 1}`,
				'https://example.com',
				i + 2
			)
		),
	]);
	await expect(row(long)).toBeVisible();
	await expect(popup.locator('li')).toHaveCount(100);
	await button('Weitere anzeigen (101)').click();
	await button('Weitere anzeigen (1)').click();
	await expect(popup.locator('li')).toHaveCount(201);
	const overflow = () =>
		popup.evaluate(() =>
			[...document.querySelectorAll('html, body, main, header')].some(
				(el) => el.scrollWidth > el.clientWidth
			)
		);
	expect(await overflow()).toBe(false);

	await button(`Details zu „${long}“`).click();
	expect(await overflow()).toBe(false);
	await button('Löschen').click();
	const box = await popup
		.getByRole('status')
		.filter({ hasText: 'In den Papierkorb gelegt' })
		.boundingBox();
	expect(box!.x + box!.width).toBeLessThanOrEqual(380);
});

test('keeps no toast after locking', async () => {
	await button('Diese Seite speichern').click();
	await button('Speichern').click();
	await expect(text('Gespeichert')).toBeVisible();
	await holdToasts();
	expect(await toastCount()).toBe(1);

	await button('Sperren').click();

	await expect(text('WireLock ist gesperrt')).toBeVisible();
	await expect.poll(toastCount).toBe(0);
});

test('returns the focus to what was left', async () => {
	await addFolder('Docs');
	await addBookmark('Example', 'example.com');
	await expect(row('Example')).toBeFocused();

	await button('Details zu „Example“').click();
	await button('Zurück').press('Enter');
	await expect(row('Example')).toBeFocused();

	await row('Docs').press('Enter');
	await expect(button('Zurück')).toBeFocused();
	await button('Zurück').press('Enter');
	await expect(row('Docs')).toBeFocused();

	await button('Details zu „Example“').click();
	await button('Löschen').click();
	await expect(
		popup.getByRole('heading', { name: 'WireLock' })
	).toBeFocused();
});

test('cannot be left while it saves', async () => {
	await addFolder('Docs');
	await button('Neue Notiz').click();
	await field('Ordner').selectOption({ label: 'Docs' });
	await field('Notiz').fill('Slow');
	await holdStorage();
	await button('Speichern').click();

	await expect(button('Zurück')).toBeDisabled();
	await expect(button('Abbrechen')).toBeDisabled();
	await release();
	await expect(button('Neue Notiz')).toBeVisible();

	await row('Docs').click();
	await button('Ordner bearbeiten').click();
	await popup.getByRole('menuitem', { name: 'Umbenennen' }).click();
	await expect(field('Name')).toBeFocused();
	await field('Name').fill('Manuals');
	await button('Speichern').click();
	await expect(button('Abbrechen')).toBeDisabled();
	await popup.keyboard.press('Escape');
	await popup.mouse.click(5, 5);
	await expect(popup.getByRole('dialog')).toBeVisible();
	await release();
	await expect(popup.getByRole('dialog')).toBeHidden();

	await button('Ordner bearbeiten').click();
	await popup.getByRole('menuitem', { name: 'Ordner löschen' }).click();
	await button('In den Papierkorb').click();
	await expect(button('Abbrechen')).toBeDisabled();
	await popup.keyboard.press('Escape');
	await expect(popup.getByRole('alertdialog')).toBeVisible();
	await release();
	await expect(popup.getByRole('alertdialog')).toBeHidden();
});

test('opens the addresses it can and says that some are missing', async () => {
	await seed([
		folderItem('f', 'Old'),
		{ ...link('a', 'A', 'example.com/a', 1), parentId: 'f' },
		{ ...link('b', 'B', 'javascript:alert(1)', 2), parentId: 'f' },
		{ ...link('c', 'C', 'https://example.com/c', 3), parentId: 'f' },
	]);
	await popup.evaluate(() => {
		chrome.tabs.create = (options) => {
			document.body.dataset.opened =
				(document.body.dataset.opened ?? '') +
				`${options.url} ${options.active}\n`;
			return Promise.resolve({} as never);
		};
		chrome.windows.create = ((options: unknown) => {
			document.body.dataset.window = JSON.stringify(options);
			return Promise.resolve({ id: 1 });
		}) as typeof chrome.windows.create;
	});
	await row('Old').click();

	await button('Alle 3 Links in Tabs öffnen').click();

	await expect(
		text('Nicht alle Links konnten geöffnet werden.')
	).toBeVisible();
	// None comes to the front: the popup stays and shows the message
	await expect(popup.locator('body')).toHaveAttribute(
		'data-opened',
		'https://example.com/a false\nhttps://example.com/c false\n'
	);

	await button('Zurück').click();
	await row('Old').click({ button: 'right' });
	await popup.getByRole('menuitem', { name: 'In Fenster öffnen' }).click();
	await expect(popup.locator('body')).toHaveAttribute(
		'data-window',
		/^\{"url":\["https:\/\/example\.com\/a","https:\/\/example\.com\/c"\]/
	);
});

test('promises other devices only for the browser cloud', async () => {
	const devices = popup.getByText('auf allen Geräten');
	await addBookmark('Example', 'example.com');
	await button('Details zu „Example“').click();
	await button('Löschen').click();
	await popup.locator('[data-row="trash"]').click();
	await button('Example endgültig löschen').click();
	await expect(text('Das lässt sich nicht rückgängig machen.')).toBeVisible();
	await expect(devices).toBeHidden();
	await button('Abbrechen').click();

	const app = await openApp(context, extensionId, 'settings');
	await button('Umziehen', app).click();
	await app
		.getByRole('dialog')
		.getByRole('button', { name: 'Umziehen' })
		.click();
	await expect(app.getByRole('dialog')).toHaveCount(0);
	await app.close();
	await button('Example endgültig löschen').click();
	await expect(devices).toBeVisible();
});

test('does not show an entry which was deleted while it was edited', async () => {
	await addBookmark('Example', 'example.com');
	await button('Details zu „Example“').click();
	await button('Bearbeiten').click();
	const other = await openPopup();
	await button('Details zu „Example“', other).click();
	await button('Löschen', other).click();
	await expect(text('Noch nichts gespeichert', other)).toBeVisible();

	await button('Abbrechen').click();

	await expect(text('Noch nichts gespeichert')).toBeVisible();
});

test('keeps an open note while the full page moves the vault', async () => {
	await button('Neue Notiz').click();
	await field('Notiz').fill('Typed');
	const app = await openApp(context, extensionId, 'settings');

	await button('Umziehen', app).click();
	await app
		.getByRole('dialog')
		.getByRole('button', { name: 'Umziehen' })
		.click();
	await expect(app.getByRole('dialog')).toHaveCount(0);

	await expect(field('Notiz')).toHaveValue('Typed');
	await button('Speichern').click();
	await expect(row('Typed')).toBeVisible();
	await expect
		.poll(async () =>
			Object.keys(
				await popup.evaluate(() => chrome.storage.sync.get(null))
			).filter((k) => k.startsWith('wl1:item:'))
		)
		.toHaveLength(1);
});

const link = (id: string, title: string, url: string, createdAt: number) => ({
	id,
	type: 'bookmark',
	title,
	url,
	parentId: null,
	createdAt,
});
const folderItem = (id: string, name: string, createdAt = 0) => ({
	id,
	type: 'folder',
	name,
	parentId: null,
	createdAt,
});
const seed = (items: Parameters<typeof seedVault>[1]) =>
	seedVault(popup, items);

// The store of the toasts, which outlives the views
const holdToasts = () =>
	popup.evaluate(() => {
		type Node = {
			component?: { props: { toaster?: object }; subTree: Node };
			children?: unknown;
		};
		const app = document.querySelector('#app') as unknown as {
			_vnode: Node;
		};
		const find = (node: Node | undefined): object | undefined => {
			if (!node || typeof node !== 'object') return;
			const store = node.component?.props.toaster;
			if (store) return store;
			const children: unknown[] = Array.isArray(node.children)
				? node.children
				: [];
			for (const child of [node.component?.subTree, ...children]) {
				const found = find(child as Node);
				if (found) return found;
			}
		};
		Object.assign(window, { toasts: find(app._vnode) });
	});
const toastCount = () =>
	popup.evaluate(() =>
		(
			window as unknown as { toasts: { getCount(): number } }
		).toasts.getCount()
	);

// Saving and deleting wait until `release`
const holdStorage = () =>
	popup.evaluate(() => {
		const { local } = chrome.storage;
		const hold =
			<T>(write: (data: T) => Promise<void>) =>
			(data: T) =>
				new Promise<void>((resolve, reject) =>
					Object.assign(window, {
						release: () => write(data).then(resolve, reject),
					})
				);
		local.set = hold<Record<string, unknown>>(local.set.bind(local));
		local.remove = hold<string | string[]>(local.remove.bind(local));
	});
// Once the write is waiting
async function release() {
	await popup.waitForFunction(() => 'release' in window);
	await popup.evaluate(() => {
		const held = window as unknown as { release?: () => void };
		held.release!();
		delete held.release;
	});
}

// Created on the full page, which the popup follows
async function addVault(name: string) {
	const app = await openApp(context, extensionId);
	await button('Neuer Tresor', app).click();
	await field('Name', app).fill(name);
	await button('Tresor anlegen', app).click();
	await expect(app.getByRole('dialog')).toHaveCount(0);
	await app.close();
}
const vaults = () => popup.getByLabel('Tresor', { exact: true });
const chip = (name: string) => vaults().getByText(name, { exact: true });

test('chooses among the vaults only where there are several', async () => {
	await addBookmark('Mine', 'example.com');
	await expect(vaults()).toHaveCount(0);
	await button('Neue Notiz').click();
	await expect(popup.locator('select')).toHaveCount(1);
	await button('Zurück').click();
	await expect(row('Mine')).not.toContainText('Privat');

	await addVault('Work');
	await expect(vaults()).toHaveText(/^\s*Alle\s*Privat\s*Work\s*$/);
	await expect(row('Mine')).toContainText('Privat');
	await chip('Work').click();
	await expect(row('Mine')).toHaveCount(0);
	await expect(text('Hier liegt noch kein Eintrag.')).toBeVisible();
	// Choosing the chosen one changes nothing
	await chip('Work').click();
	await expect(text('Hier liegt noch kein Eintrag.')).toBeVisible();

	// Into the vault shown
	await addFolder('Docs');
	await row('Docs').click();
	await expect(vaults()).toHaveCount(0);
	await button('Zurück').click();
	await button('Neue Notiz').click();
	await expect(field('Tresor').locator('option:checked')).toHaveText('Work');
	await field('Notiz').fill('at work');
	await button('Speichern').click();
	await expect(text('Work / Ohne Ordner')).toBeVisible();
	await expect(row('at work')).toBeVisible();
	await expect(row('at work')).not.toContainText('Work');

	await chip('Alle').click();
	await expect(row('Mine')).toContainText('Privat');
	await expect(row('Docs')).toContainText('Work');
	await expect(row('at work')).toContainText('Work');
	await chip('Privat').click();
	await expect(row('Docs')).toHaveCount(0);
	await expect(row('Mine')).toBeVisible();
});

test('moves entries between vaults by the form and by dragging', async () => {
	await addVault('Work');
	await popup.getByRole('button', { name: /Seite speichern$/ }).click();
	await field('Titel').fill('Example');
	await field('Notiz').fill('about it');
	await button('Speichern').click();
	await expect(row('Example')).toContainText('Privat');
	await button('Neue Notiz').click();
	await field('Titel').fill('Heading');
	await field('Notiz').fill('note text');
	await button('Speichern').click();
	await chip('Work').click();
	await addFolder('Docs');
	await chip('Alle').click();

	await button('Details zu „Example“').click();
	await button('Bearbeiten').click();
	await field('Tresor').selectOption({ label: 'Work' });
	await field('Ordner').selectOption({ label: 'Docs' });
	await button('Speichern').click();
	await expect(popup.getByRole('definition').first()).toHaveText(
		'Work / Docs'
	);
	await expect(popup.getByRole('paragraph')).toHaveText('about it');
	await button('Zurück').click();
	await expect(row('Example')).toHaveCount(0);

	// Onto a folder of the other vault, and onto a vault
	await row('Heading').dragTo(row('Docs'));
	await expect(row('Heading')).toHaveCount(0);
	await row('Docs').dragTo(chip('Privat'));
	await expect(row('Docs')).toContainText('Privat');
	await row('Docs').click();
	await expect(row('Example')).toBeVisible();
	await row('Heading').click();
	await expect(field('Titel')).toHaveValue('Heading');
	await expect(field('Notiz')).toHaveValue('note text');
	await expect(field('Tresor').locator('option:checked')).toHaveText(
		'Privat'
	);
	expect((await storedItems()).ids).toHaveLength(3);
});

test('chooses a vault by keyboard', async () => {
	await addBookmark('Mine', 'example.com');
	await addVault('Work');
	const radio = (name: string) =>
		popup.getByRole('radio', { name, exact: true });
	const step = async (key: string, name: string) => {
		await popup.keyboard.press(key);
		await expect(radio(name)).toBeFocused();
	};
	await radio('Alle').focus();
	await step('ArrowRight', 'Privat');
	await step('ArrowRight', 'Work');
	await popup.keyboard.press('Enter');
	await expect(row('Mine')).toHaveCount(0);
	await expect(radio('Work')).toBeChecked();
	await step('ArrowLeft', 'Privat');
	await popup.keyboard.press('Space');
	await expect(row('Mine')).toBeVisible();
	await expect(row('Mine')).not.toContainText('Privat');
});

test('names the vault of an unreadable entry', async () => {
	await addBookmark('Broken', 'https://broken.example');
	await damage(await storedId(), { d: 'damaged' });
	await addVault('Work');
	await row(UNREADABLE).click();

	await expect(popup.getByRole('definition')).toHaveText('Privat');
});

test('says that a vault is missing and leads to the full page', async () => {
	await popup.evaluate(async () => {
		const all = Object.keys(await chrome.storage.local.get(null));
		await chrome.storage.local.remove(
			all.filter((k) => k.startsWith('wl1:vault:'))
		);
	});
	await button('Neue Notiz').click();
	await field('Notiz').fill('Do not lose me');
	await button('Speichern').click();

	const alert = alertOf(popup);
	await expect(alert).toContainText(
		'Es gibt keinen Tresor. Lege auf der Vollseite mit „Neuer Tresor“ einen an.'
	);
	await button('Vollseite öffnen').click();
	await button('Weiter bearbeiten').click();
	await expect(field('Notiz')).toHaveValue('Do not lose me');

	const opened = context.waitForEvent('page');
	await button('Vollseite öffnen').click();
	await button('Verwerfen').click();
	const app = await opened;
	await expect(button('Neuer Tresor', app)).toBeVisible();
	await expect(app).toHaveURL(/app\.html$/);
});

test('keeps the note which was begun while the list is read again', async () => {
	const release = await holdReading(popup);
	await button('Diese Seite speichern').click();
	await button('Speichern').click();
	// Only once it is saved
	await button('Zurück').click();
	await button('Neue Notiz').click();
	await field('Notiz').fill('Do not lose me');
	await release();
	await expect(text('Gespeichert')).toBeVisible();
	await expect(field('Notiz')).toHaveValue('Do not lose me');
});
