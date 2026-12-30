import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	alertOf,
	launchExtension,
	nestedAlerts,
	openApp,
	openPopup,
	passEnded,
} from './helpers';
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
const pendingOf = (page: Page) =>
	page.evaluate(
		async () =>
			Object.entries(await chrome.storage.local.get(null)).filter(
				([key, mark]) => key.startsWith('srv:mark:') && mark !== null
			).length
	);
const rightOf = (page: Page, id: string) =>
	page.evaluate(async (name) => {
		const { [name]: found } = await chrome.storage.local.get(name);
		return (found as { right?: string } | undefined)?.right;
	}, `srv:wl1:vault:${id}`);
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
	await passEnded(one);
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

// Ann owns the org, and Bob has the right to its vault with one note
async function pair(right: 'read' | 'write') {
	const [ann, bob] = people;
	const org = await ServerOrg.create(ann);
	await org.add(bob);
	const one = await open(ann);
	const two = await open(bob);
	const hasKeys = async () =>
		(await org.members()).filter(({ key }) => key).length === 2 &&
		!!(await ann.org(org.id)).orgKey?.own;
	await expect.poll(hasKeys, { timeout: 15_000 }).toBe(true);
	const id = await org.share('Gemeinsam', 'Erste', bob, right);
	for (const page of [one, two]) {
		await askForSync(page);
		await expect(row(page, 'Erste')).toBeVisible();
	}
	return { ann, bob, org, id, one, two };
}
const detailOf = (page: Page) =>
	page.getByRole('complementary', { name: 'Eintrag' });
const dialogOf = (page: Page) => page.getByRole('dialog');
const button = (within: Page | Locator, name: string | RegExp) =>
	within.getByRole('button', { name, exact: typeof name === 'string' });
const field = (within: Page | Locator, name: string) =>
	within.getByLabel(name, { exact: true });
const popupOf = (page: Page) =>
	openPopup(page.context(), new URL(page.url()).host);

test('two people write in a shared vault', async () => {
	const { one, two } = await pair('write');
	await vault(two, 'Gemeinsam').click();
	await two.locator('[data-new]').click();
	const form = dialogOf(two);
	await expect(field(form, 'Tresor')).toHaveValue(/.+/);
	await field(form, 'Titel').fill('Von Bob');
	await field(form, 'Adresse').fill('https://example.com/bob');
	await two.keyboard.press('Enter');
	await expect(row(two, 'Von Bob')).toBeVisible();

	await askForSync(two);
	await expect(async () => {
		await askForSync(one);
		await expect(row(one, 'Von Bob')).toBeVisible({ timeout: 1_000 });
	}).toPass();
	await row(one, 'Von Bob').click();
	await button(detailOf(one), 'Bearbeiten').click();
	await field(detailOf(one), 'Titel').fill('Von beiden');
	await button(detailOf(one), 'Speichern').click();
	await expect(row(one, 'Von beiden')).toBeVisible();
	await askForSync(one);
	await expect(async () => {
		await askForSync(two);
		await expect(row(two, 'Von beiden')).toBeVisible({ timeout: 1_000 });
	}).toPass();

	// Bob may put it into the trash and take it back, but not delete it for good
	await row(two, 'Von beiden').click();
	await button(detailOf(two), 'Löschen').click();
	await expect(row(two, 'Von beiden')).toBeHidden();
	await two
		.getByRole('navigation')
		.getByRole('button', { name: /^Papierkorb/ })
		.click();
	const trash = two.getByRole('region', { name: 'Papierkorb' });
	await expect(trash.getByText('Von beiden')).toBeVisible();
	await expect(button(trash, 'Papierkorb leeren')).toHaveCount(0);
	await expect(button(trash, '„Von beiden“ endgültig löschen')).toHaveCount(
		0
	);
	await trash.locator('[data-restore]').click();
	await expect(trash.getByText('Der Papierkorb ist leer.')).toBeVisible();
});

