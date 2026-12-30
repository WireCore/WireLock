import {
	expect,
	test,
	type BrowserContext,
	type Locator,
	type Page,
	type Worker,
} from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	PASSWORD,
	alertOf,
	contents,
	createVault,
	launchExtension,
	openApp,
	seed,
	vaultIds,
} from './helpers';

// The extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const PAGE = {
	title: 'Worker threads',
	url: 'https://nodejs.org/api/worker_threads.html',
};
const STORED = {
	id: 'stored',
	type: 'bookmark',
	title: 'Schon da',
	url: 'http://www.nodejs.org/api/worker_threads.html#top',
	parentId: null,
	createdAt: new Date('2026-12-22T12:00:00').getTime(),
};
const BACKEND = {
	id: 'backend',
	type: 'folder',
	name: 'Backend',
	parentId: null,
	createdAt: 1,
};

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let worker: Worker;
let app: Page;
let popup: Page;

const button = (name: string, root: Page | Locator = popup) =>
	root.getByRole('button', { name, exact: true });
const field = (label: string, root: Page | Locator = popup) =>
	root.getByLabel(label, { exact: true });
const text = (value: string, root: Page | Locator = popup) =>
	root.getByText(value, { exact: true });
const heading = (name: string, root: Page = popup) =>
	root.getByRole('heading', { name, exact: true });
const row = (title: string) =>
	popup.locator('li button[data-row]').filter({ has: text(title) });

const bookmarks = async () =>
	(await contents(app)).filter((i) => i.type === 'bookmark');

// The popup is a tab here: the current page of the browser is faked
async function openPopup() {
	popup = await context.newPage();
	await popup.setViewportSize({ width: 380, height: 600 });
	await popup.addInitScript((tab) => {
		const query = chrome.tabs.query.bind(chrome.tabs);
		chrome.tabs.query = ((info: { active?: boolean }) =>
			info.active
				? Promise.resolve([tab])
				: query(info)) as typeof chrome.tabs.query;
	}, PAGE);
	await popup.goto(`chrome-extension://${extensionId}/popup.html`);
}

type MenuItem = 'save-default' | 'save-choose' | 'save-tabs';

// A click in the context menu, which Playwright cannot make: the listener of
// the background runs. The real popup stays closed, it would take the page.
const chooseMenu = (item: MenuItem, refused = false) =>
	worker.evaluate(
		async ([menuItemId, page, refused]) => {
			const [{ windowId }] = await chrome.tabs.query({});
			const tab = { ...page, windowId };
			chrome.action.openPopup = () =>
				refused ? Promise.reject(new Error('no')) : Promise.resolve();
			(
				chrome.contextMenus.onClicked as unknown as {
					dispatch(info: object, tab: object): void;
				}
			).dispatch({ menuItemId }, tab);
		},
		[item, PAGE, refused] as const
	);

async function quickSave(item: MenuItem) {
	await chooseMenu(item);
	await openPopup();
}

const setDefaultPlace = (place: object) =>
	app.evaluate(
		(defaultPlace) => chrome.storage.local.set({ defaultPlace }),
		place
	);

test.beforeEach(async () => {
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	({ context, extensionId, worker } = await launchExtension(userDataDir));
	app = await openApp(context, extensionId);
	await app.setViewportSize({ width: 1280, height: 900 });
	await createVault(app);
});

test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
});

test('saves at once into the default folder', async () => {
	const [vaultId] = await vaultIds(app);
	await seed(app, [BACKEND]);
	await setDefaultPlace({ vaultId, parentId: 'backend' });
	await quickSave('save-default');

	await expect(text('Gespeichert')).toBeVisible();
	const toast = popup.getByRole('status').filter({ hasText: 'Gespeichert' });
	await expect(toast).toContainText('Backend');
	await expect(heading('WireLock')).toBeFocused();
	expect(await bookmarks()).toEqual([
		expect.objectContaining({ ...PAGE, parentId: 'backend' }),
	]);

	await button('Ändern').click();
	await expect(heading('Eintrag bearbeiten')).toBeVisible();
	await expect(field('Titel')).toHaveValue(PAGE.title);

	// Not again when the popup loads anew
	await popup.reload();
	await expect(button('Neue Notiz')).toBeVisible();
	await expect(row('Backend')).toBeVisible();
	expect(await bookmarks()).toHaveLength(1);
});

