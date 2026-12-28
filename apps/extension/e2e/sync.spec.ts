import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PASSWORD, launchExtension, openApp } from './helpers';
import { ServerAccount, endToken } from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

// Two browsers each: one test after the other
test.describe.configure({ mode: 'default' });

type Device = Awaited<ReturnType<typeof startDevice>>;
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

async function startDevice() {
	const userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const { context, extensionId } = await launchExtension(
		userDataDir,
		'de-DE',
		true
	);
	const page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1440, height: 900 });
	return { userDataDir, context, extensionId, page };
}

// A browser with the open vault of the account
async function connected(): Promise<Page> {
	const device = await startDevice();
	devices.push(device);
	await account.connect(device.page);
	return device.page;
}

const button = (root: Page | Locator, name: string) =>
	root.getByRole('button', { name, exact: true });
const field = (root: Page | Locator, label: string) =>
	root.getByLabel(label, { exact: true });
const row = (page: Page, title: string) =>
	page
		.getByRole('region', { name: 'Liste' })
		.locator('li button[data-row]')
		.filter({ has: page.getByText(title, { exact: true }) });
const dialog = (page: Page) =>
	page.getByRole('dialog').or(page.getByRole('alertdialog'));

async function addBookmark(page: Page, title: string) {
	await button(page, 'Neu').click();
	await field(dialog(page), 'Titel').fill(title);
	await field(dialog(page), 'Adresse').fill('https://example.com/');
	await button(dialog(page), 'Speichern').click();
	await expect(dialog(page)).toBeHidden();
	await expect(row(page, title)).toBeVisible();
}

const detail = (page: Page) =>
	page.getByRole('complementary', { name: 'Eintrag' });

async function change(page: Page, title: string, label: string, to: string) {
	await row(page, title).click();
	await button(detail(page), 'Bearbeiten').click();
	await field(detail(page), label).fill(to);
	await button(detail(page), 'Speichern').click();
	await expect(button(detail(page), 'Bearbeiten')).toBeVisible();
}

// As every page does when it opens or is online again
const askForSync = (page: Page) =>
	page.evaluate(() =>
		chrome.runtime
			.sendMessage({ type: 'startSync', force: true })
			.catch(() => {})
	);