test('offers nothing but reading in a vault which is only for that', async () => {
	const { id, one, two, org, bob } = await pair('read');
	// Where a new entry goes instead, though there is no choice
	await vault(two, 'Gemeinsam').click();
	await two.locator('[data-new]').click();
	const target = field(dialogOf(two), 'Tresor');
	await expect(target).toBeInViewport();
	await expect(target.locator('option')).toHaveText(['Privat']);
	await two.keyboard.press('Escape');

	const other = await org.share('Zum Schreiben', 'Dort', bob, 'write');
	expect(other).not.toBe(id);
	await askForSync(two);
	await vault(two, 'Zum Schreiben').click();
	const list = two.getByRole('region', { name: 'Liste' });
	await expect(list.locator('[draggable="true"]')).toHaveCount(1);
	await vault(two, 'Gemeinsam').click();
	await expect(list.getByText('Du kannst hier nur lesen')).toBeVisible();
	// Only who has access can be looked at
	await button(list, 'Tresor-Aktionen').click();
	await expect(button(dialogOf(two), 'Freigaben ansehen')).toBeVisible();
	for (const name of ['Umbenennen', 'Tresor löschen'])
		await expect(button(dialogOf(two), name)).toHaveCount(0);
	await two.keyboard.press('Escape');
	await expect(row(two, 'Erste')).toHaveAttribute('data-row', /.+/);
	const draggable = list.locator('[draggable="true"]');
	await expect(draggable).toHaveCount(0);
	await row(two, 'Erste').click();
	for (const name of ['Bearbeiten', 'Verschieben', 'Löschen'])
		await expect(button(detailOf(two), name)).toHaveCount(0);

	// It is no choice, neither for an entry nor as the standard folder
	await two.locator('[data-new]').click();
	const choices = field(dialogOf(two), 'Tresor').locator('option');
	await expect(choices).toHaveCount(2);
	await expect(choices.filter({ hasText: 'Gemeinsam' })).toHaveCount(0);
	await two.keyboard.press('Escape');
	await two
		.getByRole('navigation')
		.getByRole('button', { name: 'Einstellungen' })
		.click();
	const standard = field(two, 'Standardordner beim Speichern');
	await expect(standard.locator('option')).toHaveCount(2);
	await standard.selectOption({ label: 'Zum Schreiben / Ohne Ordner' });

	const popup = await popupOf(two);
	// Where tabs go: into the standard vault, saying who gets to read them
	await button(popup, 'Tabs speichern').click();
	const goal = field(popup, 'Tresor');
	await expect(goal.locator('option')).toHaveCount(2);
	await expect(goal.locator('option:checked')).toHaveText('Zum Schreiben');
	const reach = popup.getByText(
		'Alle mit Zugriff auf „Zum Schreiben“ können danach diesen Ordner mit seinen Tabs öffnen.'
	);
	await expect(reach).toBeVisible();
	await expect(alertOf(popup)).toHaveCount(1);
	await expect(nestedAlerts(popup)).toHaveCount(0);
	await goal.selectOption({ index: 0 });
	await expect(reach).toHaveCount(0);
	await button(popup, 'Abbrechen').click();
	await popup.getByText('Gemeinsam').first().click();
	await expect(popup.getByText('Du kannst hier nur lesen')).toBeVisible();
	await expect(button(popup, 'Neuer Ordner')).toHaveCount(0);
	await popup.locator('[data-row]').filter({ hasText: 'Erste' }).click();
	await expect(popup.getByRole('heading', { name: 'Erste' })).toBeVisible();
	await expect(button(popup, 'Zurück')).toBeFocused();
	for (const name of ['Speichern', 'Löschen'])
		await expect(button(popup, name)).toHaveCount(0);

	// The standard folder is only for reading now: nothing is saved unasked
	await org.setRight(other, bob, 'read');
	await askForSync(two);
	await expect(
		two.getByText('Im Tresor deines Standardordners kannst du nicht mehr')
	).toBeVisible();
	const page = { title: 'Seite', url: 'https://example.com/seite' };
	const [worker] = two.context().serviceWorkers();
	await worker.evaluate((tab) => {
		chrome.action.openPopup = () => Promise.resolve();
		(
			chrome.contextMenus.onClicked as unknown as {
				dispatch(info: object, tab: object): void;
			}
		).dispatch({ menuItemId: 'save-default' }, tab);
	}, page);
	const saving = await popupOf(two);
	await expect(
		saving.getByText(
			'Im Tresor deines Standardordners kannst du nicht mehr'
		)
	).toBeVisible();
	await expect(field(saving, 'Titel')).toHaveValue('Seite');
	await expect(field(saving, 'Tresor').locator('option')).toHaveText([
		'Privat',
	]);
	await button(saving, 'Speichern').click();
	await expect(row(two, 'Seite')).toBeHidden();
	await two.getByRole('navigation').locator('[data-vault]').first().click();
	await expect(row(two, 'Seite')).toBeVisible();
	// Nor do tabs go elsewhere without a word
	await button(saving, 'Tabs speichern').click();
	await expect(field(saving, 'Tresor')).toHaveCount(0);
	await expect(
		saving.getByText('Dein neuer Ordner kommt in „Privat“.')
	).toBeVisible();

	// Nothing to take back either from what others threw away
	await row(one, 'Erste').click();
	await button(detailOf(one), 'Löschen').click();
	await askForSync(one);
	await two
		.getByRole('navigation')
		.getByRole('button', { name: /^Papierkorb/ })
		.click();
	const trash = two.getByRole('region', { name: 'Papierkorb' });
	await expect(async () => {
		await askForSync(two);
		await expect(trash.getByText('Erste')).toBeVisible({ timeout: 1_000 });
	}).toPass();
	await expect(trash.locator('li button')).toHaveCount(0);
	await expect(button(trash, 'Papierkorb leeren')).toHaveCount(0);
});

