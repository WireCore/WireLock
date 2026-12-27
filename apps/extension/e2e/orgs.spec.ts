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

// All three with a key, and the org too
async function begin(): Promise<{ org: ServerOrg; pages: Page[] }> {
	const org = await ServerOrg.create(people[0]);
	for (const person of people.slice(1)) await org.add(person);
	const pages: Page[] = [];
	for (const person of people) pages.push(await open(person));
	const hasKeys = async () =>
		(await org.members()).filter(({ key }) => key).length === 3 &&
		!!(await people[0].org(org.id)).orgKey?.own;
	await expect.poll(hasKeys, { timeout: 15_000 }).toBe(true);
	return { org, pages };
}
const versionOf = async (person: ServerAccount, id: string) => {
	const { accountId } = person;
	const known = { accountId, keys: 0, vaults: {} };
	const { vaults } = await person.api().sync(known);
	const { shared } = vaults.find((one) => one.id === id)!;
	return [shared!.version, shared!.stale];
};
const report = (page: Page) =>
	page.evaluate(async () => {
		const name = 'srv:orgReport';
		const { [name]: found } = await chrome.storage.local.get(name);
		const { warnings, stale } = found as Record<string, unknown[]>;
		return [...warnings, ...stale];
	});

test('renews a vault after somebody has left, while another one writes', async () => {
	const [ann, bob, cem] = people;
	const { org, pages } = await begin();
	const [one, two, three] = pages;
	const id = await org.share('Gemeinsam', 'Erste', bob, 'write');
	await org.grant(id, cem);
	for (const page of pages) {
		await askForSync(page);
		await expect(row(page, 'Erste')).toBeVisible();
	}

	// She has seen Bob's key already, as he got that of a team
	const team = await org.addTeam('Technik');
	await org.addToTeam(team.id, bob);
	await askForSync(one);
	const has = async () => !!(await bob.org(org.id)).teams?.[0]?.own;
	await expect.poll(has, { timeout: 15_000 }).toBe(true);

	// What Ann was told is not true any more when she sends the new key
	const release = ann.line.hold(/vaults\/.*\/renew$/);
	await org.remove(cem);
	await askForSync(one);
	const asked = () =>
		ann.line.paths.filter((path) => path.endsWith('/renew')).length;
	await expect.poll(asked, { timeout: 15_000 }).toBe(1);
	await org.write(bob, id, 'Zweite');
	release();
	await expect
		.poll(() => versionOf(ann, id), { timeout: 15_000 })
		.toEqual([2, false]);
	// Both times the question and the key
	expect(asked()).toBe(4);

	await org.write(bob, id, 'Dritte');
	for (const page of [one, two]) {
		await askForSync(page);
		for (const title of ['Erste', 'Zweite', 'Dritte'])
			await expect(row(page, title)).toBeVisible();
		await expect.poll(() => report(page)).toEqual([]);
	}
	await askForSync(three);
	await expect(row(three, 'Erste')).toBeHidden();
});

test('takes the renewed keys of others without a click', async () => {
	const [ann, bob] = people;
	const { org, pages } = await begin();
	const [one, two, three] = pages;
	const id = await org.share('Gemeinsam', 'Erste', bob, 'write');
	const team = await org.addTeam('Technik');
	await org.addToTeam(team.id, bob);
	await org.share('Vom Team', 'Fürs Team', team);
	for (const page of [one, two]) {
		await askForSync(page);
		await expect(row(page, 'Erste')).toBeVisible();
	}
	await askForSync(two);
	await expect(row(two, 'Fürs Team')).toBeVisible();
	await org.markKey(bob);
	await askForSync(two);
	const keyId = async () => (await bob.org(org.id)).key?.keyId;
	await expect.poll(keyId, { timeout: 15_000 }).toBe(2);
	// Ann seals the next vault key to it, so she has taken it
	await askForSync(one);
	await expect
		.poll(() => versionOf(ann, id), { timeout: 15_000 })
		.toEqual([2, false]);
	await org.write(bob, id, 'Zweite');
	for (const page of [one, two]) {
		await askForSync(page);
		await expect(row(page, 'Zweite')).toBeVisible();
		await expect.poll(() => report(page)).toEqual([]);
	}

	// With the key of the owner go those of the org and the team
	await org.markKey(ann);
	await askForSync(one);
	const keys = async () => {
		const { key, orgKey, teams } = await ann.org(org.id);
		return [key!, orgKey!, teams![0].key!].map((one) => [
			...[one.keyId > 1, one.stale],
		]);
	};
	await expect
		.poll(keys, { timeout: 20_000 })
		.toEqual(Array(3).fill([true, false]));
	await expect
		.poll(async () => (await versionOf(ann, id))[1], { timeout: 15_000 })
		.toBe(false);
	await org.write(ann, id, 'Dritte');
	for (const page of [one, two, three]) {
		await askForSync(page);
		if (page !== three)
			for (const title of ['Dritte', 'Fürs Team'])
				await expect(row(page, title)).toBeVisible();
		await expect.poll(() => report(page), { timeout: 15_000 }).toEqual([]);
	}
});

test('says which vault waits for a new key, and why', async () => {
	const [, bob, cem] = people;
	const { org, pages } = await begin();
	const [one] = pages;
	const id = await org.share('Gemeinsam', 'Erste', bob, 'write');
	await org.grant(id, cem);
	await org.write(bob, id, 'Kaputt', true);
	await org.dropProof(id, bob);
	const team = await org.addTeam('Technik');
	const other = await org.share('Vom Team', 'Zweite', team);
	await org.grant(other, cem);
	await org.dropProof(other, team);
	await org.remove(cem);
	await askForSync(one);
	await vault(one, 'Gemeinsam').click();
	const hint = one
		.getByRole('region', { name: 'Liste' })
		.getByRole('status')
		.or(one.getByRole('alert'))
		.filter({ hasText: '„Gemeinsam“ braucht einen neuen Schlüssel' });
	// Nobody has compared Bob's key, nor is there a proof
	const again = one.getByRole('button', { name: 'Jetzt erneuern' });
	await expect(hint).toContainText('Zuerst muss jemand bestätigen');
	await expect(again).toBeHidden();
	expect(await versionOf(people[0], id)).toEqual([1, true]);
	await org.confirm(bob);
	await askForSync(one);
	await expect(hint).toContainText('Ein Eintrag lässt sich nicht öffnen.');
	const { paths } = people[0].line;
	paths.length = 0;
	await again.focus();
	await one.keyboard.press('Enter');
	await expect
		.poll(() => paths.filter((path) => path.endsWith(`${id}/renew`)).length)
		.toBe(1);
	await expect(hint).toBeVisible();
	// The button was gone for a moment, but the focus does not go to nowhere
	const hasFocus = () =>
		one.evaluate(() => document.activeElement !== document.body);
	await expect.poll(hasFocus).toBe(true);
	await again.focus();
	await one.evaluate(async () => {
		const name = 'srv:orgReport';
		const { [name]: found } = await chrome.storage.local.get(name);
		await chrome.storage.local.set({
			[name]: { ...(found as object), stale: [] },
		});
	});
	await expect(hint).toBeHidden();
	await expect(one.locator('h1')).toBeFocused();
	await askForSync(one);
	await vault(one, 'Vom Team').click();
	await expect(
		one.getByText('Zugriff auf den Tresor hat: Technik.')
	).toBeVisible();
});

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
