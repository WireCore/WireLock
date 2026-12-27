import { expect, test, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchExtension, openApp } from './helpers';
import { ServerAccount, ServerOrg } from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

// Three browsers
test.describe.configure({ mode: 'default' });

type Device = { context: { close(): Promise<void> }; userDataDir: string };
let devices: Device[];
let people: ServerAccount[];

test.beforeEach(async () => {
	devices = [];
	people = [];
	for (let n = 0; n < 3; n++) people.push(await ServerAccount.create());
});
test.afterEach(async () => {
	for (const { context, userDataDir } of devices) {
		await context.close();
		await rm(userDataDir, { recursive: true, force: true });
	}
	for (const { line } of people) line.close();
});

// The browser of this person, unlocked
async function open(person: ServerAccount): Promise<Page> {
	const userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const { context, extensionId } = await launchExtension(
		...([userDataDir, 'de-DE', true] as const)
	);
	devices.push({ context, userDataDir });
	const page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1440, height: 900 });
	await person.connect(page);
	return page;
}

// As it comes by itself every few minutes
const askForSync = (page: Page) =>
	page.evaluate(() =>
		chrome.runtime
			.sendMessage({ type: 'startSync', force: true })
			.catch(() => {})
	);
const vault = (page: Page, name: string) =>
	page
		.getByRole('navigation')
		.getByRole('button', { name })
		.or(page.locator('[data-vault]').filter({ hasText: name }))
		.first();
const row = (page: Page, title: string) =>
	page
		.getByRole('region', { name: 'Liste' })
		.locator('li button[data-row]')
		.filter({ has: page.getByText(title, { exact: true }) });

test('shows shared vaults without a click, also of a team', async () => {
	const [ann, bob, cem] = people;
	const org = await ServerOrg.create(ann);
	await org.add(bob);
	await org.add(cem);
	const keys = async () =>
		(await org.members()).filter(({ key }) => key).length;

	// Unlocking is all it takes
	const one = await open(ann);
	const two = await open(bob);
	const three = await open(cem);
	await expect.poll(keys, { timeout: 15_000 }).toBe(3);
	const holds = async () => (await ann.org(org.id)).orgKey?.own ?? null;
	await expect.poll(holds, { timeout: 15_000 }).not.toBeNull();

	await org.share('Gemeinsam', 'Für Bob', bob);
	await askForSync(two);
	await expect(vault(two, 'Gemeinsam')).toBeVisible();
	await expect(row(two, 'Für Bob')).toBeVisible();
	await askForSync(three);

	// Bob gets the key of the team from the owner
	const team = await org.addTeam('Technik');
	await org.addToTeam(team.id, bob);
	await org.share('Vom Team', 'Fürs Team', team);
	await askForSync(one);
	const has = async (person: ServerAccount) =>
		!!(await person.org(org.id)).teams?.[0]?.own;
	await expect.poll(() => has(bob), { timeout: 15_000 }).toBe(true);
	await askForSync(two);
	await expect(row(two, 'Fürs Team')).toBeVisible();

	// Nobody but Bob is there now, who is no admin
	await devices.shift()!.context.close();
	await two.reload();
	await org.addToTeam(team.id, cem);
	await askForSync(three);
	await expect.poll(() => has(cem)).toBe(false);
	await askForSync(two);
	await expect.poll(() => has(cem), { timeout: 15_000 }).toBe(true);
	await askForSync(three);
	await expect(row(three, 'Fürs Team')).toBeVisible();
	await expect(row(three, 'Für Bob')).toBeHidden();

	// Nowhere to choose where something is written, and no copy for a merge. The one
	// own vault stays.
	const nav = three.getByRole('navigation');
	await three
		.getByRole('button', { name: 'Neu', exact: true })
		.first()
		.click();
	await expect(three.getByLabel('Ordner', { exact: true })).toBeVisible();
	await expect(three.getByLabel('Tresor', { exact: true })).toHaveCount(0);
	await three.keyboard.press('Escape');
	await three.locator('[data-vault]').first().click();
	await three.getByRole('button', { name: 'Tresor-Aktionen' }).click();
	const actions = three.getByRole('dialog');
	await expect(
		actions.getByRole('button', { name: 'Umbenennen' })
	).toBeVisible();
	await expect(
		actions.getByRole('button', { name: 'Tresor löschen' })
	).toHaveCount(0);
	await three.keyboard.press('Escape');
	await nav.getByRole('button', { name: 'Einstellungen' }).click();
	await expect(
		three
			.getByLabel('Standardordner beim Speichern', { exact: true })
			.locator('option')
	).toHaveText(['Ohne Ordner']);
	await nav.getByRole('button', { name: /^Alle/ }).click();

	// Only for reading, and gone with the lock
	await row(three, 'Fürs Team').click();
	const detail = three.getByRole('complementary', { name: 'Eintrag' });
	await detail.getByRole('button', { name: 'Bearbeiten' }).click();
	await detail.getByLabel('Titel', { exact: true }).fill('Anders');
	await detail.getByRole('button', { name: 'Speichern' }).click();
	await expect(
		detail.getByText('In einem geteilten Tresor kannst du hier nur lesen.')
	).toBeVisible();
	await three.getByRole('button', { name: 'Sperren' }).click();
	await expect(three.getByText('Fürs Team')).toHaveCount(0);

	// Once all is done, a sync is one request
	const { paths } = bob.line;
	await askForSync(two);
	await expect
		.poll(async () => {
			paths.length = 0;
			await askForSync(two);
			await two.waitForTimeout(1_000);
			return paths;
		})
		.toEqual(['/api/v1/sync']);
});