test('moves a folder into the team and back, after a question', async () => {
	const { one, two } = await pair('write');
	const nav = one.getByRole('navigation');
	await button(nav, 'Ordner anlegen').click();
	await field(dialogOf(one), 'Name').fill('Reise');
	await button(dialogOf(one), 'Ordner anlegen').click();
	await nav.locator('[data-folder]').filter({ hasText: 'Reise' }).click();
	for (const title of ['Zug', 'Hotel']) {
		await one.locator('[data-new]').click();
		await field(dialogOf(one), 'Titel').fill(title);
		await field(dialogOf(one), 'Adresse').fill(`https://${title}.example`);
		await one.keyboard.press('Enter');
		// It takes the focus, which the next key would otherwise lose
		await expect(row(one, title)).toBeFocused();
	}

	// By keyboard, as dragging is not for everybody
	await button(one, 'Ordner-Aktionen').focus();
	await one.keyboard.press('Enter');
	await button(
		dialogOf(one),
		'In anderen Tresor oder Ordner verschieben'
	).press('Enter');
	const dialog = dialogOf(one);
	const places = field(dialog, 'Tresor');
	await expect(places).toBeFocused();
	await expect(dialog.getByText('Andere Personen')).toHaveCount(0);
	await places.selectOption({ label: 'Gemeinsam' });
	await expect(
		dialog.getByText('Andere Personen bekommen Zugriff')
	).toBeVisible();
	await expect(nestedAlerts(one)).toHaveCount(0);
	await expect(dialog).toContainText(
		'Alle mit Zugriff auf „Gemeinsam“ können danach 2 Einträge lesen'
	);
	await button(dialog, 'Verschieben').press('Enter');
	await expect(dialog).toBeHidden();
	await expect(async () => {
		await askForSync(two);
		await expect(row(two, 'Zug')).toBeVisible({ timeout: 1_000 });
	}).toPass();
	// One of each, and the folder too
	await expect(row(one, 'Zug')).toHaveCount(1);
	const folder = (page: Page) =>
		page.locator('[data-folder]').filter({ hasText: 'Reise' });
	await expect(folder(one)).toHaveCount(1);
	await expect(folder(two)).toHaveCount(1);

	// Bob may not take it away from the others
	await folder(two).click();
	await button(two, 'Ordner-Aktionen').click();
	await dialogOf(two)
		.getByRole('button', { name: /erschieben/ })
		.click();
	await expect(field(dialogOf(two), 'Ordner')).toBeVisible();
	await expect(field(dialogOf(two), 'Tresor')).toHaveCount(0);
	await expect(dialogOf(two)).toContainText(
		'würde in „Gemeinsam“ endgültig gelöscht'
	);
	await two.keyboard.press('Escape');

	// Dropping asks, too
	const own = nav.locator('[data-vault]').first();
	await folder(one).dragTo(own);
	await expect(dialog).toContainText('Andere Personen verlieren den Zugriff');
	await expect(dialog).toContainText(
		'Alle anderen können 2 Einträge aus „Gemeinsam“ danach nicht mehr lesen.'
	);
	await button(dialog, 'Verschieben').click();
	await expect(async () => {
		await askForSync(two);
		await expect(row(two, 'Zug')).toBeHidden({ timeout: 1_000 });
	}).toPass();
	await expect(row(one, 'Zug')).toHaveCount(1);
	await expect(folder(two)).toHaveCount(0);
});

