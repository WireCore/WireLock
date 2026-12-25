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
import type { ItemContent } from '@wirelock/core';
import {
	createVault,
	failOnPageError,
	launchExtension,
	openApp,
	openPopup,
} from './helpers';
import { ServerAccount } from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

// Two browsers each: one test after the other
test.describe.configure({ mode: 'default' });

interface Device {
	userDataDir: string;
	context: BrowserContext;
	extensionId: string;
	page: Page;
}
let account: ServerAccount;
let devices: Device[];

test.beforeEach(async () => {
	devices = [];
	account = await ServerAccount.create();
});
test.afterEach(async () => {
	for (const { context, userDataDir } of devices) {
		await context.close();
		await rm(userDataDir, { recursive: true, force: true });
	}
	account.line.close();
});

async function startDevice(): Promise<Device> {
	const userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const { context, extensionId } = await launchExtension(
		userDataDir,
		'de-DE',
		true
	);
	const page = await openApp(context, extensionId);
	failOnPageError(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	const device = { userDataDir, context, extensionId, page };
	devices.push(device);
	return device;
}
async function connected(): Promise<Page> {
	const { page } = await startDevice();
	await account.connect(page);
	return page;
}

const button = (root: Page | Locator, name: string) =>
	root.getByRole('button', { name, exact: true });
const row = (page: Page, title: string) =>
	page
		.getByRole('region', { name: 'Liste' })
		.locator('li button[data-row]')
		.filter({ has: page.getByText(title, { exact: true }) });
const detail = (page: Page) =>
	page.getByRole('complementary', { name: 'Eintrag' });
const view = (page: Page) =>
	page.getByRole('region', { name: 'Zwei Fassungen' });
const heading = (page: Page, title: string) =>
	page.getByRole('heading', { name: `Zwei Fassungen von „${title}“` });
// The side by its place, as a screen reader says it
const option = (root: Page | Locator, label: string, value: string) =>
	root
		.getByRole('radiogroup', { name: label, exact: true })
		.getByRole('radio', { name: value });

async function change(page: Page, title: string, to: Record<string, string>) {
	await row(page, title).click();
	await button(detail(page), 'Bearbeiten').click();
	for (const [label, value] of Object.entries(to))
		await detail(page).getByLabel(label, { exact: true }).fill(value);
	await button(detail(page), 'Speichern').click();
	await expect(button(detail(page), 'Bearbeiten')).toBeVisible();
}

const askForSync = (page: Page) =>
	page.evaluate(() =>
		chrome.runtime
			.sendMessage({ type: 'startSync', force: true })
			.catch(() => {})
	);
const pending = (page: Page) =>
	page.evaluate(
		async () =>
			Object.entries(await chrome.storage.local.get(null)).filter(
				([key, mark]) => key.startsWith('srv:mark:') && mark !== null
			).length
	);
const sent = (page: Page) =>
	expect.poll(() => pending(page), { timeout: 15_000 }).toBe(0);

const bookmark = (title: string): ItemContent => ({
	type: 'bookmark',
	title,
	url: 'https://example.com/',
	parentId: null,
	createdAt: 1,
});

// Entries which both browsers have, changed on both: the first one has seen it
async function changedOnBoth(titles: string[]) {
	await account.add(titles.map(bookmark));
	const one = await connected();
	const two = await connected();
	for (const title of titles) {
		await expect(row(one, title)).toBeVisible();
		await expect(row(two, title)).toBeVisible();
	}
	// The first one does not hear of it before its own changes
	for (const title of titles)
		await change(two, title, {
			Titel: `${title} dort`,
			Notiz: 'Notiz dort',
		});
	await sent(two);
	account.line.cut();
	for (const title of titles)
		await change(one, title, {
			Titel: `${title} hier`,
			Notiz: 'Notiz hier',
		});
	account.line.mend();
	await askForSync(one);
	return { one, two };
}

test('lets the user choose for each field', async () => {
	const { one, two } = await changedOnBoth(['Plan']);
	// Until then, the version of this device, marked
	const notice = one.locator('[data-notice]');
	await expect(notice).toContainText(
		'„Plan hier“ gibt es in zwei Fassungen.'
	);
	await expect(row(one, 'Plan hier')).toContainText('Zwei Fassungen');
	await row(one, 'Plan hier').click();
	await expect(detail(one)).toContainText('Auf dem Server liegt eine andere');

	const popup = await openPopup(devices[0].context, devices[0].extensionId);
	await expect(popup.locator('[data-notice]')).toContainText(
		'„Plan hier“ gibt es in zwei Fassungen.'
	);
	await expect(button(popup, 'Lösen')).toBeVisible();
	await popup.close();

	await button(notice, 'Lösen').click();
	await expect(heading(one, 'Plan hier')).toBeFocused();
	expect(one.url()).toContain('#conflicts');
	// The view says it itself
	await expect(notice).toHaveCount(0);
	// Only what is different
	await expect(one.getByRole('radiogroup')).toHaveCount(2);
	await expect(one.getByRole('radio', { checked: true })).toHaveCount(0);

	await option(view(one), 'Titel', 'Dieses Gerät').check({ force: true });
	await button(one, 'Auswahl übernehmen').click();
	await expect(
		view(one).getByText('Wähle eine der beiden Fassungen.')
	).toBeVisible();
	const missing = option(view(one), 'Notiz', 'Dieses Gerät');
	await expect(missing).toBeFocused();
	// With the keys alone
	await one.keyboard.press('ArrowRight');
	await expect(option(view(one), 'Notiz', 'Server')).toBeChecked();
	await one.keyboard.press('Enter');

	await expect(one.getByText('Alle Fassungen sind geklärt')).toBeVisible();
	await expect(row(one, 'Plan hier')).toBeVisible();
	await expect(row(one, 'Plan hier')).not.toContainText('Zwei Fassungen');
	await sent(one);
	await askForSync(two);
	await row(two, 'Plan hier').click();
	await expect(detail(two)).toContainText('Notiz dort');
});

test('keeps both, and makes no third one if the answer is lost', async () => {
	const { one, two } = await changedOnBoth(['Plan']);
	await button(one.locator('[data-notice]'), 'Lösen').click();
	account.line.losesAnswer = /\/changes$/;
	await button(one, 'Beide als eigene Einträge behalten').click();
	await expect(row(one, 'Plan hier')).toBeVisible();
	await expect(row(one, 'Plan dort')).toBeVisible();
	await expect
		.poll(() => account.line.paths.filter((p) => p.endsWith('/changes')))
		.not.toHaveLength(0);
	account.line.losesAnswer = undefined;
	await askForSync(one);
	await sent(one);

	await askForSync(two);
	await expect(row(two, 'Plan hier')).toBeVisible();
	await expect(row(two, 'Plan dort')).toBeVisible();
	await expect(two.locator('li button[data-row]')).toHaveCount(2);
	await expect(one.locator('li button[data-row]')).toHaveCount(2);
});

test('takes the choice while an answer of the server is on its way', async () => {
	const { one, two } = await changedOnBoth(['Plan']);
	await button(one.locator('[data-notice]'), 'Lösen').click();
	await option(view(one), 'Titel', 'Dieses Gerät').check({ force: true });
	await option(view(one), 'Notiz', 'Server').check({ force: true });
	// It was on the server before the choice, and comes back after it
	const asked = () =>
		account.line.paths.filter((path) => path.endsWith('/sync')).length;
	const before = asked();
	const release = account.line.hold(/\/sync$/);
	void askForSync(one);
	await expect.poll(asked).toBeGreaterThan(before);
	await button(one, 'Auswahl übernehmen').click();
	await expect(row(one, 'Plan hier')).toBeVisible();
	release();
	await sent(one);
	await expect(one.locator('[data-notice]')).toHaveCount(0);
	await askForSync(two);
	await row(two, 'Plan hier').click();
	await expect(detail(two)).toContainText('Notiz dort');
});

test('shows a newer version, and closes if another window was faster', async () => {
	const { one, two } = await changedOnBoth(['Plan']);
	await button(one.locator('[data-notice]'), 'Lösen').click();
	await option(view(one), 'Titel', 'Server').check({ force: true });
	await option(view(one), 'Notiz', 'Server').check({ force: true });

	await change(two, 'Plan dort', { Titel: 'Plan neu' });
	await sent(two);
	await askForSync(one);
	await expect(
		view(one).getByText('Inzwischen gibt es eine neuere Fassung.')
	).toBeVisible();
	await expect(option(view(one), 'Titel', 'Plan neu')).not.toBeChecked();
	// It still means the same
	await expect(option(view(one), 'Notiz', 'Server')).toBeChecked();

	const { context, extensionId } = devices[0];
	const other = await openApp(context, extensionId);
	await other.goto(`${other.url().replace(/#.*/, '')}#conflicts`);
	await expect(heading(other, 'Plan hier')).toBeVisible();
	await option(view(other), 'Titel', 'Plan neu').check({ force: true });
	await option(view(other), 'Notiz', 'Server').check({ force: true });
	await button(other, 'Auswahl übernehmen').click();
	await expect(row(other, 'Plan neu')).toBeVisible();

	await expect(view(one)).toHaveCount(0);
	await expect(row(one, 'Plan neu')).toBeVisible();
});

test('goes through several, also after a break', async () => {
	const { one } = await changedOnBoth(['A', 'B', 'C']);
	const notice = one.locator('[data-notice]');
	await expect(notice).toContainText('3 Einträge gibt es in zwei Fassungen.');
	await button(notice, 'Lösen').click();
	await expect(view(one).getByText('Noch 3 offen')).toBeVisible();

	// Any of them first
	await button(view(one), 'B hier').click();
	await expect(heading(one, 'B hier')).toBeFocused();
	await option(view(one), 'Titel', 'Server').check({ force: true });
	await option(view(one), 'Notiz', 'Server').check({ force: true });
	await button(one, 'Auswahl übernehmen').click();
	await expect(view(one).getByRole('status')).toHaveText(
		'Übernommen. Noch 2 offen.'
	);
	await expect(view(one).locator('[data-heading]')).toBeFocused();

	// What was settled stays
	await one.goto(one.url().replace(/#.*/, ''));
	await expect(row(one, 'B dort')).toBeVisible();
	await expect(notice).toContainText('2 Einträge');

	// An entry with two versions can still be changed and deleted
	await change(one, 'A hier', { Titel: 'A wieder' });
	await expect(row(one, 'A wieder')).toContainText('Zwei Fassungen');

	// Signing out would lose them
	await button(one, 'Einstellungen').click();
	await button(one, 'Abmelden').first().click();
	const dialog = one.getByRole('dialog');
	await expect(dialog).toContainText(
		'2 Änderungen sind noch nicht zusammengeführt'
	);
	await button(dialog, 'Fassungen vergleichen').click();
	await expect(dialog).toHaveCount(0);
	for (const left of [2, 1]) {
		await expect(
			view(one).getByRole('button', { name: /wieder|hier/ })
		).toHaveCount(left - 1);
		await button(one, 'Beide als eigene Einträge behalten').click();
	}
	for (const title of ['A wieder', 'A dort', 'B dort', 'C hier', 'C dort'])
		await expect(row(one, title)).toBeVisible();
	await sent(one);
});

test('is the way out where a vault cannot be deleted yet', async () => {
	const { one } = await changedOnBoth(['Plan']);
	await expect(one.locator('[data-notice]')).toBeVisible();
	await one.goto(`${one.url().replace(/#.*/, '')}#conflicts`);
	await expect(heading(one, 'Plan hier')).toBeVisible();
	// The only vault cannot go
	await button(one, 'Neuer Tresor').click();
	await one.getByRole('dialog').getByLabel('Name').fill('Arbeit');
	await button(one, 'Tresor anlegen').click();
	await one
		.getByRole('navigation')
		.getByRole('button', { name: /^Privat/ })
		.click();
	await button(one, 'Tresor-Aktionen').click();
	await button(one.getByRole('dialog'), 'Tresor löschen').click();
	const dialog = one.getByRole('alertdialog');
	await dialog.getByRole('textbox').fill('Privat');
	await button(dialog, 'Endgültig löschen').click();
	await expect(dialog).toContainText(
		'Darin gibt es etwas in zwei Fassungen.'
	);
	await button(dialog, 'Fassungen vergleichen').click();
	await expect(heading(one, 'Plan hier')).toBeVisible();
});

test('is the same choice between this browser and its cloud', async () => {
	const { page } = await startDevice();
	await createVault(page);
	await button(page, 'Neu').click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Titel', { exact: true }).fill('Dort');
	await dialog.getByLabel('Adresse', { exact: true }).fill('example.com');
	await button(dialog, 'Speichern').click();
	await expect(row(page, 'Dort')).toBeVisible();
	const copy = () =>
		page.evaluate(async () => {
			const all = await chrome.storage.local.get(null);
			return Object.fromEntries(
				Object.entries(all).filter(([key]) => key.startsWith('wl1:'))
			);
		});
	const before = await copy();
	await change(page, 'Dort', { Titel: 'Hier' });
	await page.evaluate((data) => chrome.storage.sync.set(data), before);

	await button(page, 'Einstellungen').click();
	await button(page, 'Umziehen').click();
	await button(dialog, 'Umziehen').click();
	await expect(dialog).toContainText(
		'Am neuen Ort gibt es davon eine andere Fassung: Hier.'
	);
	const here = await copy();
	await button(dialog, 'Fassungen vergleichen').click();
	await expect(heading(page, 'Hier')).toBeVisible();
	await expect(heading(page, 'Hier')).toBeFocused();
	await option(dialog, 'Titel', 'Browsercloud').check({ force: true });
	// Nothing is written before the move
	expect(await copy()).toEqual(here);
	await button(dialog, 'Auswahl übernehmen').click();
	await expect(dialog).toHaveCount(0);
	expect(await copy()).toEqual({});
	expect(await page.evaluate(() => chrome.storage.sync.get(null))).toEqual(
		before
	);
	await page.goto(page.url().replace(/#.*/, ''));
	await expect(row(page, 'Dort')).toBeVisible();
});
