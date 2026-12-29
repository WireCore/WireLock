import {
	expect,
	test,
	type BrowserContext,
	type Locator,
	type Page,
} from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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

test('comes first if the vaults were deleted on the server', async () => {
	const { one } = await changedOnBoth(['Plan']);
	const notice = one.locator('[data-notice]');
	await expect(notice).toContainText('in zwei Fassungen');
	await account.erase();
	await askForSync(one);
	await expect(notice).toContainText('wurden auf dem Server gelöscht');
	await expect(button(notice, 'In diesem Browser behalten')).toHaveCount(0);
	await button(notice, 'Lösen').click();
	await button(one, 'Beide als eigene Einträge behalten').click();
	await button(notice, 'In diesem Browser behalten').click();
	await button(one.getByRole('dialog'), 'In diesem Browser behalten').click();
	await expect(notice).toHaveCount(0);
	await expect(row(one, 'Plan hier')).toBeVisible();
	await expect(row(one, 'Plan dort')).toBeVisible();
});

test('says what is not kept if a version from elsewhere does not open', async () => {
	const { one } = await changedOnBoth(['Plan']);
	const notice = one.locator('[data-notice]');
	const notKept = 'sich hier nicht öffnen lässt, bleibt nicht erhalten.';
	await newVault(one, 'Arbeit');
	await expect.poll(() => pending(one), { timeout: 15_000 }).toBe(1);
	await account.erase();
	await askForSync(one);
	await setTheirs(one, 'wl1:vault:', account.vaultId, { key: 'other' });
	await expect(notice).toContainText('Wähle zuerst');
	await expect(notice).not.toContainText(notKept);
	await button(notice, 'Lösen').click();
	await button(one, 'Beide als eigene Einträge behalten').click();
	await expect(notice).toContainText(notKept);
	await expect(button(notice, 'Lösen')).toHaveCount(0);
	await button(notice, 'In diesem Browser behalten').click();
	const dialog = one.getByRole('dialog');
	await expect(dialog).toContainText(notKept);
	await button(dialog, 'In diesem Browser behalten').click();
	await expect(notice).toHaveCount(0);
	await expect(vaultOf(one, 'Arbeit')).toBeVisible();
	await expect(row(one, 'Plan hier')).toBeVisible();
	await expect(row(one, 'Plan dort')).toBeVisible();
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
	await expect(notice).toContainText('In 3 Fällen gibt es zwei Fassungen.');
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
	await expect(notice).toContainText('In 2 Fällen');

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

async function newVault(page: Page, name: string) {
	await button(page, 'Neuer Tresor').click();
	await page.getByRole('dialog').getByLabel('Name').fill(name);
	await button(page, 'Tresor anlegen').click();
	await expect(vaultOf(page, name)).toBeVisible();
}
const vaultOf = (page: Page, name: string) =>
	page
		.getByRole('navigation')
		.locator('li')
		.filter({ hasText: name })
		.getByRole('button');
async function deleteVault(page: Page, name: string) {
	const dialog = page.getByRole('alertdialog');
	await dialog.getByRole('textbox').fill(name);
	await button(dialog, 'Endgültig löschen').click();
	await expect(dialog).toHaveCount(0);
}
async function openDelete(page: Page, name: string) {
	await vaultOf(page, name).click();
	await button(page, 'Tresor-Aktionen').click();
	await button(page.getByRole('dialog'), 'Tresor löschen').click();
}
async function moveTo(page: Page, title: string, vault: string) {
	await row(page, title).click();
	await button(detail(page), 'Verschieben').click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Tresor').selectOption({ label: vault });
	await button(dialog, 'Verschieben').click();
	await expect(dialog).toHaveCount(0);
}

test('tells of a vault which another device has deleted, and how it goes on', async () => {
	await account.add([bookmark('Plan')]);
	const one = await connected();
	for (const name of ['Arbeit', 'Zuhause']) await newVault(one, name);
	await sent(one);
	const two = await connected();
	await moveTo(two, 'Plan', 'Zuhause');
	await openDelete(two, 'Arbeit');
	await deleteVault(two, 'Arbeit');
	await sent(two);
	account.line.cut();
	await moveTo(one, 'Plan', 'Arbeit');
	account.line.mend();
	await askForSync(one);

	const notice = one.locator('[data-notice]');
	const gone = 'Den Tresor „Arbeit“ gibt es auf dem Server nicht mehr.';
	await expect(notice).toContainText(gone);
	await row(one, 'Plan').click();
	await button(detail(one), 'Lösen').click();
	const warning = view(one).getByText(gone);
	await expect(warning).toHaveCount(0);
	await option(view(one), 'Tresor', 'Server').check({ force: true });
	await expect(warning).toHaveCount(0);
	await option(view(one), 'Tresor', 'Dieses Gerät').check({ force: true });
	await expect(warning).toBeVisible();
	await button(one, 'Auswahl übernehmen').click();
	await expect(row(one, 'Plan')).toBeVisible();
	await expect(one.getByText('Alle Fassungen sind geklärt')).toHaveCount(0);
	await expect(notice).toContainText(gone);

	const popup = await openPopup(devices[0].context, devices[0].extensionId);
	await expect(popup.locator('[data-notice]')).toContainText(gone);
	await expect(
		button(popup.locator('[data-notice]'), 'Vollseite öffnen')
	).toBeVisible();
	await popup.close();

	// As it says
	await moveTo(one, 'Plan', 'Zuhause');
	await sent(one);
	await expect(notice).toHaveCount(0);
	await expect(vaultOf(one, 'Arbeit')).toHaveCount(0);
	await expect(row(one, 'Plan')).toBeVisible();
});

test('a deleted vault which a backup brings back reaches the others', async () => {
	await account.add([bookmark('Plan')]);
	const one = await connected();
	await newVault(one, 'Arbeit');
	await moveTo(one, 'Plan', 'Arbeit');
	const two = await connected();
	await sent(one);
	await askForSync(two);
	await expect(vaultOf(two, 'Arbeit')).toBeVisible();

	await button(one, 'Import und Export').click();
	await button(one, 'Backup erstellen').click();
	const dialog = one.getByRole('dialog');
	await dialog.getByLabel('Passwort für das Backup').fill('staple battery');
	const repeat = dialog.getByLabel('Wiederholen', { exact: true });
	await repeat.fill('staple battery');
	const [download] = await Promise.all([
		one.waitForEvent('download'),
		repeat.press('Enter'),
	]);
	// eslint-disable-next-line security/detect-non-literal-fs-filename -- the path of the download
	const buffer = await readFile(await download.path());
	await openDelete(one, 'Arbeit');
	await deleteVault(one, 'Arbeit');
	await sent(one);
	await askForSync(two);
	await expect(vaultOf(two, 'Arbeit')).toHaveCount(0);

	const restore = async () => {
		await button(one, 'Import und Export').click();
		await one.locator('input[type=file]').setInputFiles({
			name: 'backup.json',
			mimeType: 'application/json',
			buffer,
		});
		const password = dialog.getByLabel('Passwort des Backups');
		await password.fill('staple battery');
		await password.press('Enter');
	};
	await restore();
	await expect(one.getByText('Backup eingespielt')).toBeVisible();
	await sent(one);
	await askForSync(two);
	await expect(vaultOf(two, 'Arbeit')).toHaveCount(1);
	await expect(row(two, 'Plan')).toHaveCount(1);
	await expect(one.locator('[data-notice]')).toHaveCount(0);

	await restore();
	await expect(dialog).toContainText('Dieses Backup ändert hier nichts.');
});

test('tells that a deleted vault is back, to keep or to delete', async () => {
	test.slow();
	const one = await connected();
	await newVault(one, 'Arbeit');
	await sent(one);
	const two = await connected();
	const notice = one.locator('[data-notice]');
	for (const [before, after] of [
		['Arbeit', 'Neu'],
		['Neu', 'Neuer'],
	]) {
		await openDelete(one, before);
		// It does not arrive before the change of the other one
		account.line.cutsAt = { path: /\/changes$/, count: 1 };
		await deleteVault(one, before);
		await expect
			.poll(() => account.line.cutsAt?.count, { timeout: 15_000 })
			.toBeLessThan(1);
		account.line.mend();
		await vaultOf(two, before).click();
		await button(two, 'Tresor-Aktionen').click();
		await button(two.getByRole('dialog'), 'Umbenennen').click();
		await two.getByRole('dialog').getByLabel('Name').fill(after);
		await two.keyboard.press('Enter');
		await expect(vaultOf(two, after)).toBeVisible();
		await sent(two);
		await askForSync(one);
		await expect(notice).toContainText(
			`Der Tresor „${after}“ ist wieder da.`
		);
		if (after === 'Neuer') break;
		await button(notice, 'Behalten').click();
		await expect(notice).toHaveCount(0);
		await expect(one.locator('h1')).toBeFocused();
		await expect(vaultOf(one, after)).toBeVisible();
	}
	await button(notice, 'Tresor löschen').click();
	await deleteVault(one, 'Neuer');
	await expect(notice).toHaveCount(0);
	await sent(one);
	await askForSync(two);
	await expect(vaultOf(two, 'Neuer')).toHaveCount(0);
});

// Changes the mark of the first record whose key fits
const setTheirs = (page: Page, prefix: string, not: string, theirs: object) =>
	page.evaluate(
		async ([start, other, change]) => {
			const all = new Map(
				Object.entries(await chrome.storage.local.get(null))
			);
			const name = [...all.keys()].find(
				(key) => key.startsWith(`srv:${start}`) && !key.endsWith(other)
			)!;
			const record = all.get(name) as object;
			await chrome.storage.local.set({
				[name.replace('srv:', 'srv:mark:')]: {
					revision: 1,
					base: start.includes('vault') ? record : null,
					theirs: { record: { ...record, ...change }, revision: 1 },
				},
				'srv:stamp': 'test',
			});
		},
		[prefix, not, theirs] as const
	);
// The next one tells what the server has made of the changes
async function synced(page: Page) {
	const syncedAt = () =>
		page.evaluate(async () => {
			const { 'srv:status': status } =
				await chrome.storage.local.get('srv:status');
			return (status as { syncedAt: number }).syncedAt;
		});
	const before = await syncedAt();
	await askForSync(page);
	await expect.poll(syncedAt).toBeGreaterThan(before);
}

test('goes on waiting for what cannot be shown, and says so after a sync', async () => {
	const { one } = await changedOnBoth(['Plan', 'Rest']);
	await button(one.locator('[data-notice]'), 'Lösen').click();
	await expect(view(one).getByText('Noch 2 offen')).toBeVisible();
	// Its other version lies in a vault which is not here
	const plan = await one.evaluate(async () =>
		Object.keys(await chrome.storage.local.get(null)).find((key) =>
			key.startsWith('srv:wl1:item:')
		)!
	);
	await setTheirs(one, 'wl1:item:', plan, { v: 'A'.repeat(22), d: 'other' });
	await expect(view(one).getByText('Noch 2 offen')).toHaveCount(0);
	await option(view(one), 'Titel', 'Server').check({ force: true });
	await option(view(one), 'Notiz', 'Server').check({ force: true });
	await button(one, 'Auswahl übernehmen').click();
	const title = (name: string) => one.getByRole('heading', { name });
	await expect(title('Noch nicht alles ist da')).toBeFocused();
	await expect(one.getByText('Alle Fassungen sind geklärt')).toHaveCount(0);
	await button(one, 'Jetzt abgleichen').click();
	await expect(
		title('Die Fassung vom Server lässt sich hier nicht öffnen')
	).toBeVisible();
	await button(view(one), 'Import und Export').click();
	await expect(button(one, 'Backup erstellen')).toBeVisible();
});

test('tells of a vault whose key on the server does not open here', async () => {
	const one = await connected();
	await newVault(one, 'Arbeit');
	await sent(one);
	await synced(one);
	await setTheirs(one, 'wl1:vault:', account.vaultId, { key: 'other' });
	const notice = one.locator('[data-notice]');
	await expect(notice).toContainText('„Arbeit“ gibt es in zwei Fassungen.');
	await button(notice, 'Lösen').click();
	await expect(
		one.getByRole('heading', {
			name: 'Die Fassung vom Server lässt sich hier nicht öffnen',
		})
	).toBeFocused();
	await expect(button(view(one), 'Import und Export')).toBeVisible();
});

test('does not say of everything that it does not open', async () => {
	await account.add([bookmark('Plan')]);
	const one = await connected();
	await newVault(one, 'Arbeit');
	await sent(one);
	await synced(one);
	await setTheirs(one, 'wl1:vault:', account.vaultId, { key: 'other' });
	// This one waits for its vault, which a sync could bring
	await setTheirs(one, 'wl1:item:', 'none', { v: 'A'.repeat(22) });
	await button(one.locator('[data-notice]'), 'Lösen').click();
	const title = (name: string) => one.getByRole('heading', { name });
	await expect(title('Noch nicht alles ist da')).toBeVisible();
	await button(one, 'Jetzt abgleichen').click();
	await expect(
		title('Die Fassung vom Server lässt sich hier nicht öffnen')
	).toBeVisible();
});

for (const isReadable of [true, false])
	test(`deletes a vault which another device has deleted, not what lies elsewhere: ${isReadable ? 'open' : 'unreadable'}`, async () => {
		await account.add([bookmark('Plan')]);
		const one = await connected();
		await newVault(one, 'Arbeit');
		await sent(one);
		const two = await connected();
		await openDelete(two, 'Arbeit');
		await deleteVault(two, 'Arbeit');
		await sent(two);
		account.line.cut();
		await moveTo(one, 'Plan', 'Arbeit');
		account.line.mend();
		await askForSync(one);
		const notice = one.locator('[data-notice]');
		await expect(notice).toContainText('gibt es auf dem Server nicht mehr');
		const name = isReadable ? 'Arbeit' : 'Unlesbarer Tresor';
		if (!isReadable)
			await one.evaluate(async (other) => {
				const all = Object.entries(
					await chrome.storage.local.get(null)
				);
				const [key, record] = all.find(
					([name]) =>
						name.startsWith('srv:wl1:vault:') &&
						!name.endsWith(other)
				)!;
				await chrome.storage.local.set({
					[key]: { ...(record as object), key: 'broken' },
					'srv:stamp': 'test',
				});
			}, account.vaultId);
		await expect(notice).toContainText(`„${name}“`);
		// Nothing can be moved out of one which does not open
		await expect(notice).toContainText(
			isReadable
				? 'Verschiebe, was du behalten willst'
				: 'Was nur darin lag, ist verloren.'
		);
		await button(notice, 'Tresor löschen').click();
		await expect(one.getByRole('alertdialog')).toContainText(
			'kommen in der Fassung von dort zurück'
		);
		await deleteVault(one, name);
		await expect(notice).toHaveCount(0);
		await expect(vaultOf(one, 'Arbeit')).toHaveCount(0);
		await expect(row(one, 'Plan')).toBeVisible();
		for (const page of [one, two]) await synced(page);
		for (const page of [one, two])
			await expect(row(page, 'Plan')).toBeVisible();
	});

test('says that a vault can be deleted once everything is on the server', async () => {
	const one = await connected();
	account.line.cut();
	await newVault(one, 'Arbeit');
	account.line.mend();
	// With the first one the account is full: the new one waits
	await account.addVaults(199);
	await openDelete(one, 'Arbeit');
	const dialog = one.getByRole('alertdialog');
	await dialog.getByRole('textbox').fill('Arbeit');
	await button(dialog, 'Endgültig löschen').click();
	await expect(dialog).toContainText(
		'Sobald sie dort sind, kannst du den Tresor löschen.'
	);
	expect(await pending(one)).toBe(1);
});

test('says that deleting a vault needs the server', async () => {
	const one = await connected();
	await newVault(one, 'Arbeit');
	await sent(one);
	await openDelete(one, 'Arbeit');
	const dialog = one.getByRole('alertdialog');
	await dialog.getByRole('textbox').fill('Arbeit');
	const needed = dialog.getByText(
		'Das geht nur mit Verbindung zu deinem Server.'
	);
	account.line.cut();
	await button(dialog, 'Endgültig löschen').click();
	await expect(needed).toBeVisible();
	account.line.mend();
	await button(dialog, 'Abbrechen').click();

	// Signed out, and nothing waits
	await one.evaluate(async () => {
		const name = 'srv:session';
		const { [name]: login } = await chrome.storage.local.get(name);
		await chrome.storage.local.set({
			[name]: { ...(login as object), token: null },
		});
	});
	expect(await pending(one)).toBe(0);
	await openDelete(one, 'Arbeit');
	await dialog.getByRole('textbox').fill('Arbeit');
	await button(dialog, 'Endgültig löschen').click();
	await expect(needed).toBeVisible();
	await button(dialog, 'Abbrechen').click();
	await expect(vaultOf(one, 'Arbeit')).toBeVisible();
});

test('asks to look again at a vault which has changed meanwhile', async () => {
	await account.add([bookmark('Plan')]);
	const one = await connected();
	await newVault(one, 'Arbeit');
	await sent(one);
	const two = await connected();
	await openDelete(one, 'Arbeit');
	await moveTo(two, 'Plan', 'Arbeit');
	await sent(two);
	const dialog = one.getByRole('alertdialog');
	await dialog.getByRole('textbox').fill('Arbeit');
	await button(dialog, 'Endgültig löschen').click();
	await expect(dialog).toContainText(
		'Der Inhalt des Tresors hat sich inzwischen geändert.'
	);
	await expect(dialog).toContainText('mit einem Eintrag');
	await deleteVault(one, 'Arbeit');
	await expect(vaultOf(one, 'Arbeit')).toHaveCount(0);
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
	// The settings change over, and the dialog goes, before the old records do
	await expect.poll(copy).toEqual({});
	expect(await page.evaluate(() => chrome.storage.sync.get(null))).toEqual(
		before
	);
	await page.goto(page.url().replace(/#.*/, ''));
	await expect(row(page, 'Dort')).toBeVisible();
});