test('says the same about every way to move, with the server and without', async () => {
	const { one, ann } = await pair('write');
	const told = async (page: Page) => {
		const toast = page.getByText('Wird verschoben', { exact: true });
		await expect(toast).toBeVisible();
		await page
			.locator('[data-scope="toast"]')
			.getByRole('button', { name: 'Schließen' })
			.click();
		await expect(toast).toBeHidden();
	};
	const toOwn = async (within: Page | Locator) => {
		const places = field(within, 'Tresor');
		const names = await places.locator('option').allTextContents();
		const own = names.find((name) => name.trim() !== 'Gemeinsam')!;
		await places.selectOption({ label: own });
	};
	// The form of the page
	await row(one, 'Erste').click();
	const detail = detailOf(one);
	await button(detail, 'Bearbeiten').click();
	await toOwn(detail);
	await button(detail, 'Speichern').click();
	await told(one);
	await expect(row(one, 'Erste')).toHaveCount(1);

	// The dialogs, offline
	const nav = one.getByRole('navigation');
	await button(nav, 'Ordner anlegen').click();
	await field(dialogOf(one), 'Name').fill('Reise');
	await button(dialogOf(one), 'Ordner anlegen').click();
	const folder = nav.locator('[data-folder]').filter({ hasText: 'Reise' });
	await expect(folder).toHaveCount(1);
	ann.line.cut();
	await folder.click();
	await button(one, 'Ordner-Aktionen').click();
	await button(dialogOf(one), 'Umbenennen').click();
	await field(dialogOf(one), 'Tresor').selectOption({ label: 'Gemeinsam' });
	await button(dialogOf(one), 'Speichern').click();
	await told(one);
	await nav.locator('[data-vault]').first().click();
	await row(one, 'Erste').click();
	await button(detail, 'Verschieben').click();
	await field(dialogOf(one), 'Tresor').selectOption({ label: 'Gemeinsam' });
	await button(dialogOf(one), 'Verschieben').click();
	await told(one);

	// The form of the popup
	ann.line.mend();
	await askForSync(one);
	await vault(one, 'Gemeinsam').click();
	await expect(row(one, 'Erste')).toBeVisible();
	const popup = await popupOf(one);
	await expect(popup.locator('[data-row]', { hasText: 'Erste' })).toHaveCount(
		1,
		{ timeout: 15_000 }
	);
	await popup.locator('[data-row]', { hasText: 'Erste' }).click();
	const edit = button(popup, 'Bearbeiten');
	if (await edit.isVisible()) await edit.click();
	await toOwn(popup);
	await button(popup, 'Speichern').click();
	await told(popup);
});