test('saves in the popup which the background opens', async () => {
	await worker.evaluate((tab) => {
		(
			chrome.commands.onCommand as unknown as {
				dispatch(command: string, tab: object): void;
			}
		).dispatch('save-page', tab);
	}, PAGE);
	await expect.poll(async () => (await bookmarks()).length).toBe(1);
	expect(await bookmarks()).toEqual([expect.objectContaining(PAGE)]);
});

test('asks when it is saved already', async () => {
	await seed(app, [
		{ ...STORED, id: 'older', title: 'Älter', createdAt: 1 },
		STORED,
	]);
	await quickSave('save-default');

	await expect(text('Schon gespeichert')).toBeVisible();
	await expect(
		popup.getByText(
			'Diese Adresse liegt seit dem 22. Dezember 2026 in deinem Tresor.'
		)
	).toBeVisible();
	await expect(
		popup.getByText('Es gibt 2 Einträge mit dieser Adresse.')
	).toBeVisible();
	await expect(text('Schon da')).toBeVisible();
	expect(await bookmarks()).toHaveLength(2);

	await button('Eintrag bearbeiten').click();
	await expect(field('Titel')).toHaveValue('Schon da');
	await popup.close();

	await quickSave('save-default');
	await button('Trotzdem speichern').click();
	await expect(text('Gespeichert')).toBeVisible();
	await expect(row(PAGE.title)).toBeFocused();
	expect(await bookmarks()).toHaveLength(3);
});

test('does not find what lies in the trash', async () => {
	await seed(app, [STORED]);
	await app.evaluate(async () => {
		const key = 'wl1:item:stored';
		const all = await chrome.storage.local.get<Record<string, object>>(key);
		await chrome.storage.local.set({
			[key]: { ...Reflect.get(all, key), t: Date.now() },
		});
	});
	await quickSave('save-default');
	await expect(text('Gespeichert')).toBeVisible();
});

test('locked: unlocks and saves', async () => {
	await button('Sperren', app).click();
	await expect(text('WireLock ist gesperrt', app)).toBeVisible();
	await quickSave('save-default');

	await expect(heading('Zum Speichern entsperren')).toBeVisible();
	await expect(
		text('Bis dahin wird nichts abgelegt, auch nicht zwischengespeichert.')
	).toBeVisible();
	await expect(text(PAGE.title)).toBeVisible();
	await expect(text('nodejs.org/api/worker_threads.html')).toBeVisible();
	const areas = await app.evaluate(async () =>
		JSON.stringify([
			await chrome.storage.local.get(null),
			await chrome.storage.session.get(null),
			await chrome.storage.sync.get(null),
		])
	);
	expect(areas).not.toContain('nodejs.org');
	expect(areas).not.toContain(PAGE.title);

	// To the recovery key and back
	await button('Recovery-Key verwenden').click();
	await button('Zurück').click();
	await field('Master-Passwort').fill(PASSWORD);
	await button('Entsperren und speichern').click();
	await expect(text('Gespeichert')).toBeVisible();
	await expect(row(PAGE.title)).toBeFocused();

	// Locking drops it
	await button('Sperren').click();
	await expect(text('WireLock ist gesperrt')).toBeVisible();
	await field('Master-Passwort').fill(PASSWORD);
	await button('Entsperren').click();
	await expect(row(PAGE.title)).toHaveCount(1);
	expect(await bookmarks()).toHaveLength(1);
});

// The page reaches the popup only when `arrive` is called
async function holdPage() {
	await context.addInitScript(() => {
		if (location.pathname !== '/popup.html') return;
		const send = chrome.runtime.sendMessage.bind(chrome.runtime) as (
			message: unknown
		) => Promise<unknown>;
		const held = new Promise<void>((done) =>
			Object.assign(window, { arrive: done })
		);
		chrome.runtime.sendMessage = async (message: unknown) => {
			const answer = await send(message);
			await held;
			return answer;
		};
	});
}
const arrive = () =>
	popup.evaluate(() => (window as unknown as { arrive(): void }).arrive());

async function unlockElsewhere() {
	await field('Master-Passwort', app).fill(PASSWORD);
	await button('Entsperren', app).click();
	await expect(button('Sperren', app)).toBeVisible();
}

