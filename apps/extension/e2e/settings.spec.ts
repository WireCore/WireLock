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
	OTHER_VAULT,
	PASSWORD,
	alertOf,
	createVault,
	launchExtension,
	openApp,
	openPopup,
	readRecoveryKey,
	setUpVault,
} from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const NEW_PASSWORD = 'staple battery horse';
const MOVE_FAILED =
	'Der Umzug hat nicht geklappt. Am bisherigen Ort ist noch alles vorhanden.';
const FAILED = 'Das hat nicht geklappt. Versuch es noch einmal.';
const FULL = 'Kein Platz mehr in der Browsercloud';
const FULL_TEXT =
	'Dein Browser erlaubt 100 KB. Das passt nicht mehr hinein und wurde nicht gespeichert.';
const TOO_LARGE =
	'Ein einzelner Eintrag darf höchstens 8 KB groß sein. Lange Notizen passen nur lokal.';
const COPY = 'eine Kopie deiner Tresore';
const EVERYTHING =
	'Alle Tresore, die dort gespeichert sind, werden mit ihren Einträgen und Schlüsseln gelöscht, in der Browsercloud auch die anderer Geräte.';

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

async function openPage(view?: string) {
	const opened = await openApp(context, extensionId, view);
	await opened.setViewportSize({ width: 1440, height: 900 });
	return opened;
}

test.beforeEach(async () => {
	foreign = [];
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	await start();
	page = await openPage();
});

test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
	expect(foreign).toEqual([]);
});

const button = (name: string, root: Page | Locator = page) =>
	root.getByRole('button', { name, exact: true });
const field = (label: string, root: Page | Locator = page) =>
	root.getByLabel(label, { exact: true });
const text = (value: string, root: Page | Locator = page) =>
	root.getByText(value, { exact: true });
const heading = (name: string, root: Page = page) =>
	root.getByRole('heading', { name, exact: true });
const settings = (root: Page = page) => heading('Einstellungen', root);
const nav = (root: Page = page) =>
	root.getByRole('navigation', { name: 'Einträge und Tresore' });
const all = () =>
	nav()
		.getByRole('button')
		.filter({ has: text('Alle Einträge') });
const dialog = (root: Page = page) =>
	root.getByRole('dialog').or(root.getByRole('alertdialog'));
const row = (title: string) =>
	page
		.locator('li button[data-row]')
		.filter({ has: page.getByText(title, { exact: true }) });

async function vault(method: 'local' | 'browsercloud' = 'local') {
	await createVault(page, method);
}

async function toSettings() {
	await button('Einstellungen', nav()).click();
	await expect(settings()).toBeVisible();
}

async function addBookmark(title: string) {
	await button('Neu').click();
	await field('Titel', dialog()).fill(title);
	await field('Adresse', dialog()).fill('example.com');
	await button('Speichern', dialog()).click();
	await expect(dialog()).toBeHidden();
}

async function addNote(content: string) {
	await button('Neu').click();
	await text('Notiz', dialog().getByLabel('Art des Eintrags')).click();
	await field('Notiz', dialog().locator('form')).fill(content);
	await button('Speichern', dialog()).click();
	await expect(dialog()).toBeHidden();
}

async function lock() {
	await button('Sperren').click();
	await expect(text('WireLock ist gesperrt')).toBeVisible();
}

async function unlock(password: string) {
	await field('Master-Passwort').fill(password);
	await button('Entsperren').click();
}

async function move() {
	await button('Umziehen').click();
	await button('Umziehen', dialog()).click();
}

const stored = (area: 'local' | 'sync') =>
	page.evaluate(
		(name) =>
			(name === 'local' ? chrome.storage.local : chrome.storage.sync).get(
				null
			),
		area
	);
const vaultKeys = async (area: 'local' | 'sync') =>
	Object.keys(await stored(area)).filter((key) => key.startsWith('wl1:'));

const failWrites = (area: 'local' | 'sync') =>
	page.evaluate((name) => {
		const storage =
			name === 'local' ? chrome.storage.local : chrome.storage.sync;
		const set = storage.set.bind(storage);
		Object.assign(window, { repair: () => (storage.set = set) });
		storage.set = () => Promise.reject(new Error('QUOTA_BYTES'));
	}, area);
const repair = () =>
	page.evaluate(() => (window as unknown as { repair(): void }).repair());

// Writes of the vault wait until `release`, and are counted
const holdWrites = () =>
	page.evaluate(() => {
		const set = chrome.storage.local.set.bind(chrome.storage.local);
		const held: (() => void)[] = [];
		Object.assign(window, {
			held,
			release: () => held.splice(0).forEach((write) => write()),
		});
		chrome.storage.local.set = (data: Record<string, unknown>) =>
			new Promise<void>((resolve, reject) =>
				held.push(() => void set(data).then(resolve, reject))
			);
	});
const heldWrites = () =>
	page.evaluate(() => (window as unknown as { held: unknown[] }).held.length);
const release = () =>
	page.evaluate(() => (window as unknown as { release(): void }).release());