test('keeps what was typed when the right or the access is gone', async () => {
	const { two, org, id, bob } = await pair('write');
	await org.share('Anderes Team', 'Dort', bob, 'write');
	await askForSync(two);
	await expect(vault(two, 'Anderes Team')).toBeVisible();
	await two.context().grantPermissions(['clipboard-read', 'clipboard-write']);
	await row(two, 'Erste').click();
	const detail = detailOf(two);
	await button(detail, 'Bearbeiten').click();
	await field(detail, 'Notiz').fill('Lange getippt');
	// Search, title, note and tags
	const checked = await two
		.locator('input:not([type="checkbox"], [type="radio"]), textarea')
		.evaluateAll((all) =>
			(all as HTMLInputElement[])
				.filter((input) => !input.hidden)
				.map(
					(input) => `${input.spellcheck} ${input.writingSuggestions}`
				)
		);
	expect(checked).toEqual(Array(4).fill('false false'));
	await detail.getByRole('combobox', { name: 'Tags' }).fill('Eilig');
	await two.keyboard.press('Enter');
	await org.setRight(id, bob, 'read');
	await askForSync(two);
	// The view under the form follows the right
	await expect(vault(two, 'Gemeinsam')).toBeVisible();
	await expect.poll(() => rightOf(two, id), { timeout: 15_000 }).toBe('read');
	await button(detail, 'Speichern').click();
	await expect(detail).toContainText(
		'Dein Recht in diesem Tresor reicht dafür nicht mehr aus.'
	);
	await expect(field(detail, 'Notiz')).toHaveValue('Lange getippt');
	await button(detail, 'Meinen Text kopieren').press('Enter');
	await expect
		.poll(() => two.evaluate(() => navigator.clipboard.readText()))
		.toMatch(/Lange getippt\s+Eilig$/);

	// No access at all: the text goes on into the own vault only if asked to
	await org.setRight(id, bob);
	await askForSync(two);
	await expect(vault(two, 'Gemeinsam')).toHaveCount(0);
	await expect(field(detail, 'Notiz')).toHaveValue('Lange getippt');
	await button(detail, 'Speichern').click();
	await expect(detail).toContainText('Du hast keinen Zugriff mehr');
	await expect(field(detail, 'Notiz')).toHaveValue('Lange getippt');
	// Into another shared vault it asks, as for every entry
	await field(detail, 'Tresor').selectOption({ label: 'Anderes Team' });
	await expect(detail).toContainText('Andere Personen bekommen Zugriff');
	await expect(detail).toContainText('können danach 1 Eintrag lesen');
});

test('leaves only the version of the server without the right to write', async () => {
	const { one, two, org, id, bob } = await pair('write');
	bob.line.cut();
	for (const [page, text] of [
		[two, 'Von Bob'],
		[one, 'Von Ann'],
	] as const) {
		await row(page, 'Erste').click();
		await button(detailOf(page), 'Bearbeiten').click();
		await field(detailOf(page), 'Notiz').fill(text);
		await button(detailOf(page), 'Speichern').click();
		await expect(detailOf(page).getByText(text)).toBeVisible();
	}
	await askForSync(one);
	await expect.poll(() => pendingOf(one)).toBe(0);
	await org.setRight(id, bob, 'read');
	bob.line.mend();
	await askForSync(two);
	const notice = two.locator('[data-notice]');
	await expect(notice).toBeVisible({ timeout: 15_000 });
	await expect.poll(() => rightOf(two, id), { timeout: 15_000 }).toBe('read');
	const later = button(notice, 'Später');
	if (await later.isVisible()) await later.click();
	await button(notice, 'Lösen').click();
	await expect(two.getByText('darfst du nur noch lesen')).toBeVisible();
	await expect(two.getByRole('radio', { name: /Von Bob/ })).toBeDisabled();
	await expect(two.getByRole('radio', { name: /Von Ann/ })).toBeChecked();
	await expect(button(two, 'Beide als eigene Einträge behalten')).toHaveCount(
		0
	);
	await button(two, 'Auswahl übernehmen').click();
	await expect(two.getByText('Alle Fassungen sind geklärt')).toBeVisible();
	await expect(notice).toBeHidden();
	await expect.poll(() => pendingOf(two)).toBe(0);
});

test('asks before unsent changes of a shared vault go with the account', async () => {
	const { two, bob } = await pair('write');
	bob.line.cut();
	await row(two, 'Erste').click();
	await button(detailOf(two), 'Bearbeiten').click();
	await field(detailOf(two), 'Notiz').fill('Nicht gesendet');
	await button(detailOf(two), 'Speichern').click();
	await expect(detailOf(two).getByText('Nicht gesendet')).toBeVisible();
	bob.line.mend();
	await bob.erase();
	await askForSync(two);
	const notice = two.locator('[data-notice]');
	await expect(notice).toContainText('wurden auf dem Server gelöscht', {
		timeout: 15_000,
	});
	await button(notice, 'In diesem Browser behalten').click();
	const dialog = dialogOf(two);
	await expect(dialog).toContainText('aus deinen eigenen Tresoren');
	await button(dialog, 'In diesem Browser behalten').press('Enter');
	await expect(dialog).toContainText(
		'1 Änderung gibt es nur auf diesem Gerät'
	);
	await expect(nestedAlerts(two)).toHaveCount(0);
	await expect(dialog).toContainText('Sie liegt in einem geteilten Tresor');
	expect(await pendingOf(two)).toBe(1);
	await button(dialog, 'Trotzdem fortfahren').press('Enter');
	await expect(dialog).toBeHidden();
	await expect(notice).toHaveCount(0);
	await expect(row(two, 'Erste')).toHaveCount(0);
});