async function expectNothingSaved() {
	await expect(heading('WireLock')).toBeVisible();
	await expect(text('Noch nichts gespeichert')).toBeVisible();
	// Longer than a save takes
	await popup.waitForTimeout(1000);
	await expect(text('Noch nichts gespeichert')).toBeVisible();
	expect(await bookmarks()).toHaveLength(0);
}

test('unlocked elsewhere: saves nothing', async () => {
	await button('Sperren', app).click();
	await expect(text('WireLock ist gesperrt', app)).toBeVisible();
	await quickSave('save-default');
	await expect(heading('Zum Speichern entsperren')).toBeVisible();
	await unlockElsewhere();
	await expectNothingSaved();
});

test('unlocked elsewhere before the page arrives: saves nothing', async () => {
	await button('Sperren', app).click();
	await expect(text('WireLock ist gesperrt', app)).toBeVisible();
	await holdPage();
	await quickSave('save-default');
	await expect(heading('WireLock ist gesperrt')).toBeVisible();
	await unlockElsewhere();
	await expect(heading('WireLock')).toBeVisible();
	await arrive();
	await expectNothingSaved();
});

test('unlocked here before the page arrives: saves', async () => {
	await button('Sperren', app).click();
	await expect(text('WireLock ist gesperrt', app)).toBeVisible();
	await holdPage();
	await quickSave('save-default');
	await field('Master-Passwort').fill(PASSWORD);
	await button('Entsperren').click();
	await expect(text('Noch nichts gespeichert')).toBeVisible();
	await arrive();
	await expect(text('Gespeichert')).toBeVisible();
	expect(await bookmarks()).toHaveLength(1);
});

test('a new vault beside the locked one: drops the page', async () => {
	await button('Sperren', app).click();
	await expect(text('WireLock ist gesperrt', app)).toBeVisible();
	await quickSave('save-default');
	await expect(heading('Zum Speichern entsperren')).toBeVisible();
	// A window which the browser does not close
	await popup.evaluate(() => (window.close = () => {}));
	await button('Neuen Tresor anlegen').click();
	await expect(heading('Neuen Tresor anlegen', app)).toBeVisible();
	await expect(heading('WireLock ist gesperrt')).toBeVisible();
	await field('Master-Passwort').fill(PASSWORD);
	await button('Entsperren').click();
	await expectNothingSaved();
});

test('set up while the page waits: saves nothing', async () => {
	await app.evaluate(async () => {
		await chrome.storage.session.clear();
		await chrome.storage.local.clear();
	});
	await app.reload();
	await quickSave('save-default');
	await expect(text('Willkommen bei WireLock')).toBeVisible();
	await createVault(app);
	await expectNothingSaved();
});

test('follows the default folder into another vault', async () => {
	const [home] = await vaultIds(app);
	await button('Neuer Tresor', app).click();
	await field('Name', app).fill('Work');
	await button('Tresor anlegen', app).click();
	await expect(app.getByRole('dialog')).toHaveCount(0);
	const work = (await vaultIds(app)).find((id) => id !== home)!;
	await seed(app, [BACKEND], work);
	await setDefaultPlace({ vaultId: home, parentId: 'backend' });

	await button('Einstellungen', app).click();
	const chosen = field('Standardordner beim Speichern', app).locator(
		'option:checked'
	);
	await expect(chosen).toHaveText('Work / Backend');
	await quickSave('save-default');
	const toast = popup.getByRole('status').filter({ hasText: 'Gespeichert' });
	await expect(toast).toContainText('Work / Backend');

	// In the trash it counts as missing
	await app.evaluate(async () => {
		const key = 'wl1:item:backend';
		const all = await chrome.storage.local.get<Record<string, object>>(key);
		await chrome.storage.local.set({
			[key]: { ...Reflect.get(all, key), t: Date.now() },
		});
	});
	await expect(chosen).toHaveText('Privat / Ohne Ordner');
});

test('other folder opens the form', async () => {
	const [vaultId] = await vaultIds(app);
	await seed(app, [BACKEND, STORED]);
	await setDefaultPlace({ vaultId, parentId: 'backend' });
	await quickSave('save-choose');
	await button('Trotzdem speichern').click();

	await expect(field('Titel')).toHaveValue(PAGE.title);
	await expect(field('Titel')).toBeFocused();
	await expect(field('Adresse')).toHaveValue(PAGE.url);
	await expect(field('Ordner')).toHaveValue('backend');
	expect(await bookmarks()).toHaveLength(1);
	await field('Ordner').selectOption({ label: 'Ohne Ordner' });
	await button('Speichern').click();
	await expect(row(PAGE.title)).toBeFocused();
});