test('has a heading for the page and each section', async () => {
	await vault();
	await toSettings();

	await expect(page.locator('h1')).toHaveText('Einstellungen');
	await expect(page.locator('main h2')).toHaveText([
		'Speicherort',
		'Entsperren',
		'Sperren und Speichern',
		'Darstellung',
		'Tresore zurücksetzen',
	]);
	await expect(button('Einstellungen', nav())).toHaveAttribute(
		'aria-current',
		'true'
	);
	await expect(page.getByText(/bei jedem/)).toHaveCount(0);
});

test('opens the licences of everything in the package', async () => {
	await vault();
	await toSettings();
	const link = page.getByRole('link', { name: 'Open-Source-Lizenzen' });
	await link.focus();
	const [opened] = await Promise.all([
		context.waitForEvent('page'),
		page.keyboard.press('Enter'),
	]);
	await expect(opened).toHaveURL(/^chrome-extension:.*\/licences\.txt$/);

	const content = await opened.locator('body').innerText();
	const titles = content
		.split('\n')
		.filter(
			(line, index, lines) => line && /^={20,}$/.test(lines[index - 1])
		);
	for (const name of [
		'@vue/runtime-dom',
		'hash-wasm',
		// Only in the stylesheet
		'Schibsted Grotesk',
		'JetBrains Mono',
		'tailwindcss',
		'@wirecore/wirelayer-tokens',
		// Inside of other packages
		'dequal',
		'Go cryptography',
		'tailwind-merge',
		'clsx',
		'focus-trap (',
		'React Spectrum',
	]) {
		expect(titles).toContainEqual(expect.stringContaining(name));
	}
	expect(content).toContain('SIL OPEN FONT LICENSE Version 1.1');
	expect(content).toContain('Dani Biró');
	expect(content).not.toMatch(/node_modules|\/workspace|\/home\//);
	// Another kind has to be looked at before it is shipped
	const kinds = titles.map((title) => /\((.+)\)$/.exec(title)?.[1]);
	expect([...new Set(kinds)].sort()).toEqual([
		'Apache-2.0',
		'BSD-3-Clause',
		'ISC',
		'MIT',
		'OFL-1.1',
	]);
});

test('follows the address, also after unlocking and with back and forward', async () => {
	await vault();
	await toSettings();
	await expect(page).toHaveURL(/app\.html#settings$/);

	await page.goBack();
	await expect(heading('Alle Einträge')).toBeVisible();
	await expect(page).toHaveURL(/app\.html$/);
	await page.goForward();
	await expect(settings()).toBeVisible();

	await all().click();
	await expect(page).toHaveURL(/app\.html$/);
	// Only the hash changes, as when the popup opens a section. Its heading has the
	// focus then, not the button for the view that was there before.
	for (const [name, title] of [
		['trash', 'Papierkorb'],
		['settings', 'Einstellungen'],
	]) {
		await page.evaluate((hash) => (location.hash = hash), name);
		await expect(heading(title)).toBeFocused();
	}

	await lock();
	await unlock(PASSWORD);
	await expect(settings()).toBeVisible();

	const second = await openPage('settings');
	await expect(settings(second)).toBeVisible();
});

test('leaves the focus in a dialog which is open when the address changes', async () => {
	await vault();
	await button('Ordner anlegen', nav()).click();
	const name = field('Name', dialog());
	await name.fill('Docs');
	// The dialog would take the focus back, so where it has been counts
	await page.evaluate(() => {
		const seen: string[] = [];
		Object.assign(window, { seen });
		window.addEventListener(
			'focusin',
			({ target }) => seen.push((target as Element).tagName),
			// Before the dialog, which stops the event
			{ capture: true }
		);
		location.hash = 'settings';
	});
	await expect(page).toHaveURL(/#settings$/);
	await expect(
		page.locator('main h1', { hasText: 'Einstellungen' })
	).toBeAttached();
	await expect(name).toBeFocused();
	expect(
		await page.evaluate(
			() => (window as unknown as { seen: string[] }).seen
		)
	).not.toContain('H1');
});

test('opens the settings from the popup on the full page', async () => {
	await vault();
	const popup = await openPopup(context, extensionId);

	const closed = popup.waitForEvent('close');
	await button('Einstellungen', popup).click();
	await closed;

	await expect(settings()).toBeVisible();
});

test('asks before the address replaces a changed form', async () => {
	await vault();
	await addBookmark('Example');
	const detail = page.getByRole('complementary', { name: 'Eintrag' });
	await button('Bearbeiten', detail).click();
	await field('Titel', detail).fill('Typed');

	await page.evaluate(() => (location.hash = 'settings'));
	await button('Weiter bearbeiten', dialog()).click();
	await expect(field('Titel', detail)).toHaveValue('Typed');
	await expect(page).toHaveURL(/app\.html$/);

	await page.evaluate(() => (location.hash = 'settings'));
	await button('Verwerfen', dialog()).click();
	await expect(settings()).toBeVisible();
	await expect(page).toHaveURL(/#settings$/);

	await page.goBack();
	await expect(heading('Alle Einträge')).toBeVisible();
});

test('moves to the browser cloud and back and keeps the entries', async () => {
	await vault();
	await addBookmark('Example');
	await toSettings();
	await expect(
		text('Nur in diesem Browser', page.locator('main'))
	).toBeVisible();
	await expect(page.getByText('von 100 KB')).toHaveCount(0);

	await button('Umziehen').click();
	await expect(dialog()).toContainText('1 Eintrag zieht verschlüsselt um.');
	await expect(dialog()).toContainText('Lange Notizen passen nur lokal.');
	await button('Abbrechen', dialog()).click();
	await expect(button('Umziehen')).toBeFocused();

	await move();
	await expect(dialog()).toHaveCount(0);
	await expect(settings()).toBeFocused();
	await expect(page.locator('main')).toContainText(
		'Dein Browser gleicht die Einträge über dein Browserkonto ab.'
	);
	await expect(page.getByText(/^\d+(,\d)? von 100 KB$/)).toBeVisible();
	expect(await vaultKeys('local')).toEqual([]);
	await all().click();
	await expect(row('Example')).toBeVisible();

	await toSettings();
	await move();
	await expect(dialog()).toHaveCount(0);
	await expect(page.getByText('von 100 KB')).toHaveCount(0);
	expect(await vaultKeys('sync')).toEqual([]);
	await all().click();
	await expect(row('Example')).toBeVisible();
});

test('shows how full the browser cloud is, also after a change', async () => {
	await vault('browsercloud');
	await toSettings();
	const used = page.getByText(/ von 100 KB$/);
	const before = await used.textContent();

	await addNote('x'.repeat(5000));
	await toSettings();
	await expect(used).not.toHaveText(before!);
	const after = await used.textContent();
	const other = await openPage();
	await button('Neu', other).click();
	await field('Adresse', dialog(other)).fill(
		`example.com/${'y'.repeat(1500)}`
	);
	await button('Speichern', dialog(other)).click();
	await expect(dialog(other)).toHaveCount(0);
	await expect(used).not.toHaveText(after!);
	await expect(used).toHaveText(/^\d+(,\d)? von 100 KB$/);
	await expect(
		page.getByRole('progressbar', { name: 'Belegt' })
	).toBeVisible();
});

test('leaves out the used space where the browser cannot tell it', async () => {
	await vault('browsercloud');
	await page.addInitScript(() => {
		Object.assign(chrome.storage.sync, { getBytesInUse: undefined });
	});
	await page.reload();

	await toSettings();

	await expect(text('Speicherort')).toBeVisible();
	await expect(page.getByText(/100 KB|Belegt/)).toHaveCount(0);
});

test('says that a bookmark note is too large for the browser cloud', async () => {
	await vault('browsercloud');
	await button('Neu').click();
	await field('Adresse', dialog()).fill('example.com');
	await field('Notiz', dialog().locator('form')).fill('x'.repeat(9000));
	await button('Speichern', dialog()).click();
	await expect(text(TOO_LARGE, dialog())).toBeVisible();
	await expect(field('Notiz', dialog().locator('form'))).toHaveValue(
		'x'.repeat(9000)
	);
});

test('says that a move failed and can try again', async () => {
	await vault();
	await addBookmark('Example');
	await toSettings();
	await failWrites('sync');

	await move();

	await expect(dialog().getByRole('alert')).toContainText(MOVE_FAILED);
	expect(await vaultKeys('local')).not.toEqual([]);
	await repair();
	await button('Umziehen', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	expect(await vaultKeys('local')).toEqual([]);
});

test('deletes only a differing copy of the open vault, after its own confirmation', async () => {
	await vault();
	await addBookmark('Example');
	await toSettings();
	// A copy with another version of the entry, beside another device's vault
	const copy = Object.fromEntries(
		Object.entries(await stored('local'))
			.filter(([key]) => key.startsWith('wl1:'))
			.map(([key, value]) => [
				key,
				key.startsWith('wl1:item:')
					? { ...(value as object), d: 'newer' }
					: value,
			])
	);
	await page.evaluate((data) => chrome.storage.sync.set(data), {
		...copy,
		...OTHER_VAULT,
	});

	await move();
	await expect(dialog()).toContainText(
		'Am neuen Ort gibt es davon eine andere Fassung: Example.'
	);
	await button('Kopie löschen', dialog()).click();

	await expect(dialog()).toContainText(COPY);
	await expect(dialog()).toContainText('Gelöscht wird nur diese Kopie');
	await expect(dialog()).toContainText(DEVICES);
	const confirm = field('Tippe zur Bestätigung: löschen', dialog());
	await expect(confirm).toBeFocused();
	await expect(button('Endgültig löschen', dialog())).toBeDisabled();
	await confirm.fill('lösche');
	await confirm.press('Enter');
	expect(await stored('sync')).toMatchObject(copy);
	await confirm.fill('löschen');
	await button('Endgültig löschen', dialog()).click();

	await expect(dialog()).toContainText('Die Kopie wurde gelöscht.');
	expect(await stored('sync')).toEqual(OTHER_VAULT);
	await expect(button('Umziehen', dialog())).toBeFocused();
	await button('Umziehen', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	expect(await stored('sync')).toMatchObject(OTHER_VAULT);
	await all().click();
	await expect(row('Example')).toBeVisible();
});

test('asks again when a copy has appeared where everything would be deleted', async () => {
	await vault();
	await toSettings();
	await page.evaluate((data) => chrome.storage.sync.set(data), OTHER_VAULT);
	await button('Vorhandene Tresore löschen').click();
	await expect(dialog()).toContainText(EVERYTHING);
	const confirm = field('Tippe zur Bestätigung: löschen', dialog());
	await confirm.fill('löschen');
	// The open account arrives there before the confirmation
	const own = await stored('local');
	await page.evaluate(
		(data) => chrome.storage.sync.set(data),
		Object.fromEntries(
			Object.entries(own).filter(([key]) => key.startsWith('wl1:'))
		)
	);
	const before = await stored('sync');

	await button('Endgültig löschen', dialog()).click();

	await expect(dialog()).toContainText(COPY);
	await expect(confirm).toHaveValue('');
	await expect(button('Endgültig löschen', dialog())).toBeDisabled();
	expect(await stored('sync')).toEqual(before);
});

test('shows why an entry cannot be dragged into a folder', async () => {
	await vault('browsercloud');
	await button('Ordner anlegen', nav()).click();
	await field('Name').fill('Docs');
	await button('Ordner anlegen', dialog()).click();
	await addBookmark('Example');
	await page.evaluate(() => {
		chrome.storage.sync.set = () =>
			Promise.reject(new Error('QUOTA_BYTES quota exceeded'));
	});

	await row('Example').dragTo(
		nav()
			.getByRole('button')
			.filter({ has: text('Docs') })
	);

	await expect(text(FULL)).toBeVisible();
	await expect(text(FULL_TEXT)).toBeVisible();
});

// Leaves about 5 KB of the browser cloud
const fillCloud = () =>
	page.evaluate(() =>
		chrome.storage.sync.set(
			Object.fromEntries(
				Array.from({ length: 12 }, (_, i) => [
					`filler${i}`,
					'x'.repeat(8000),
				])
			)
		)
	);

async function writeNote(content: string, root: Page = page) {
	await button('Neu', root).click();
	await text('Notiz', dialog(root).getByLabel('Art des Eintrags')).click();
	await field('Notiz', dialog(root).locator('form')).fill(content);
	await button('Speichern', dialog(root)).click();
}

test('says that the browser cloud is full and leads to the settings', async () => {
	await vault('browsercloud');
	await fillCloud();
	const before = await stored('sync');
	const note = 'x'.repeat(5000);

	await writeNote(note);

	const alert = dialog().getByRole('alert');
	await expect(alert).toContainText(FULL);
	await expect(alert).toContainText(FULL_TEXT);
	await expect(
		alert.getByRole('progressbar', { name: 'Belegt' })
	).toBeVisible();
	const input = field('Notiz', dialog().locator('form'));
	await expect(input).toHaveValue(note);
	expect(await stored('sync')).toEqual(before);

	await button('Umziehen', alert).click();
	await button('Weiter bearbeiten').click();
	await expect(input).toHaveValue(note);
	await button('Umziehen', alert).click();
	await button('Verwerfen').click();
	await expect(dialog()).toHaveCount(0);
	await expect(settings()).toBeVisible();
});

test('counts the room kept free as used', async () => {
	await vault('browsercloud');
	await fillCloud();
	// 300 bytes less than a save may use: too few for any entry
	await page.evaluate(async () => {
		const { sync } = chrome.storage;
		const free = 102_400 - 1_024 - 300 - (await sync.getBytesInUse(null));
		await sync.set({ rest: 'x'.repeat(free - 'rest'.length - 2) });
	});

	await button('Neu').click();
	await field('Adresse', dialog()).fill('example.com');
	await button('Speichern', dialog()).click();

	const alert = dialog().getByRole('alert');
	await expect(alert).toContainText(FULL);
	await expect(alert).toContainText('99,7 von 100 KB');
	await button('Abbrechen', dialog()).click();
	// Changes of the account still fit
	await toSettings();
	await button('Neu erzeugen').click();
	await readRecoveryKey(page);
});

test('says in the popup that the browser cloud is full', async () => {
	await vault('browsercloud');
	await fillCloud();
	const before = await stored('sync');
	const popup = await openPopup(context, extensionId);
	const note = 'x'.repeat(5000);

	await button('Neue Notiz', popup).click();
	await field('Notiz', popup).fill(note);
	await button('Speichern', popup).click();

	await expect(alertOf(popup)).toContainText(FULL_TEXT);
	await expect(field('Notiz', popup)).toHaveValue(note);
	expect(await stored('sync')).toEqual(before);
	// The way out is below the fold of the form, scrolled into view
	await expect(button('Umziehen', popup)).toBeInViewport({ ratio: 1 });
	await button('Umziehen', popup).click();
	await button('Weiter bearbeiten', popup).click();
	await expect(field('Notiz', popup)).toHaveValue(note);
	await expect(settings()).toHaveCount(0);
	await button('Umziehen', popup).click();
	await button('Verwerfen', popup).click();
	await expect(settings()).toBeVisible();
});

test('says that a long note does not fit into the browser cloud', async () => {
	await vault('browsercloud');
	const before = await stored('sync');
	// 8,000 bytes before encryption
	const note = 'ü'.repeat(4000);

	await writeNote(note);

	await expect(dialog().getByRole('alert')).toHaveText(TOO_LARGE);
	await expect(field('Notiz', dialog().locator('form'))).toHaveValue(note);
	expect(await stored('sync')).toEqual(before);
});

test('names why a move to the browser cloud does not work', async () => {
	await vault();
	await addNote('x'.repeat(9000));
	await toSettings();

	await move();

	const alert = dialog().getByRole('alert');
	await expect(alert).toContainText(TOO_LARGE);
	await expect(alert).toContainText('Am bisherigen Ort ist noch alles');
	expect(await vaultKeys('sync')).toEqual([]);
});

const LEFT = 'Am anderen Speicherort liegen noch Tresore.';
const LEFT_COPY = 'Am anderen Speicherort liegen noch Daten deiner Tresore.';
const EARLIER = 'frühere Tresore dieses Browsers';
const KEEP = 'Um sie zu behalten, zieh dorthin um.';
const DEVICES = 'auf allen Geräten';

const failRemoval = () =>
	page.evaluate(() => {
		chrome.storage.local.remove = () => Promise.reject(new Error('gone'));
	});

test('shows a vault which a move left behind and can delete it', async () => {
	await vault();
	await addBookmark('Example');
	await toSettings();
	await expect(text(LEFT_COPY)).toHaveCount(0);
	await failRemoval();

	await move();

	await expect(dialog()).toHaveCount(0);
	await expect(page.getByText(MOVE_FAILED)).toHaveCount(0);
	await expect(text(LEFT_COPY)).toBeVisible();
	await expect(page.locator('main')).toContainText(KEEP);
	// Also for whoever comes back later
	// The reload also ends the failing removal
	await page.reload();
	await expect(text(LEFT_COPY)).toBeVisible();
	await button('Kopie löschen').click();
	await expect(dialog()).toContainText(COPY);
	await expect(dialog()).toContainText('Gelöscht wird nur diese Kopie');
	await expect(dialog()).not.toContainText(DEVICES);
	await field('Tippe zur Bestätigung: löschen').fill('löschen');
	await button('Endgültig löschen', dialog()).click();

	await expect(dialog()).toHaveCount(0);
	await expect(text(LEFT_COPY)).toHaveCount(0);
	await expect(settings()).toBeFocused();
	expect(await vaultKeys('local')).toEqual([]);
	expect(await vaultKeys('sync')).not.toEqual([]);
});

test('shows an entry which arrives after a move, and moving back keeps it', async () => {
	await vault('browsercloud');
	await addBookmark('Example');
	const before = await stored('sync');
	await addBookmark('Late');
	const late = Object.fromEntries(
		Object.entries(await stored('sync')).filter(([key]) => !(key in before))
	);
	await page.evaluate(
		(keys) => chrome.storage.sync.remove(keys),
		Object.keys(late)
	);
	await expect(row('Late')).toHaveCount(0);
	await toSettings();
	await move();
	await expect(dialog()).toHaveCount(0);
	await expect(text(LEFT_COPY)).toHaveCount(0);

	// Another device had saved it before it learned of the move
	await page.evaluate((data) => chrome.storage.sync.set(data), late);

	await expect(text(LEFT_COPY)).toBeVisible();
	await expect(page.locator('main')).toContainText(KEEP);
	await button('Kopie löschen').click();
	await expect(dialog()).toContainText(COPY);
	await button('Abbrechen', dialog()).click();
	await move();
	await expect(dialog()).toHaveCount(0);
	await expect(text(LEFT_COPY)).toHaveCount(0);
	await all().click();
	await expect(row('Late')).toBeVisible();
	await expect(row('Example')).toBeVisible();
});

test('tells of other vaults with the same password and how to open them', async () => {
	const beside = text('Hier liegen noch andere Tresore.');
	await vault('browsercloud');
	await addBookmark('First');
	const first = Object.fromEntries(
		Object.entries(await stored('sync')).filter(([key]) =>
			key.startsWith('wl1:')
		)
	);
	// A second device which has not received them sets up its own
	await page.evaluate(() => chrome.storage.sync.clear());
	await expect(text('Wo sollen deine Einträge liegen?')).toBeVisible();
	await vault('browsercloud');
	await addBookmark('Second');
	await toSettings();
	await expect(beside).toHaveCount(0);
	await page.evaluate((data) => chrome.storage.sync.set(data), first);

	await expect(beside).toBeVisible();
	await expect(page.locator('main')).toContainText(
		'Ändere zuerst hier deins. Sperre dann WireLock und gib das alte Passwort ein.'
	);
	await lock();
	await unlock(PASSWORD);
	await all().click();
	await expect(row('Second')).toBeVisible();
	await expect(row('First')).toHaveCount(0);

	await toSettings();
	await openChange();
	await fillChange(PASSWORD, NEW_PASSWORD);
	await button('Ändern', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await lock();
	await unlock(PASSWORD);
	await expect(beside).toBeVisible();
	await all().click();
	await expect(row('First')).toBeVisible();
	await expect(row('Second')).toHaveCount(0);
});

test('notices a vault which appears in or leaves the other place', async () => {
	await vault();
	await toSettings();

	await page.evaluate((data) => chrome.storage.sync.set(data), OTHER_VAULT);
	await expect(text(LEFT)).toBeVisible();
	await expect(page.locator('main')).toContainText(DEVICES);
	await expect(page.locator('main')).not.toContainText(EARLIER);
	await button('Vorhandene Tresore löschen').click();
	await expect(dialog()).toContainText(DEVICES);
	await expect(dialog()).toContainText(EVERYTHING);
	await expect(field('Tippe zur Bestätigung: löschen')).toBeFocused();
	await button('Abbrechen', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await expect(button('Vorhandene Tresore löschen')).toBeFocused();

	await page.evaluate(() => chrome.storage.sync.remove('wl1:account:other'));
	await expect(text(LEFT)).toHaveCount(0);
});

test('says when a move or a reset reaches other devices', async () => {
	await vault();
	await toSettings();
	const gone = 'Deine Tresore verschwinden dann von deinen anderen Geräten.';
	await button('Umziehen').click();
	await expect(dialog()).not.toContainText(gone);
	await button('Umziehen', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await expect(page.locator('main')).toContainText(
		'unwiderruflich. Das gilt auf allen Geräten.'
	);
	await button('Zurücksetzen').click();
	await expect(dialog()).toContainText('Das gilt auf allen Geräten.');
	await button('Abbrechen', dialog()).click();

	await button('Umziehen').click();
	await expect(dialog()).toContainText(gone);
	await expect(dialog()).not.toContainText('Lange Notizen');
	await button('Umziehen', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await expect(page.locator('main')).not.toContainText(DEVICES);
	await button('Zurücksetzen').click();
	await expect(dialog()).not.toContainText(DEVICES);
});

async function fillChange(old: string, next: string, repeat = next) {
	await field('Bisheriges Master-Passwort').fill(old);
	await field('Neues Master-Passwort').fill(next);
	await field('Wiederholen').fill(repeat);
}

async function openChange() {
	await button('Master-Passwort ändern').click();
}

test('changes the master password', async () => {
	await vault();
	await toSettings();
	await openChange();
	for (const input of await dialog().locator('input').all()) {
		// Firefox would offer to save a password field
		await expect(input).toHaveAttribute('type', 'text');
		await expect(input).toHaveCSS('-webkit-text-security', 'disc');
		await expect(input).toHaveAttribute('autocomplete', 'off');
	}
	// Only the browser cloud has other devices
	await expect(dialog()).toContainText('Dein Recovery-Key bleibt gültig.');
	await expect(dialog()).not.toContainText('Geräten');

	await fillChange(PASSWORD, 'short');
	await expect(button('Ändern', dialog())).toBeDisabled();
	await fillChange(PASSWORD, NEW_PASSWORD, 'something else');
	await expect(text('Die Eingaben unterscheiden sich.')).toBeVisible();
	await expect(button('Ändern', dialog())).toBeDisabled();
	await fillChange('wrong password', NEW_PASSWORD);
	await button('Ändern', dialog()).click();
	await expect(
		text('Das bisherige Master-Passwort stimmt nicht.')
	).toBeVisible();
	await expect(field('Neues Master-Passwort')).toHaveValue(NEW_PASSWORD);

	await fillChange(PASSWORD, NEW_PASSWORD);
	await failWrites('local');
	await button('Ändern', dialog()).click();
	await expect(dialog().getByRole('alert')).toContainText(
		'Das Master-Passwort wurde nicht geändert.'
	);
	await expect(field('Bisheriges Master-Passwort')).toHaveValue(PASSWORD);
	await repair();

	await holdWrites();
	await button('Ändern', dialog()).click();
	await expect.poll(heldWrites).toBe(1);
	await field('Wiederholen').press('Enter');
	await page.keyboard.press('Escape');
	await expect(button('Abbrechen', dialog())).toBeDisabled();
	await expect(dialog()).toBeVisible();
	expect(await heldWrites()).toBe(1);
	await release();

	await expect(dialog()).toHaveCount(0);
	await expect(text('Master-Passwort geändert')).toBeVisible();
	await expect(button('Master-Passwort ändern')).toBeFocused();
	await lock();
	await unlock(PASSWORD);
	await expect(text('Das Master-Passwort stimmt nicht.')).toBeVisible();
	await unlock(NEW_PASSWORD);
	await expect(settings()).toBeVisible();
});

test('keeps the settings of another window after a password change', async () => {
	await vault('browsercloud');
	await toSettings();
	const other = await openPage('settings');

	await button('Master-Passwort ändern', other).click();
	await field('Bisheriges Master-Passwort', other).fill(PASSWORD);
	await field('Neues Master-Passwort', other).fill(NEW_PASSWORD);
	await field('Wiederholen', other).fill(NEW_PASSWORD);
	await expect(dialog(other)).toContainText(
		'Es gilt sofort auf allen Geräten.'
	);
	await button('Ändern', dialog(other)).click();
	await expect(dialog(other)).toHaveCount(0);

	await expect(settings()).toBeVisible();
	await openChange();
	await fillChange(NEW_PASSWORD, PASSWORD);
	await button('Ändern', dialog()).click();
	await expect(dialog()).toHaveCount(0);
	await button('Neu erzeugen').click();
	await readRecoveryKey(page);
});

test('replaces the recovery key', async () => {
	const old = await setUpVault(page);
	await text('Ich habe den Key an einem sicheren Ort abgelegt.').click();
	await button('WireLock öffnen').click();
	await toSettings();

	await failWrites('local');
	await button('Neu erzeugen').click();
	await expect(page.getByRole('alert')).toContainText(FAILED);
	await repair();
	await button('Neu erzeugen').click();

	await expect(heading('Dein neuer Recovery-Key')).toBeVisible();
	const next = await readRecoveryKey(page);
	expect(next).not.toBe(old);
	await button('Ich habe ihn abgelegt').click();
	await expect(settings()).toBeVisible();
	await expect(page.locator('body')).not.toContainText(next.slice(0, 9));

	await lock();
	await button('Recovery-Key verwenden').click();
	const recover = async (key: string) => {
		await field('Recovery-Key').fill(key);
		await field('Neues Master-Passwort').fill(NEW_PASSWORD);
		await field('Wiederholen').fill(NEW_PASSWORD);
		await button('Entsperren und ändern').click();
	};
	await recover(old);
	await expect(text('Der Recovery-Key stimmt nicht.')).toBeVisible();
	await recover(next);
	await expect(heading('Dein neuer Recovery-Key')).toBeVisible();
});

const timeout = () => field('Automatisch sperren');

test('sets the time until it locks and shows the one which applies', async () => {
	await vault();
	await page.evaluate(() => chrome.storage.local.set({ sessionTimeout: 0 }));
	await toSettings();
	await expect(timeout()).toHaveValue('15');
	await expect(timeout().locator('option')).toHaveText([
		'Nach 5 Minuten',
		'Nach 15 Minuten',
		'Nach 1 Stunde',
		'Beim Schließen des Browsers',
	]);

	await timeout().selectOption({ label: 'Nach 1 Stunde' });
	await expect
		.poll(async () => (await stored('local')).sessionTimeout)
		.toBe(60);
	const other = await openPage('settings');
	await expect(field('Automatisch sperren', other)).toHaveValue('60');
	const isLeftOpen = page.getByText('WireLock bleibt dann entsperrt.');
	await expect(isLeftOpen).toHaveCount(0);
	await timeout().selectOption('-1');
	await expect(isLeftOpen).toBeVisible();
	await expect(field('Automatisch sperren', other)).toHaveValue('-1');

	await failWrites('local');
	await timeout().selectOption('5');
	await expect(page.getByRole('alert')).toContainText(FAILED);
	await expect(timeout()).toHaveValue('-1');
});

test('applies language and colours to all windows and keeps them', async () => {
	await vault();
	await toSettings();
	const other = await openPage();
	await expect(field('Sprache').locator('option').first()).toHaveText(
		'Wie der Browser (Deutsch)'
	);

	await field('Farben').selectOption({ label: 'Dunkel' });
	await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
	await expect(other.locator('html')).toHaveAttribute('data-mode', 'dark');
	await field('Sprache').selectOption({ label: 'English' });
	await expect(heading('Settings')).toBeVisible();
	await expect(heading('All entries', other)).toBeVisible();
	await expect(other.locator('html')).toHaveAttribute('lang', 'en');
	await expect(page.locator('main')).not.toContainText(
		/Speicherort|Sperren|Darstellung|Farben|Ändern/
	);

	await context.close();
	await start();
	page = await openPage('settings');
	await field('Master password').fill(PASSWORD);
	await button('Unlock').click();
	await expect(heading('Settings')).toBeVisible();
	await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
	await expect(field('Language')).toHaveValue('en');
	await expect(field('Colours')).toHaveValue('dark');

	await field('Colours').selectOption({ label: 'Match system' });
	await expect(page.locator('html')).not.toHaveAttribute('data-mode', /./);
});

const ALL_HERE = 'Alle Tresore, die hier gespeichert sind';
const ALL_DEVICES = 'auch für die Tresore anderer Geräte';
const STILL_OPEN = 'Dann sperre und lösche nichts, und melde dich nicht ab.';

test('says what a reset from the lock screen deletes', async () => {
	await vault('browsercloud');
	await page.evaluate((data) => chrome.storage.sync.set(data), OTHER_VAULT);
	await lock();
	await button('Recovery-Key verwenden').click();
	await button('Ich habe auch den Recovery-Key nicht mehr').click();

	await expect(dialog()).toContainText(ALL_HERE);
	await expect(dialog()).toContainText(ALL_DEVICES);
	await expect(dialog()).toContainText(STILL_OPEN);
});

test('deletes only the open account on a reset in the settings', async () => {
	await vault('browsercloud');
	await page.evaluate((data) => chrome.storage.sync.set(data), OTHER_VAULT);
	await toSettings();
	await button('Zurücksetzen').click();
	await expect(dialog()).toContainText(
		'Alle deine Tresore werden sofort gelöscht, mit ihren Einträgen und deinen Schlüsseln.'
	);
	await expect(dialog()).toContainText('können zurückbleiben.');
	await expect(dialog()).not.toContainText(ALL_HERE);
	await expect(dialog()).not.toContainText(ALL_DEVICES);
	await expect(dialog()).not.toContainText(STILL_OPEN);

	await field('Tippe zur Bestätigung: zurücksetzen').fill('zurücksetzen');
	await button('Endgültig zurücksetzen').click();

	// The other account remains, so there is something to unlock
	await expect(text('WireLock ist gesperrt')).toBeVisible();
	expect(await stored('sync')).toEqual(OTHER_VAULT);
});

test('resets the vault and leads to the setup', async () => {
	await vault();
	await toSettings();
	const stays =
		'Was am anderen Speicherort liegt, wird dabei nicht gelöscht.';

	await button('Zurücksetzen').click();
	await expect(field('Tippe zur Bestätigung: zurücksetzen')).toBeVisible();
	await expect(text(stays)).toHaveCount(0);
	await button('Abbrechen', dialog()).click();
	const other = OTHER_VAULT;
	await page.evaluate((data) => chrome.storage.sync.set(data), other);
	await button('Zurücksetzen').click();
	await expect(text(stays)).toBeVisible();

	// Cannot be closed while it works
	await page.evaluate(() => {
		const storage = chrome.storage.local;
		const remove = storage.remove.bind(storage);
		storage.remove = (keys: string | string[]) =>
			new Promise<void>((resolve, reject) =>
				Object.assign(window, {
					release: () => {
						storage.remove = remove;
						void remove(keys).then(resolve, reject);
					},
				})
			);
	});
	await field('Tippe zur Bestätigung: zurücksetzen').fill('zurücksetzen');
	await button('Endgültig zurücksetzen').click();
	await expect(button('Abbrechen', dialog())).toBeDisabled();
	await page.keyboard.press('Escape');
	await expect(button('Schließen', dialog())).toHaveCount(0);
	await expect(dialog()).toBeVisible();
	// The reset reaches the removal only after its reads
	await page.waitForFunction(() => 'release' in window);
	await release();

	await expect(text('Wo sollen deine Einträge liegen?')).toBeVisible();
	expect(await vaultKeys('local')).toEqual([]);
	expect(await stored('sync')).toEqual(other);
	await expect(page).toHaveURL(/app\.html$/);
	await createVault(page);
	await expect(heading('Alle Einträge')).toBeVisible();
});

test('fits a small window', async () => {
	await vault('browsercloud');
	await page.setViewportSize({ width: 700, height: 900 });
	await button('Menü').click();
	await button('Einstellungen', nav()).click();

	await expect(settings()).toBeVisible();
	expect(
		await page.evaluate(
			() =>
				document.documentElement.scrollWidth <=
				document.documentElement.clientWidth
		)
	).toBe(true);
});

async function addVault(name: string) {
	await button('Neuer Tresor', nav()).click();
	await field('Name', dialog()).fill(name);
	await button('Tresor anlegen', dialog()).click();
	await expect(dialog()).toHaveCount(0);
}
const side = (name: string) =>
	nav()
		.getByRole('button')
		.filter({ has: text(name) });

test('moves all vaults to the browser cloud', async () => {
	await vault();
	await addBookmark('Mine');
	await addVault('Work');
	await side('Work').click();
	await addBookmark('Theirs');
	await toSettings();
	await move();
	await expect(dialog()).toHaveCount(0);
	await expect(settings()).toBeFocused();

	expect(await vaultKeys('local')).toEqual([]);
	// The account, two vaults and two entries
	expect(await vaultKeys('sync')).toHaveLength(5);
	await side('Work').click();
	await expect(row('Theirs')).toBeVisible();
	await side('Privat').click();
	await expect(row('Mine')).toBeVisible();
});

test('says why an entry cannot move into another vault', async () => {
	await vault('browsercloud');
	await addBookmark('Example');
	await addVault('Work');
	const before = await stored('sync');
	await page.evaluate(() => {
		chrome.storage.sync.set = () =>
			Promise.reject(new Error('QUOTA_BYTES quota exceeded'));
	});

	await page
		.getByRole('complementary', { name: 'Eintrag' })
		.getByRole('button', { name: 'Verschieben' })
		.click();
	await field('Tresor', dialog()).selectOption({ label: 'Work' });
	await button('Verschieben', dialog()).click();

	await expect(dialog().getByRole('alert')).toContainText(FULL);
	expect(await stored('sync')).toEqual(before);
});