const stored = (page: Page, key: string) =>
	page.evaluate(
		async (name) =>
			Object.values(await chrome.storage.local.get(name)).at(0) as
				Record<string, unknown> | undefined,
		key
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

test('brings a change to another browser, and keeps an open form', async () => {
	const one = await connected();
	await addBookmark(one, 'From one');
	expect(await pending(one)).toBe(1);
	// By itself
	await sent(one);

	const two = await connected();
	await expect(row(two, 'From one')).toBeVisible();
	await change(two, 'From one', 'Titel', 'From two');
	await sent(two);

	await button(one, 'Neu').click();
	await field(dialog(one), 'Titel').fill('Half written');
	await askForSync(one);
	// Behind the dialog, which hides it from `getByRole`
	await expect(one.locator('button[data-row]')).toContainText('From two');
	await expect(field(dialog(one), 'Titel')).toHaveValue('Half written');
});

test('an open form does not undo a change of another browser', async () => {
	const one = await connected();
	await addBookmark(one, 'Shared');
	await sent(one);
	const two = await connected();
	await row(one, 'Shared').click();
	await button(detail(one), 'Bearbeiten').click();
	await field(detail(one), 'Titel').fill('Fixed');

	const entries = (page: Page) =>
		page.evaluate(async () =>
			JSON.stringify(
				Object.entries(await chrome.storage.local.get(null)).filter(
					([key]) => key.startsWith('srv:wl1:item:')
				)
			)
		);
	const before = await entries(one);
	await change(two, 'Shared', 'Notiz', 'A long note');
	await sent(two);
	await askForSync(one);
	await expect.poll(() => entries(one)).not.toBe(before);
	await button(detail(one), 'Speichern').click();
	await expect(row(one, 'Fixed')).toBeVisible();
	await sent(one);
	await askForSync(two);

	await expect(row(two, 'Fixed')).toBeVisible();
	await expect(detail(two).getByText('A long note')).toBeVisible();
});

test('sends offline changes later, and merges them', async () => {
	await account.add([
		{
			type: 'bookmark',
			title: 'Both',
			url: 'https://example.com/',
			parentId: null,
			createdAt: 1,
		},
	]);
	const one = await connected();
	const two = await connected();
	await expect(row(one, 'Both')).toBeVisible();
	await expect(row(two, 'Both')).toBeVisible();

	account.line.cut();
	await addBookmark(one, 'Offline');
	await change(one, 'Both', 'Titel', 'Renamed');
	await expect
		.poll(async () => (await stored(one, 'srv:status'))?.offlineSince)
		.toEqual(expect.any(Number));
	// Locking and opening needs no server
	await button(one, 'Sperren').click();
	await field(one, 'Master-Passwort').fill(PASSWORD);
	await button(one, 'Entsperren').click();
	await expect(row(one, 'Offline')).toBeVisible();
	expect(await pending(one)).toBe(2);

	// Meanwhile the other one changes it too, but not the title
	account.line.mend();
	await change(two, 'Both', 'Adresse', 'https://example.org/');
	await sent(two);

	await askForSync(one);
	await sent(one);
	await row(one, 'Renamed').click();
	await expect(detail(one).getByText('example.org').first()).toBeVisible();
	await askForSync(two);
	await expect(row(two, 'Renamed')).toBeVisible();
	await expect(row(two, 'Offline')).toBeVisible();
	await expect(row(two, 'Both')).toHaveCount(0);
});

test('goes on after the browser has ended the background', async () => {
	const page = await connected();
	const { context } = devices[0];
	const session = await context.newCDPSession(page);
	await session.send('ServiceWorker.enable');
	const running = () =>
		page.evaluate(async () => {
			const contextTypes = ['BACKGROUND' as const];
			return (await chrome.runtime.getContexts({ contextTypes })).length;
		});
	const stop = async () => {
		expect(await running()).toBe(1);
		// Not by looking for it again and again: the next event wakes it at once
		const ended = new Promise<void>((resolve) =>
			session.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
				if (versions.some((v) => v.runningStatus === 'stopped'))
					resolve();
			})
		);
		await session.send('ServiceWorker.stopAllWorkers');
		await ended;
	};

	await stop();
	await addBookmark(page, 'Woken');
	await sent(page);

	// In the middle: what is not sent stays in the queue
	account.line.cut();
	await addBookmark(page, 'Kept');
	await stop();
	account.line.mend();
	expect(await pending(page)).toBe(1);
	await askForSync(page);
	await sent(page);
	expect(await page.evaluate(() => chrome.alarms.get('sync'))).toMatchObject({
		periodInMinutes: 5,
	});
});

test('keeps everything when the login has ended', async () => {
	const page = await connected();
	await addBookmark(page, 'First');
	await sent(page);
	const token = async () => (await stored(page, 'srv:session'))?.token;
	await endToken(account.line.origin, (await token()) as string);
	await addBookmark(page, 'Second');
	await expect.poll(token, { timeout: 15_000 }).toBeNull();

	await page.reload();
	await expect(row(page, 'First')).toBeVisible();
	await expect(row(page, 'Second')).toBeVisible();
	expect(await pending(page)).toBe(1);
	await expect(page.getByText('Bitte neu anmelden').last()).toBeVisible();

	await account.useToken(page, await account.signIn());
	await askForSync(page);
	await sent(page);
});

test('changes the master password for every browser', async () => {
	const one = await connected();
	const two = await connected();
	await one.goto(one.url().replace(/#.*|$/, '#settings'));
	await button(one, 'Master-Passwort ändern').click();
	await field(dialog(one), 'Bisheriges Master-Passwort').fill(PASSWORD);
	await field(dialog(one), 'Neues Master-Passwort').fill('battery staple 2');
	await field(dialog(one), 'Wiederholen').fill('battery staple 2');
	await button(dialog(one), 'Ändern').click();
	await expect(dialog(one)).toBeHidden();

	await askForSync(two);
	await expect
		.poll(async () =>
			stored(two, `srv:rev:wl1:account:${account.accountId}`)
		)
		.toEqual(await stored(one, `srv:rev:wl1:account:${account.accountId}`));
	await button(two, 'Sperren').click();
	await field(two, 'Master-Passwort').fill('battery staple 2');
	await button(two, 'Entsperren').click();
	await expect(button(two, 'Sperren')).toBeVisible();
});