test('says how many changes wait in a vault without access, and gives them up', async () => {
	const { two, org, id, bob } = await pair('write');
	bob.line.cut();
	await row(two, 'Erste').click();
	const detail = detailOf(two);
	await button(detail, 'Bearbeiten').click();
	await field(detail, 'Notiz').fill('Nicht gesendet');
	await button(detail, 'Speichern').click();
	await expect(detail.getByText('Nicht gesendet')).toBeVisible();
	await org.setRight(id, bob);
	bob.line.mend();
	await askForSync(two);
	const notice = two.locator('[data-notice]');
	await expect(notice).toContainText(
		'Du hast keinen Zugriff mehr auf einen geteilten Tresor',
		{ timeout: 15_000 }
	);
	await expect(notice).toContainText('1 Änderung von dir');
	await expect(row(two, 'Erste')).toBeHidden();
	// The sync itself works
	await expect(two.getByText('Abgleich gestört')).toHaveCount(0);
	await two
		.getByRole('navigation')
		.getByRole('button', { name: 'Einstellungen' })
		.click();
	await expect(
		two.getByRole('main').getByText('1 Änderung wartet', { exact: true })
	).toBeVisible();
	await expect(two.getByText('Abgleich gestört')).toHaveCount(0);
	await two.reload();
	await expect(notice).toContainText('1 Änderung von dir');
	const popup = await popupOf(two);
	await expect(popup.locator('[data-notice]')).toContainText(
		'1 Änderung wartet'
	);
	await popup.close();
	await button(notice, 'Änderungen verwerfen').focus();
	await two.keyboard.press('Enter');
	const ask = two.getByRole('alertdialog');
	await expect(ask).toContainText('1 Änderung verwerfen?');
	await button(ask, 'Abbrechen').press('Enter');
	await expect(notice).toBeVisible();
	await button(notice, 'Änderungen verwerfen').press('Enter');
	await button(ask, 'Änderungen verwerfen').press('Enter');
	await expect(notice).toBeHidden();
	await expect
		.poll(() => two.evaluate(() => document.activeElement?.tagName))
		.toBe('H1');
});

test('scrolls the settings of an organisation, not the page around them', async () => {
	const { one } = await pair('read');
	await one.setViewportSize({ width: 1280, height: 600 });
	await one
		.getByRole('navigation')
		.getByRole('button', { name: 'Organisation' })
		.click();
	await one.getByRole('tab', { name: 'Einstellungen' }).click();
	const main = one.getByRole('main');
	await expect
		.poll(() => main.evaluate((e) => e.scrollHeight - e.clientHeight))
		.toBeGreaterThan(0);
	expect(
		await one.evaluate(() => {
			const { scrollHeight, clientHeight } = document.documentElement;
			return scrollHeight - clientHeight;
		})
	).toBe(0);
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

	// No copy for a merge, and the one own vault stays
	const nav = three.getByRole('navigation');
	await three
		.getByRole('button', { name: 'Neu', exact: true })
		.first()
		.click();
	await expect(three.getByLabel('Ordner', { exact: true })).toBeVisible();
	// Nowhere to choose, only where it goes
	await expect(
		three.getByLabel('Tresor', { exact: true }).locator('option')
	).toHaveText(['Privat']);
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
	await expect(detail.getByText('Vom Team')).toBeVisible();
	for (const name of ['Bearbeiten', 'Verschieben', 'Löschen'])
		await expect(detail.getByRole('button', { name })).toHaveCount(0);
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