// Moves the vault there and leaves `room` bytes for entries
const fillCloud = (room = 100) =>
	app.evaluate(async (room) => {
		const { local, sync } = chrome.storage;
		const vault = Object.entries(await local.get(null)).filter(([key]) =>
			key.startsWith('wl1:')
		);
		await sync.set(Object.fromEntries(vault));
		const free = 102_400 - 1_024 - room - (await sync.getBytesInUse(null));
		for (let left = free, i = 10; left > 0; left -= 8_000, i++)
			await sync.set({
				[`f${i}`]: 'x'.repeat(Math.max(0, Math.min(left, 8_000) - 5)),
			});
		await local.set({ savingMethod: 'browsercloud' });
	}, room);

test('keeps the input when the browser cloud is full', async () => {
	await fillCloud();
	await quickSave('save-default');
	await expect(alertOf(popup)).toContainText(
		'Kein Platz mehr in der Browsercloud'
	);
	await expect(field('Titel')).toHaveValue(PAGE.title);
	await expect(field('Adresse')).toHaveValue(PAGE.url);
	await button('Zurück').click();
	await expect(row(PAGE.title)).toHaveCount(0);
});

const TABS = [
	'https://c.example/',
	'https://a.example/x',
	'https://b.example/',
];
const tabBox = (name: string) => popup.getByRole('checkbox', { name });

// The browser has no network: these pages answer from here
async function openTabs() {
	await context.route(/^https:\/\/[abc]\.example\//, (route) => {
		const { host } = new URL(route.request().url());
		return route.fulfill({
			contentType: 'text/html',
			body: `<title>Page of ${host}</title>`,
		});
	});
	for (const url of TABS) await (await context.newPage()).goto(url);
}

test('saves the tabs of the window, and opens them again', async () => {
	await seed(app, [{ ...STORED, url: 'http://www.a.example/x#top' }]);
	await openTabs();
	await context
		.pages()
		.at(-1)!
		.evaluate(() => (document.title += ' and more'.repeat(20)));
	await openPopup();
	await button('Tabs speichern').click();

	await expect(field('Neuer Ordner')).toBeFocused();
	await expect(field('Neuer Ordner')).toHaveValue(
		/^Tabs vom \d+\. \p{L}+ \d{4}$/u
	);
	// Only where there are several
	await expect(field('Tresor')).toHaveCount(0);
	const boxes = popup.getByRole('checkbox');
	await expect(boxes).toHaveCount(3);
	for (const box of await boxes.all()) await expect(box).toBeChecked();
	await expect(tabBox('schon gespeichert')).toHaveCount(1);
	// A long title pushes nothing out
	await popup.setViewportSize({ width: 380, height: 600 });
	await expect(text('schon gespeichert')).toBeInViewport({ ratio: 1 });
	await expect(tabBox('Page of a.example')).toHaveAccessibleName(
		/schon gespeichert/
	);

	// By keyboard
	await tabBox('Page of c.example').focus();
	await popup.keyboard.press('Space');
	await expect(button('2 Tabs speichern')).toBeEnabled();
	await tabBox('Page of a.example').press('Space');
	await expect(button('1 Tab speichern')).toBeEnabled();
	await tabBox('Page of b.example').press('Space');
	await expect(button('0 Tabs speichern')).toBeDisabled();
	for (const box of await boxes.all()) await box.press('Space');
	await field('Neuer Ordner').fill(' ');
	await expect(button('3 Tabs speichern')).toBeDisabled();
	await field('Neuer Ordner').fill('Recherche');
	await field('Neuer Ordner').press('Enter');

	await expect(text('3 Tabs gespeichert')).toBeVisible();
	await expect(button('Tabs speichern')).toBeFocused();
	const open = context.pages().map((page) => page.url());
	expect(open).toEqual(expect.arrayContaining(TABS));
	for (const page of context.pages())
		if (TABS.includes(page.url())) await page.close();
	await row('Recherche').click();
	await expect(popup.locator('li button[data-row]')).toContainText(
		TABS.map((url) => new URL(url).host)
	);
	await button('Alle 3 Links in Tabs öffnen').click();
	// As the browser says: these pages may be asked for before the route is there
	const opened = () =>
		app.evaluate(async () =>
			(await chrome.tabs.query({}))
				.map(({ url, pendingUrl }) => pendingUrl || url)
				.filter((url) => url?.startsWith('https:'))
		);
	await expect.poll(opened).toEqual(TABS);
});

test('saves the tabs into the vault that is chosen', async () => {
	// The last of the list, which begins with "Privat"
	const [first] = await vaultIds(app);
	await button('Neuer Tresor', app).click();
	await field('Name', app).fill('Zuhause');
	await button('Tresor anlegen', app).click();
	await expect(app.getByRole('dialog')).toHaveCount(0);
	const second = (await vaultIds(app)).find((id) => id !== first)!;
	await openTabs();
	await openPopup();
	await button('Tabs speichern').click();
	await field('Tresor').selectOption('Zuhause');
	await button('3 Tabs speichern').click();
	await expect(text('3 Tabs gespeichert')).toBeVisible();

	expect(await contents(app, first)).toEqual([]);
	const saved = await contents(app, second);
	expect(saved.map((i) => ('url' in i ? i.url : i.type)).sort()).toEqual(
		['folder', ...TABS].sort()
	);
});

test('locked: saves all tabs after unlocking, from the context menu', async () => {
	await openTabs();
	await button('Sperren', app).click();
	await expect(text('WireLock ist gesperrt', app)).toBeVisible();
	await quickSave('save-tabs');

	await expect(heading('Zum Speichern entsperren')).toBeVisible();
	await expect(text('Alle Tabs speichern')).toBeVisible();
	await field('Master-Passwort').fill(PASSWORD);
	await button('Entsperren und speichern').click();
	await expect(heading('Tabs speichern')).toBeVisible();
	expect(await contents(app)).toEqual([]);
	await button('3 Tabs speichern').click();
	await expect(text('3 Tabs gespeichert')).toBeVisible();
	expect((await bookmarks()).map((i) => 'url' in i && i.url).sort()).toEqual(
		[...TABS].sort()
	);
});

test('finds the tabs from a window of its own', async () => {
	await openTabs();
	const opened = context.waitForEvent('page');
	await chooseMenu('save-tabs', true);
	popup = await opened;
	const boxes = popup.getByRole('checkbox');
	await expect(boxes).toHaveCount(3);
	await button('Abbrechen').click();
	await expect(heading('WireLock')).toBeFocused();
	await button('Tabs speichern').click();
	await expect(boxes).toHaveCount(3);
	await popup.close();

	// Also if it was opened for a page
	const again = context.waitForEvent('page');
	await chooseMenu('save-default', true);
	popup = await again;
	await expect(text('Gespeichert')).toBeVisible();
	await button('Tabs speichern').click();
	await expect(popup.getByRole('checkbox')).toHaveCount(3);
});

test('says when the tabs cannot be read', async () => {
	await openPopup();
	await popup.evaluate(() => {
		chrome.tabs.query = () => Promise.reject(new Error('no'));
	});
	await button('Tabs speichern').click();
	await expect(alertOf(popup)).toContainText(
		'Die Tabs ließen sich nicht lesen.'
	);
	await expect(popup.getByText('gibt es keinen Tab')).toHaveCount(0);
	await expect(button('0 Tabs speichern')).toBeDisabled();
});

test('names a tab which is too large for the browser cloud', async () => {
	await fillCloud(20_000);
	await openTabs();
	const page = await context.newPage();
	await page.goto(`https://a.example/?${'x'.repeat(9_000)}`);
	await quickSave('save-tabs');
	await button('4 Tabs speichern').click();
	await expect(alertOf(popup)).toContainText('Ein Tab ist zu groß');
	await expect(alertOf(popup).getByRole('listitem')).toHaveText([
		'Page of a.example',
	]);
	await popup.getByRole('checkbox').last().press('Space');
	await button('3 Tabs speichern').click();
	await expect(text('3 Tabs gespeichert')).toBeVisible();
});

test('saves no folder without its tabs when the browser cloud is full', async () => {
	await fillCloud();
	await openTabs();
	await quickSave('save-tabs');
	await button('3 Tabs speichern').click();
	await expect(alertOf(popup)).toContainText(
		'Kein Platz mehr in der Browsercloud'
	);
	const items = await app.evaluate(async () =>
		Object.keys(await chrome.storage.sync.get(null)).filter((key) =>
			key.startsWith('wl1:item:')
		)
	);
	expect(items).toEqual([]);
	await button('Abbrechen').click();
	await expect(popup.locator('li button[data-row]')).toHaveCount(0);
});

test('the button of the popup opens the form and warns as well', async () => {
	const [vaultId] = await vaultIds(app);
	await seed(app, [
		BACKEND,
		{ ...BACKEND, id: 'other', name: 'Anderer' },
		{ ...STORED, url: 'https://nodejs.org/' },
	]);
	await setDefaultPlace({ vaultId, parentId: 'backend' });
	await openPopup();
	await button('Seite speichern').click();
	await expect(field('Titel')).toHaveValue(PAGE.title);
	await expect(field('Ordner')).toHaveValue('backend');
	await button('Speichern').click();
	await expect(text('Gespeichert')).toBeVisible();

	await button('Seite speichern').click();
	await expect(text('Schon gespeichert')).toBeVisible();
	await expect(button('Zurück')).toBeFocused();
	await button('Trotzdem speichern').click();
	await expect(field('Titel')).toHaveValue(PAGE.title);
	expect(await bookmarks()).toHaveLength(2);
});

test('opens a window of its own where the popup is refused', async () => {
	const opened = context.waitForEvent('page');
	await chooseMenu('save-default', true);
	popup = await opened;
	await expect(text('Gespeichert')).toBeVisible();
	await expect(row(PAGE.title)).toBeVisible();
	// It is not a page to save itself
	await expect(button('Seite speichern')).toHaveCount(0);
	const closed = popup.waitForEvent('close');
	await button('Vollseite öffnen').click();
	await closed;
	expect(await bookmarks()).toHaveLength(1);
});

test('settings: default folder, context menu and shortcut', async () => {
	await seed(app, [BACKEND]);
	await button('Einstellungen', app).click();
	const place = field('Standardordner beim Speichern', app);
	await expect(place.locator('option')).toHaveText([
		'Ohne Ordner',
		'Backend',
	]);
	await place.selectOption({ label: 'Backend' });

	const shown = app.getByRole('switch', { name: 'Im Kontextmenü anzeigen' });
	await expect(shown).toBeChecked();
	await shown.focus();
	await app.keyboard.press('Space');
	await expect(shown).not.toBeChecked();

	await app.reload();
	await expect(place).toHaveValue('backend');
	await expect(shown).not.toBeChecked();
	const stored = await app.evaluate(() =>
		chrome.storage.local.get(['defaultPlace', 'contextMenu'])
	);
	const [vaultId] = await vaultIds(app);
	expect(stored).toEqual({
		defaultPlace: { vaultId, parentId: 'backend' },
		contextMenu: false,
	});

	// What the browser has set, read again on the way back from its settings
	const setShortcut = (shortcut: string) =>
		app.evaluate((shortcut) => {
			chrome.commands.getAll = () =>
				Promise.resolve([{ name: 'save-page', shortcut }]);
			window.dispatchEvent(new Event('focus'));
		}, shortcut);
	await setShortcut('Alt+Shift+L');
	await expect(text('Alt+Shift+L', app)).toBeVisible();
	await setShortcut('');
	await expect(
		text(
			'Noch keins festgelegt. Du änderst es in den Einstellungen deines Browsers.',
			app
		)
	).toBeVisible();
	const opened = context.waitForEvent('page');
	await button('Tastenkürzel festlegen', app).click();
	expect((await opened).url()).toContain('chrome://extensions');
});

test('asks for no more permissions than it needs', async () => {
	const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
	expect(manifest.permissions).toEqual([
		'storage',
		'tabs',
		'alarms',
		'contextMenus',
		'unlimitedStorage',
		'identity',
		'favicon',
	]);
	expect(manifest.optional_permissions).toEqual(['bookmarks']);
	expect(manifest.optional_host_permissions).toEqual([
		'http://*/*',
		'https://*/*',
	]);
	expect(manifest.host_permissions).toBeUndefined();
	expect(manifest.commands).toHaveProperty('save-page');
	// Rejects if there is no such item
	await worker.evaluate(async () => {
		await chrome.contextMenus.update('save-default', {});
		await chrome.contextMenus.update('save-choose', {});
		await chrome.contextMenus.update('save-tabs', {});
	});
});
