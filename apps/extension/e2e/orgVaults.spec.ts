// The vaults of an organisation in the page: creating, sharing, taking away, the
// settings and the log, with two or three people in browsers of their own
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTeamKey } from '@wirelock/core';
import { launchExtension, openApp } from './helpers';
import {
	LOGIN_PASSWORD,
	ServerAccount,
	ServerOrg,
	ageSessions,
	sql,
} from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

// Several browsers each
test.describe.configure({ mode: 'default' });

type Device = { context: { close(): Promise<void> }; userDataDir: string };
let devices: Device[];
let people: ServerAccount[];
test.beforeEach(() => {
	devices = [];
	people = [];
});
test.afterEach(async () => {
	for (const { context, userDataDir } of devices) {
		await context.close();
		await rm(userDataDir, { recursive: true, force: true });
	}
	for (const { line } of people) line.close();
});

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
// Ann owns the organisation, and everybody in it has their keys
async function begin(count: number) {
	for (let n = 0; n < count; n++) people.push(await ServerAccount.create());
	const [ann, ...others] = people;
	const org = await ServerOrg.create(ann);
	for (const person of others) await org.add(person);
	const pages: Page[] = [];
	for (const person of people) pages.push(await open(person));
	const hasKeys = async () =>
		(await org.members()).filter(({ key }) => key).length === count &&
		!!(await ann.org(org.id)).orgKey?.own;
	await expect.poll(hasKeys, { timeout: 15_000 }).toBe(true);
	await askForSync(pages[0]);
	return { org, ann, others, pages };
}

const button = (at: Page | Locator, name: string | RegExp) =>
	at.getByRole('button', { name, exact: typeof name === 'string' });
const field = (at: Page | Locator, name: string) =>
	at.getByLabel(name, { exact: true });
const dialogOf = (page: Page) =>
	page.getByRole('dialog').or(page.getByRole('alertdialog'));
const inMenu = (page: Page, name: string | RegExp) =>
	page.getByRole('navigation').getByRole('button', { name }).first();
const row = (page: Page, title: string) =>
	page
		.getByRole('region', { name: 'Liste' })
		.locator('li button[data-row]')
		.filter({ has: page.getByText(title, { exact: true }) });
const askForSync = (page: Page) =>
	page.evaluate(() =>
		chrome.runtime
			.sendMessage({ type: 'startSync', force: true })
			.catch(() => {})
	);
// Until what somebody else has done is here
const synced = (page: Page, check: () => Promise<void>) =>
	expect(async () => {
		await askForSync(page);
		await check();
	}).toPass({ timeout: 20_000 });
async function openTab(page: Page, name: string) {
	await inMenu(page, 'Organisation').click();
	await page.getByRole('tab', { name, exact: true }).click();
}
async function act(page: Page, vault: string, action: string) {
	await button(page, `Tresor-Aktionen: „${vault}“`).click();
	await button(dialogOf(page), action).click();
}
async function make(page: Page, name: string) {
	await openTab(page, 'Tresore');
	await button(page, 'Tresor anlegen').click();
	await page.keyboard.type(name);
	await page.keyboard.press('Enter');
	await expect(dialogOf(page)).toBeHidden();
	await expect(page.getByRole('row').filter({ hasText: name })).toBeVisible();
}
const grantOf = (page: Page, name: string) =>
	dialogOf(page).locator('[data-row]').filter({ hasText: name });
async function choose(page: Page, search: string) {
	const who = dialogOf(page).getByRole('combobox', {
		name: 'Person oder Team',
	});
	await who.fill(search);
	await expect(
		page.getByRole('option', { name: search, exact: true })
	).toBeVisible();
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Enter');
	await expect(page.getByRole('option').first()).toBeHidden();
}
const printIn = (page: Page) =>
	dialogOf(page).locator('[data-print="Fingerabdruck"] code');
const versionOf = async (
	person: ServerAccount,
	name: string
): Promise<[number, boolean]> => {
	const { accountId } = person;
	const known = { accountId, keys: 0, vaults: {} };
	const { vaults } = await person.api().sync(known);
	const { shared } = vaults.find((one) => one.id === name)!;
	return [shared!.version, shared!.stale];
};
const idOf = async (person: ServerAccount) => {
	const { accountId } = person;
	const known = { accountId, keys: 0, vaults: {} };
	const { vaults } = await person.api().sync(known);
	return vaults.find(({ shared }) => shared)?.id;
};

test('shares a new vault, lets somebody write, and takes it away again', async () => {
	const { ann, others, pages } = await begin(2);
	const [bob] = others;
	const [one, two] = pages;

	await openTab(one, 'Tresore');
	await expect(one.getByText('Hier ist noch kein Tresor.')).toBeVisible();
	await button(one, 'Tresor anlegen').click();
	await expect(dialogOf(one)).toContainText(
		'Inhaber und Admins sehen alle Tresore dieser Organisation'
	);
	await one.keyboard.press('Escape');
	await make(one, 'Gemeinsam');
	const id = (await idOf(ann))!;

	// By keyboard, with the key which Bob sees himself
	await act(one, 'Gemeinsam', 'Freigaben');
	const dialog = dialogOf(one);
	await expect(dialog).toContainText('sieht alle Einträge dieses Tresors');
	await expect(dialog).toContainText('Inhaber und Admins');
	await expect(button(dialog, 'Teilen')).toBeDisabled();
	await choose(one, bob.email);
	await inMenu(two, 'Organisation').click();
	const own = await two
		.locator('[data-print="Dein Schlüssel"] code')
		.innerText();
	await expect(printIn(one)).toHaveText(own);
	// Bob has not compared the key of the organisation
	await openTab(two, 'Tresore');
	await button(two, 'Tresor anlegen').click();
	await expect(dialogOf(two)).toContainText(
		'Admins sehen ihn erst, wenn du den Schlüssel der Organisation verglichen hast'
	);
	await two.keyboard.press('Escape');
	await expect(dialog).toContainText('kennt WireLock nur vom Server');
	await field(dialog, 'Zugriff').selectOption('write');
	await button(dialog, 'Teilen').focus();
	await one.keyboard.press('Enter');
	await expect(grantOf(one, bob.email)).toBeVisible();
	await expect(
		dialog.getByRole('combobox', { name: 'Person oder Team' })
	).toBeFocused();
	await one.keyboard.press('Escape');
	await expect(dialog).toBeHidden();
	await expect(button(one, 'Tresor-Aktionen: „Gemeinsam“')).toBeFocused();

	await synced(two, () =>
		expect(inMenu(two, /^Gemeinsam/)).toBeVisible({ timeout: 1_000 })
	);
	await inMenu(two, /^Gemeinsam/).click();
	await two.locator('[data-new]').click();
	await field(dialogOf(two), 'Titel').fill('Von Bob');
	await field(dialogOf(two), 'Adresse').fill('https://example.com/bob');
	await two.keyboard.press('Enter');
	await expect(row(two, 'Von Bob')).toBeVisible();
	await askForSync(two);
	await inMenu(one, /^Gemeinsam/).click();
	await synced(one, () =>
		expect(row(one, 'Von Bob')).toBeVisible({ timeout: 1_000 })
	);

	// Only reading: who may do more is named
	await button(one, 'Tresor-Aktionen').click();
	await button(dialog, 'Freigaben').click();
	await field(dialog, `Zugriff von ${bob.email}`).selectOption('read');
	await expect(dialog).toContainText('Gilt, sobald du speicherst.');
	await button(dialog, `Zugriff von ${bob.email} speichern`).click();
	await expect(one.getByText('Zugriff geändert')).toBeVisible();
	await synced(two, () =>
		expect(
			two.getByText(
				`Willst du selbst etwas ändern, frag ${ann.email} und Inhaber und Admins.`
			)
		).toBeVisible({ timeout: 1_000 })
	);
	await button(two, 'Tresor-Aktionen').click();
	await expect(button(dialogOf(two), 'Tresor löschen')).toHaveCount(0);
	await button(dialogOf(two), 'Freigaben ansehen').click();
	await expect(dialogOf(two)).toContainText('nur, wer den Tresor verwaltet');
	await expect(button(dialogOf(two), 'Teilen')).toHaveCount(0);
	await two.keyboard.press('Escape');

	// The key gets a successor by itself
	const [before] = await versionOf(ann, id);
	await button(dialog, `${bob.email} den Zugriff entziehen`).click();
	await expect(dialog).toContainText('bekommt danach von selbst einen neuen');
	await expect(dialog).toContainText('Was schon gelesen wurde');
	await expect(button(dialog, 'Abbrechen')).toBeFocused();
	await button(dialog, 'Entziehen').click();
	await expect(one.getByText('Zugriff entzogen')).toBeVisible();
	await expect(grantOf(one, bob.email)).toHaveCount(0);
	await one.keyboard.press('Escape');
	await synced(two, () =>
		expect(inMenu(two, /^Gemeinsam/)).toBeHidden({ timeout: 1_000 })
	);
	await synced(one, async () =>
		expect(await versionOf(ann, id)).toEqual([before + 1, false])
	);
	await expect(row(one, 'Von Bob')).toBeVisible();
});

test('asks before a chosen right is dropped with the sharing dialog', async () => {
	const { org, others, pages } = await begin(2);
	const [bob] = others;
	const [one] = pages;
	await org.share('Gemeinsam', 'Erste', bob, 'read');
	await org.share('Ohne andere', 'Zweite');
	await synced(one, () =>
		expect(inMenu(one, /^Ohne andere/)).toBeVisible({ timeout: 1_000 })
	);
	await openTab(one, 'Tresore');
	await act(one, 'Gemeinsam', 'Freigaben');
	const dialog = one.getByRole('dialog');
	const question = one.getByRole('alertdialog');
	const right = field(dialog, `Zugriff von ${bob.email}`);

	// Nothing is chosen, also after the old right was taken again
	await right.selectOption('write');
	await right.selectOption('read');
	await one.keyboard.press('Escape');
	await expect(dialog).toBeHidden();

	await act(one, 'Gemeinsam', 'Freigaben');
	await right.selectOption('write');
	const ways = [
		() => one.keyboard.press('Escape'),
		() => button(dialog, 'Schließen').first().click(),
		() => button(dialog, 'Schließen').last().click(),
	];
	for (const leave of ways) {
		await leave();
		await expect(question).toContainText('noch nicht gespeichert');
		await button(question, 'Weiter bearbeiten').click();
		await expect(question).toBeHidden();
		await expect(right).toHaveValue('write');
	}
	// Beside the dialog nothing closes it
	await one.mouse.click(5, 5);
	await expect(right).toHaveValue('write');
	await one.keyboard.press('Escape');
	await button(question, 'Verwerfen').click();
	await expect(dialog).toBeHidden();

	// Somebody chosen, but not shared with
	await act(one, 'Ohne andere', 'Freigaben');
	await choose(one, bob.email);
	await one.keyboard.press('Escape');
	await expect(question).toBeVisible();
	await button(question, 'Verwerfen').click();
	await expect(dialog).toBeHidden();
	await act(one, 'Gemeinsam', 'Freigaben');
	await expect(right).toHaveValue('read');
});

test('renames and deletes a vault, and the log tells of it', async () => {
	const { org, ann, others, pages } = await begin(2);
	const [bob] = others;
	const [one, two] = pages;
	await org.share('Gemeinsam', 'Erste', bob, 'write');
	await askForSync(one);
	await openTab(one, 'Tresore');
	await act(one, 'Gemeinsam', 'Umbenennen');
	await field(dialogOf(one), 'Name').fill('<b>Neu</b> & {n} | @:x');
	await one.keyboard.press('Enter');
	const name = '<b>Neu</b> & {n} | @:x';
	await expect(one.getByRole('row').filter({ hasText: name })).toBeVisible();
	await synced(two, () =>
		expect(
			two.getByRole('navigation').getByText(name, { exact: true })
		).toBeVisible({ timeout: 1_000 })
	);

	// What a server writes there is text, whatever it is
	const evil = '<img src=x onerror=alert(1)>';
	const { userId } = (await org.members()).find(
		({ email }) => email === bob.email
	)!;
	await sql(
		`INSERT INTO AuditEvent (organizationId, actorId, action, data) VALUES ('${org.id}', '${userId}', '${evil}', '{"vaultId": "${evil}"}'), ('${org.id}', '${evil}', 'grant.give', '{"vaultId": "${evil}", "right": "${evil}", "granteeType": "team", "granteeId": 7}'), ('${org.id}', NULL, 'org.resume', '{}')`
	);
	await sql(`UPDATE User SET name = '${evil}' WHERE id = '${userId}'`);
	await openTab(one, 'Protokoll');
	const events = one.locator('[data-event]');
	await expect(one.getByText('Einträge erscheinen ohne Titel')).toBeVisible();
	await expect(events.nth(0)).toContainText('Sperre durch WireCloud');
	await expect(events.nth(0)).toContainText('Server');
	await expect(events.nth(1)).toContainText('(ehemaliges Mitglied)');
	await expect(events.nth(1)).toContainText(
		'Zugriff für (unbekanntes Team) auf (unbekannter Tresor): (unbekannt)'
	);
	await expect(events.nth(2)).toContainText('diese Version von WireLock');
	await expect(events.nth(2)).toContainText(evil);
	await expect(
		events.filter({ hasText: `Umbenannt: Tresor „${name}“` })
	).toHaveCount(1);
	await expect(
		events.filter({ hasText: `Zugriff für ${evil} auf Tresor „${name}“` })
	).toContainText('Bearbeiten');
	await expect(one.locator('main img[src="x"], section b')).toHaveCount(0);

	await field(one, 'Ereignis').selectOption({ label: 'Tresore' });
	await expect(events).toHaveCount(2);
	await field(one, 'Person').selectOption({ label: evil });
	await expect(one.getByText('Dazu steht nichts')).toBeVisible();
	await field(one, 'Ereignis').selectOption({ label: 'Alle' });
	await field(one, 'Zeitraum').selectOption({ label: 'Letzte 24 Stunden' });
	await expect(events.filter({ hasText: 'beigetreten' })).toHaveCount(1);
	await field(one, 'Person').selectOption({ label: 'Server' });
	await expect(events).toHaveCount(1);

	// More than one page of the server
	await sql(
		`INSERT INTO AuditEvent (organizationId, actorId, action, data) SELECT '${org.id}', '${userId}', 'org.rename', '{}' FROM (SELECT 1 n ${'UNION ALL SELECT 1 '.repeat(149)}) t`
	);
	await field(one, 'Person').selectOption({ label: 'Alle' });
	await expect(events).toHaveCount(100);
	await button(one, 'Weitere laden').click();
	await expect(events.nth(100)).toBeFocused();
	await expect(button(one, 'Weitere laden')).toHaveCount(0);

	// Bob's change here was never sent, so Ann's device does not know of it; her own is
	// asked for
	await inMenu(one, 'Organisation').click();
	await openTab(one, 'Tresore');
	ann.line.cut();
	await inMenu(one, /^<b>Neu/).click();
	await one.locator('[data-new]').click();
	await field(dialogOf(one), 'Titel').fill('Nie gesendet');
	await field(dialogOf(one), 'Adresse').fill('https://example.com/');
	await one.keyboard.press('Enter');
	await expect(row(one, 'Nie gesendet')).toBeVisible();
	await openTab(one, 'Tresore');
	await act(one, name, 'Tresor löschen');
	const dialog = dialogOf(one);
	await expect(dialog).toContainText('Alle, mit denen er geteilt ist');
	await one.keyboard.press('Escape');
	ann.line.mend();
	await synced(one, async () =>
		expect(
			await one.evaluate(async () =>
				Object.keys(await chrome.storage.local.get(null)).filter(
					(key) => key.startsWith('srv:mark:')
				)
			)
		).toEqual([])
	);
	await synced(one, async () => {
		await openTab(one, 'Tresore');
		await act(one, name, 'Tresor löschen');
		await expect(dialog).toContainText('2 Einträgen und Ordnern');
		await expect(dialog).toContainText(
			'Außer dir verliert ihn eine Person.'
		);
	});
	await dialog.getByRole('textbox').fill(name);
	await button(dialog, 'Endgültig löschen').click();
	await expect(dialog).toBeHidden();
	await expect(one.getByText('Hier ist noch kein Tresor.')).toBeVisible();
	await synced(two, () =>
		expect(
			two.getByRole('navigation').getByText(name, { exact: true })
		).toBeHidden({ timeout: 1_000 })
	);
});

test('shares nothing with a key which the server has swapped after it was shown', async () => {
	const { org, others, pages } = await begin(3);
	const [bob, cem] = others;
	const [one, two] = pages;
	await make(one, 'Gemeinsam');
	await act(one, 'Gemeinsam', 'Freigaben');
	const dialog = dialogOf(one);
	await choose(one, bob.email);
	await expect(dialog).toContainText('kennt WireLock nur vom Server');
	const seen = await printIn(one).innerText();
	const swapped = await org.swapKey(bob);
	expect(swapped).not.toBe(seen);
	await button(dialog, 'Teilen').click();
	await expect(dialog).toContainText('Es wurde nichts geteilt.');
	await expect(grantOf(one, bob.email)).toHaveCount(0);
	// And what it names now is not taken either
	await expect(printIn(one)).toHaveText(swapped);
	await expect(dialog).toContainText('hat sich geändert');
	await expect(button(dialog, 'Teilen')).toBeDisabled();

	// Compared at the click: no question later
	await choose(one, cem.email);
	await dialog
		.getByRole('checkbox', { name: /Fingerabdruck mit der Person/ })
		.check({ force: true });
	await button(dialog, 'Teilen').click();
	await expect(grantOf(one, cem.email)).toBeVisible();
	await expect(async () => {
		await one.keyboard.press('Escape');
		await act(one, 'Gemeinsam', 'Freigaben');
		await button(dialog, `${cem.email} den Zugriff entziehen`).click();
		await button(dialog, 'Entziehen').click();
		await choose(one, cem.email);
		await expect(dialog).toContainText('hast du schon verglichen');
	}).toPass({ timeout: 20_000 });
	await expect(inMenu(two, /^Gemeinsam/)).toHaveCount(0);
});

test('switches off what admins see only while every vault has a manager', async () => {
	const { org, ann, others, pages } = await begin(2);
	const [bob] = others;
	const [one, two] = pages;
	const id = await org.share('Verwaist', 'Erste', bob, 'read');
	const mine = (await org.members()).find(
		({ email }) => email === ann.email
	)!;
	await sql(
		`DELETE FROM VaultGrant WHERE vaultId = '${id}' AND granteeId = '${mine.id}'`
	);
	await askForSync(one);
	await expect(inMenu(one, /^Verwaist/)).toBeVisible();
	await openTab(one, 'Einstellungen');
	await ageSessions(ann.email);
	await button(one, 'Ausschalten: Admins sehen alle Tresore').click();
	const dialog = dialogOf(one);
	await expect(dialog).toContainText('auch du');
	await button(dialog, 'Ausschalten').click();
	const password = field(dialog, 'Login-Passwort');
	await expect(password).toBeFocused();
	await password.fill(LOGIN_PASSWORD);
	await one.keyboard.press('Enter');
	await expect(dialog).toContainText('Betroffen: Verwaist');
	await button(dialog, 'Abbrechen').click();

	await openTab(one, 'Tresore');
	await act(one, 'Verwaist', 'Freigaben');
	await field(dialog, `Zugriff von ${bob.email}`).selectOption('manage');
	await button(dialog, `Zugriff von ${bob.email} speichern`).click();
	await expect(one.getByText('Zugriff geändert')).toBeVisible();
	await one.keyboard.press('Escape');

	// With something unsent there: one question, also with the login in between
	ann.line.refuses = /\/changes$/;
	await inMenu(one, /^Verwaist/).click();
	await one.locator('[data-new]').click();
	await dialog
		.getByLabel('Art des Eintrags')
		.getByText('Notiz', { exact: true })
		.click();
	await field(dialog, 'Titel').fill('Nur hier');
	await button(dialog, 'Speichern').click();
	await expect(row(one, 'Nur hier')).toBeVisible();
	await openTab(one, 'Einstellungen');
	await ageSessions(ann.email);
	await button(one, 'Ausschalten: Admins sehen alle Tresore').click();
	await button(dialog, 'Ausschalten').click();
	const question = dialog.getByText('1 Änderung in den betroffenen Tresoren');
	await expect(question).toBeVisible();
	await button(dialog, 'Ausschalten').click();
	await expect(password).toBeFocused();
	await password.fill(LOGIN_PASSWORD);
	await one.keyboard.press('Enter');
	await expect(one.getByText('Einstellung gespeichert')).toBeVisible();
	ann.line.refuses = undefined;
	await expect(inMenu(one, /^Verwaist/)).toHaveCount(0);

	// The name, and the end, which needs an empty organisation
	await field(one, 'Name der Organisation').fill('Verein');
	await one.keyboard.press('Enter');
	await expect(
		one.getByRole('heading', { name: 'Verein', exact: true })
	).toBeVisible();
	await button(one, 'Organisation löschen').click();
	await dialog.getByRole('textbox').fill('Verein');
	await button(dialog, 'Löschen').click();
	await expect(dialog).toContainText('Die Organisation hat noch Tresore.');
	await button(dialog, 'Abbrechen').click();

	await synced(two, async () => {
		await openTab(two, 'Tresore');
		await act(two, 'Verwaist', 'Tresor löschen');
	});
	await dialogOf(two).getByRole('textbox').fill('Verwaist');
	await button(dialogOf(two), 'Endgültig löschen').click();
	await expect(dialogOf(two)).toBeHidden();
	await synced(two, async () => expect(await idOf(bob)).toBeUndefined());
	await button(one, 'Organisation löschen').click();
	await dialog.getByRole('textbox').fill('Verein');
	await button(dialog, 'Löschen').click();
	await expect(one.getByText('Organisation gelöscht')).toBeVisible();
	await expect(one.getByRole('heading', { level: 1 })).toBeFocused();
});

test('makes another key of the organisation by a click if the server has none', async () => {
	const { org, ann, pages } = await begin(1);
	const [one] = pages;
	await openTab(one, 'Einstellungen');
	await expect(one.getByText('hat vielleicht niemand mehr')).toHaveCount(0);
	const old = (await ann.org(org.id)).orgKey!.publicKey;
	await sql(`DELETE FROM OrgKeyGrant WHERE organizationId = '${org.id}'`);
	await sql(`DELETE FROM OrgKey WHERE organizationId = '${org.id}'`);
	await synced(one, () =>
		expect(one.getByText('hat vielleicht niemand mehr')).toBeVisible({
			timeout: 1_000,
		})
	);
	expect((await ann.org(org.id)).orgKey).toBeNull();
	await button(one, 'Ersetzen').click();
	const dialog = dialogOf(one);
	await expect(dialog).toContainText('vergleichen');
	await button(dialog, 'Ersetzen').click();
	await expect(one.getByText('Schlüssel ersetzt')).toBeVisible();
	await expect(one.getByText('hat vielleicht niemand mehr')).toHaveCount(0);
	await expect(one.getByRole('heading', { level: 1 })).toBeFocused();
	expect((await ann.org(org.id)).orgKey!.publicKey).not.toBe(old);
});

test('names the vaults which only this person manages before a reset', async () => {
	const { pages } = await begin(2);
	const [one] = pages;
	await make(one, 'Nur meiner');
	await inMenu(one, 'Einstellungen').click();
	await button(one, 'Zurücksetzen').click();
	const dialog = dialogOf(one);
	await expect(dialog).toContainText('Diese Tresore verwaltest nur du');
	await expect(dialog.getByRole('listitem')).toHaveText('Nur meiner');
});

test('settles a team which nobody has proven to have the vault', async () => {
	const { org, others, pages } = await begin(2);
	const [bob] = others;
	const [one] = pages;
	const team = await org.addTeam('Technik');
	await askForSync(one);
	const id = await org.share('Gemeinsam', 'Erste', team, 'read');
	await org.dropProof(id, team);
	await sql(`UPDATE Vault SET keyStale = 1 WHERE id = '${id}'`);
	await synced(one, async () => {
		await inMenu(one, /^Gemeinsam/).click({ timeout: 1_000 });
		await expect(button(one, 'Freigaben ansehen')).toBeVisible({
			timeout: 1_000,
		});
	});
	await button(one, 'Freigaben ansehen').click();
	const dialog = dialogOf(one);
	await expect(grantOf(one, 'Technik')).toContainText('nicht prüfen');
	await button(grantOf(one, 'Technik'), 'Neu teilen').click();
	await button(dialog, 'Teilen').click();
	await expect(one.getByText('Tresor geteilt')).toBeVisible();
	await one.keyboard.press('Escape');
	await synced(one, () =>
		expect(button(one, 'Freigaben ansehen')).toHaveCount(0)
	);
	await expect
		.poll(async () => (await versionOf(people[0], id))[1])
		.toBe(false);
	expect(bob).toBeDefined();
});

test('gives a team no new key while the server names a vault taken from it', async () => {
	const { org, pages } = await begin(2);
	const [one] = pages;
	const team = await org.addTeam('Technik');
	await askForSync(one);
	await make(one, 'Gemeinsam');
	await act(one, 'Gemeinsam', 'Freigaben');
	const dialog = dialogOf(one);
	await choose(one, 'Technik');
	await button(dialog, 'Teilen').click();
	await expect(grantOf(one, 'Technik')).toBeVisible();
	// The withdrawal is remembered here, and never arrives there
	await one.route('**/grants/teams/*', (route) => route.abort());
	await button(dialog, 'Technik den Zugriff entziehen').click();
	await expect(dialog).toContainText('Verliert dadurch jemand den Zugriff');
	await button(dialog, 'Entziehen').click();
	await expect(dialog.getByRole('alert')).toBeVisible();
	await one.unroute('**/grants/teams/*');
	await expect(async () => {
		await one.keyboard.press('Escape');
		await expect(dialog).toBeHidden({ timeout: 500 });
	}).toPass({ timeout: 10_000 });

	await sql(`UPDATE TeamKey SET stale = 1 WHERE teamId = '${team.id}'`);
	await inMenu(one, /^Gemeinsam/).click();
	await synced(one, () =>
		expect(one.getByText('wieder das Team „Technik“')).toBeVisible({
			timeout: 1_000,
		})
	);
	await button(one, 'Freigaben ansehen').click();
	await expect(grantOf(one, 'Technik')).toContainText('hier den Zugriff');
	await button(grantOf(one, 'Technik'), 'Neu teilen').click();
	await button(dialog, 'Teilen').click();
	await expect(one.getByText('Tresor geteilt')).toBeVisible();
	await one.keyboard.press('Escape');
	await synced(one, () =>
		expect(button(one, 'Freigaben ansehen')).toHaveCount(0)
	);
});

test('lets a team have a vault again which the user cannot manage any more', async () => {
	const { org, pages } = await begin(2);
	const [one] = pages;
	const team = await org.addTeam('Technik');
	await askForSync(one);
	const id = await org.share('Gemeinsam', 'Erste', team, 'read');
	await synced(one, () =>
		expect(inMenu(one, /^Gemeinsam/)).toBeVisible({ timeout: 1_000 })
	);
	await openTab(one, 'Tresore');
	await act(one, 'Gemeinsam', 'Freigaben');
	const dialog = dialogOf(one);
	await one.route('**/grants/teams/*', (route) => route.abort());
	await button(dialog, 'Technik den Zugriff entziehen').click();
	await button(dialog, 'Entziehen').click();
	await expect(dialog.getByRole('alert')).toBeVisible();
	await one.unroute('**/grants/teams/*');
	await expect(async () => {
		await one.keyboard.press('Escape');
		await expect(dialog).toBeHidden({ timeout: 500 });
	}).toPass({ timeout: 10_000 });

	// Ann only reads it over the team now
	await sql(
		`DELETE FROM VaultGrant WHERE vaultId = '${id}' AND granteeType <> 'team'`
	);
	await sql(
		`UPDATE Vault SET revision = revision + 1, seq = seq + 1 WHERE id = '${id}'`
	);
	await sql(`UPDATE TeamKey SET stale = 1 WHERE teamId = '${team.id}'`);
	const hint = one.getByText('für den Tresor „Gemeinsam“ wieder');
	await synced(one, () => expect(hint).toBeVisible({ timeout: 1_000 }));
	// Also at the vault, instead of the way to the sharing
	await inMenu(one, /^Gemeinsam/).click();
	await expect(hint).toBeVisible();
	await expect(button(one, 'Freigaben ansehen')).toHaveCount(0);
	await inMenu(one, 'Organisation').click();
	const allow = button(one, 'Das Team darf den Tresor haben');
	await allow.click();
	await expect(dialog).toContainText('oder der Server ist nicht ehrlich');
	await expect(dialog).toContainText('auch was später dazukommt');
	await one.keyboard.press('Escape');
	await expect(dialog).toBeHidden();
	await expect(allow).toBeFocused();
	await one.keyboard.press('Enter');
	await button(dialog, 'Das Team darf den Tresor haben').click();
	await expect(dialog).toBeHidden();
	await expect(hint).toBeHidden({ timeout: 20_000 });
	await expect(one.getByRole('heading', { level: 1 })).toBeFocused();
	await expect
		.poll(async () => {
			const { teams } = await people[0].org(org.id);
			return teams!.find((other) => other.id === team.id)!.key;
		})
		.toMatchObject({ keyId: 2, stale: false });
});

test('says what is lost with a deleted vault whose key does not open any more', async () => {
	const { org, ann, others, pages } = await begin(2);
	const [bob] = others;
	const two = pages[1];
	const id = await org.share('Gemeinsam', 'Erste', bob, 'write');
	await synced(two, () =>
		expect(row(two, 'Erste')).toBeVisible({ timeout: 1_000 })
	);
	bob.line.cut();
	await inMenu(two, /^Gemeinsam/).click();
	await two.locator('[data-new]').click();
	const form = dialogOf(two);
	await form
		.getByLabel('Art des Eintrags')
		.getByText('Notiz', { exact: true })
		.click();
	await field(form, 'Titel').fill('Nie gesendet');
	await button(form, 'Speichern').click();
	await expect(row(two, 'Nie gesendet')).toBeVisible();

	const { accountId } = ann;
	const { vaults } = await ann.api().sync({ accountId, keys: 0, vaults: {} });
	const { epoch, seq, revision } = vaults.find((one) => one.id === id)!;
	const [result] = await ann.api().changes({
		epochs: { [id]: epoch },
		changes: [{ kind: 'deleteVault', id, revision, seq }],
	});
	expect(result).toMatchObject({ ok: true });
	bob.line.mend();
	const notice = two.locator('[data-notice]');
	await synced(two, () =>
		expect(notice).toContainText('„Gemeinsam“ gibt es auf dem Server', {
			timeout: 1_000,
		})
	);
	// The grant which the device has kept is of a key that is gone
	await two.evaluate(async (vault) => {
		const all = await chrome.storage.local.get<Record<string, object>>([
			'srv:kept',
			`srv:wl1:vault:${vault}`,
		]);
		const text = JSON.stringify(all).replaceAll(
			/"(key|wrap)":"[^"]+"/g,
			'"$1":"broken"'
		);
		await chrome.storage.local.set(JSON.parse(text) as object);
	}, id);
	await two.reload();
	await field(two, 'Master-Passwort')
		.fill('correct horse battery', { timeout: 3_000 })
		.then(() => button(two, 'Entsperren').click())
		.catch(() => {});
	await expect(notice).toContainText('„Unlesbarer Tresor“');
	await expect(notice).toContainText('Was nur darin lag, ist verloren.');
	await expect(notice).not.toContainText('Verschiebe');
});

test('renews all keys although an admin has left a vault which nobody can open', async () => {
	const { org, ann, others, pages } = await begin(2);
	const [bob] = others;
	const [one] = pages;
	await org.makeAdmin(bob);
	await org.confirm(bob);
	await synced(one, async () =>
		expect(!!(await bob.org(org.id)).orgKey?.own).toBe(true)
	);
	const honest = await org.share('Gemeinsam', 'Erste', bob);
	const { publicKey } = await createTeamKey();
	const asBob = await org.as(bob);
	const planted = await asBob.share(
		...(['Falle', 'Nichts', undefined, 'read', publicKey] as const)
	);
	await org.remove(bob);
	await synced(one, async () => {
		const { orgKey } = await ann.org(org.id);
		expect([orgKey!.keyId, orgKey!.stale]).toEqual([2, false]);
		expect(await versionOf(ann, honest)).toEqual([2, false]);
	});
	await synced(one, () =>
		expect(row(one, 'Erste')).toBeVisible({ timeout: 1_000 })
	);

	const name = planted.slice(0, 8);
	await openTab(one, 'Tresore');
	const closed = one.locator('[data-closed-vault]');
	await expect(closed).toContainText(`„${name}“ ist geschlossen.`);
	await button(one, `Tresor löschen: „${name}“`).click();
	const dialog = dialogOf(one);
	await expect(dialog).toContainText('Niemand in der Organisation');
	await expect(dialog).toContainText('Auch sonst hat niemand Zugriff');
	await dialog.getByRole('textbox').fill(name);
	await button(dialog, 'Endgültig löschen').click();
	await expect(dialog).toBeHidden();
	await expect(closed).toBeHidden();
	await expect(
		one.getByRole('row').filter({ hasText: 'Gemeinsam' })
	).toBeVisible();
	const { accountId } = ann;
	const known = { accountId, keys: 0, vaults: {} };
	await synced(one, async () => {
		const { vaults } = await ann.api().sync(known);
		expect(vaults.some(({ id }) => id === planted)).toBe(false);
	});
});

test('asks about vaults of somebody who has come and gone unseen, and goes on after both answers', async () => {
	const { org, ann, others, pages } = await begin(2);
	const [bob] = others;
	const [one] = pages;
	await org.makeAdmin(bob);
	await org.confirm(bob);
	await synced(one, async () =>
		expect(!!(await bob.org(org.id)).orgKey?.own).toBe(true)
	);
	// The page of Ann does not see that Eve is there
	ann.line.refuses = /\/sync$/;
	const eve = await ServerAccount.create();
	people.push(eve);
	await org.add(eve);
	await open(eve);
	await expect
		.poll(async () => !!(await eve.org(org.id)).key, { timeout: 15_000 })
		.toBe(true);
	const asEve = await org.as(eve);
	const good = await asEve.share('Übergabe', 'Wichtig');
	const bad = await asEve.share('Müll', 'Egal');
	await org.remove(eve);
	await org.remove(bob);
	ann.line.refuses = undefined;

	const check = button(one, 'Prüfen').first();
	await synced(one, () => expect(check).toBeVisible({ timeout: 1_000 }));
	await check.click();
	const questions = one.locator('[data-warning]');
	await synced(one, () =>
		expect(questions).toHaveCount(2, { timeout: 1_000 })
	);
	await expect(questions.first()).toContainText(
		'kommt von jemandem, den WireLock nicht kennt'
	);
	expect((await ann.org(org.id)).orgKey).toMatchObject({
		...{ keyId: 1, stale: true },
	});
	const mine = questions.filter({ hasText: '„Übergabe“' });
	await expect(mine).toContainText('kann lesen, was in diesem Tresor');
	await button(mine, /^Trotzdem annehmen/).click();
	await expect(questions).toHaveCount(1);

	const name = bad.slice(0, 8);
	await openTab(one, 'Tresore');
	await button(one, `Tresor löschen: „${name}“`).click();
	const dialog = dialogOf(one);
	await expect(dialog).toContainText('kann aber echte Einträge enthalten');
	await expect(dialog).not.toContainText('Niemand in der Organisation');
	await dialog.getByRole('textbox').fill(name);
	await button(dialog, 'Endgültig löschen').click();
	await expect(dialog).toBeHidden();

	await synced(one, async () => {
		const { orgKey } = await ann.org(org.id);
		expect([orgKey!.keyId, orgKey!.stale]).toEqual([2, false]);
		expect(await versionOf(ann, good)).toEqual([2, false]);
	});
	await inMenu(one, /^Übergabe/).click();
	await expect(row(one, 'Wichtig')).toBeVisible();
});

test('finds somebody among 500 to share with', async () => {
	const { org, others, pages } = await begin(2);
	const [bob] = others;
	const [one] = pages;
	await org.fill(500);
	await make(one, 'Gemeinsam');
	await act(one, 'Gemeinsam', 'Freigaben');
	const dialog = dialogOf(one);
	await dialog
		.getByRole('combobox', { name: 'Person oder Team' })
		.fill('Person 437');
	const option = one.getByRole('option', { name: /^Person 437/ });
	await expect(option).toHaveAttribute('aria-disabled', 'true');
	await choose(one, bob.email);
	await button(dialog, 'Teilen').click();
	await expect(grantOf(one, bob.email)).toBeVisible();
});

const teamRow = (page: Page, name: string) =>
	page.locator('[data-team]').filter({ hasText: name });
async function pick(page: Page, search: string) {
	const who = dialogOf(page).getByRole('combobox', {
		name: 'Person aufnehmen',
	});
	await who.fill(search);
	await expect(
		page.getByRole('option', { name: search, exact: true })
	).toBeVisible();
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('Enter');
	await expect(page.getByRole('option').first()).toBeHidden();
}

test('asks before somebody leaves a team, and gives one without an admin its key', async () => {
	test.setTimeout(120_000);
	const { org, ann, others, pages } = await begin(2);
	const [bob] = others;
	const [one, two] = pages;
	const team = await org.addTeam('Technik');
	await org.addToTeam(team.id, bob);
	const id = await org.share('Gemeinsam', 'Erste', team, 'write');
	await askForSync(one);
	await synced(two, () =>
		expect(row(two, 'Erste')).toBeVisible({ timeout: 1_000 })
	);
	await ann.ask('PATCH', `orgs/${org.id}/policy`, { adminsSeeAll: false });
	const keyOf = async () => (await ann.org(org.id)).teams![0].key!;
	await synced(one, async () => expect((await keyOf()).stale).toBe(false));

	// The only one who could renew it: this says what follows
	await openTab(one, 'Teams');
	await button(one, 'Team Technik verwalten').click();
	const dialog = dialogOf(one);
	await button(dialog, `${ann.email} aus dem Team entfernen`).click();
	await expect(dialog.locator('[data-follows]')).toContainText(
		'Du verlierst sofort den Zugriff'
	);
	const stuck = 'erst, wenn ein Inhaber oder Admin im Team ist';
	await expect(dialog).toContainText(stuck);
	await expect(dialog).not.toContainText('Das geht von selbst');
	await button(dialog, 'Speichern').click();
	await expect(dialog).toBeHidden();
	await expect(teamRow(one, 'Technik')).toContainText('Kein Admin im Team');
	const before = await keyOf();
	expect(before.stale).toBe(true);

	// The way out of it, by keyboard
	await button(one, 'Team Technik verwalten').click();
	await expect(dialog).toContainText(stuck);
	await button(dialog, 'Mich aufnehmen').focus();
	await one.keyboard.press('Enter');
	await expect(dialog).not.toContainText(stuck);
	await expect(button(dialog, 'Speichern')).toBeFocused();
	await one.keyboard.press('Enter');
	await expect(dialog).toBeHidden();
	await expect(teamRow(one, 'Technik')).toContainText(ann.email);
	await synced(one, async () => {
		await askForSync(two);
		expect(await keyOf()).toMatchObject({
			...{ keyId: before.keyId + 1, stale: false },
		});
	});
	const hasKey = async () => !!(await bob.org(org.id)).teams?.[0]?.own;
	await synced(two, async () => expect(await hasKey()).toBe(true));

	// Bob writes something which the server does not take any more
	bob.line.cut();
	await two.locator('[data-vault]').last().click();
	await two.locator('[data-new]').click();
	const form = dialogOf(two);
	await form
		.getByLabel('Art des Eintrags')
		.getByText('Notiz', { exact: true })
		.click();
	await field(form, 'Titel').fill('Nur hier');
	await button(form, 'Speichern').click();
	await expect(row(two, 'Nur hier')).toBeVisible();
	const grant = `vaults/${id}/grants/teams/${team.id}`;
	await ann.ask('PATCH', grant, { right: 'read' });
	bob.line.mend();
	await openTab(two, 'Teams');
	await button(two, 'Team Technik ansehen').click();
	await button(dialogOf(two), 'Team verlassen').click();
	const leaving = two.getByRole('alertdialog');
	await expect(leaving).toContainText('Gemeinsam');
	await button(leaving, 'Team verlassen').click();
	await expect(leaving.getByRole('alert')).toContainText(
		'1 Änderung in den betroffenen Tresoren'
	);
	expect((await bob.org(org.id)).teams![0].members).toHaveLength(2);
	await button(leaving, 'Team verlassen').click();
	await expect(leaving).toBeHidden({ timeout: 15_000 });
	expect((await ann.org(org.id)).teams![0].members).toHaveLength(1);
	await expect(inMenu(two, /^Gemeinsam/)).toHaveCount(0);
});

test('makes a team, shares with it, and lists what to change after somebody is out', async () => {
	test.setTimeout(180_000);
	const { org, ann, others, pages } = await begin(3);
	const [bob, cem] = others;
	const [one, two] = pages;
	const evil = '<b>Team</b> & {n} | @:x';
	one.setDefaultTimeout(15_000);

	// By keyboard
	await openTab(one, 'Teams');
	await expect(one.getByText('Hier ist noch kein Team.')).toBeVisible();
	await button(one, 'Team anlegen').focus();
	await one.keyboard.press('Enter');
	const dialog = dialogOf(one);
	await expect(field(dialog, 'Name')).toBeFocused();
	await one.keyboard.type(evil);
	await pick(one, bob.email);
	await button(dialog, 'Aufnehmen').focus();
	await one.keyboard.press('Enter');
	await expect(
		dialog.locator('[data-person]').filter({ hasText: bob.email })
	).toContainText('kommt dazu');
	await expect(dialog.locator('[data-follows]')).toContainText(
		'sieht alle Einträge in den Tresoren dieses Teams'
	);
	await button(dialog, 'Anlegen').focus();
	await one.keyboard.press('Enter');
	await expect(one.getByText('Team angelegt')).toBeVisible();
	await expect(teamRow(one, evil)).toContainText(bob.email);
	await expect(one.locator('main table b')).toHaveCount(0);

	// The new team can be chosen at once
	await make(one, 'Gemeinsam');
	await act(one, 'Gemeinsam', 'Freigaben');
	await choose(one, evil);
	await button(dialog, 'Teilen').click();
	await expect(grantOf(one, evil)).toBeVisible();
	await one.keyboard.press('Escape');
	const id = (await idOf(ann))!;
	await org.write(ann, id, 'Alt');
	await org.write(ann, id, 'Noch einer');
	await synced(two, async () => {
		await inMenu(two, /^Gemeinsam/).click({ timeout: 1_000 });
		await expect(row(two, 'Alt')).toBeVisible({ timeout: 1_000 });
	});
	await expect(two.getByText('den Zugriff auf „Gemeinsam“')).toHaveCount(0);
	await openTab(two, 'Teams');
	await expect(button(two, 'Team anlegen')).toHaveCount(0);
	await button(two, `Team ${evil} ansehen`).click();
	await expect(button(dialogOf(two), 'Team verlassen')).toBeVisible();
	await two.keyboard.press('Escape');

	// Another one, whose key the server swaps before it is saved
	await openTab(one, 'Teams');
	await button(one, `Team ${evil} verwalten`).click();
	await pick(one, cem.email);
	await button(dialog, 'Aufnehmen').click();
	await expect(dialog.locator('[data-follows]')).toContainText('Gemeinsam');
	await org.swapKey(cem);
	await button(dialog, 'Speichern').click();
	await expect(dialog.getByRole('alert')).toContainText(
		'Diese Person wurde nicht aufgenommen.'
	);
	await button(dialog, 'Abbrechen').click();
	await expect(dialog).toBeHidden();
	await expect(teamRow(one, evil)).not.toContainText(cem.email);

	// Deleting has to wait, and shows the way
	await button(one, `Team ${evil} verwalten`).click();
	await button(dialog, 'Team löschen').click();
	const gone = one.getByRole('alertdialog');
	await expect(gone).toContainText('Gemeinsam');
	await button(gone, 'Team löschen').click();
	await expect(dialog.getByRole('alert')).toBeVisible();
	await expect(button(dialog, /„Gemeinsam“/)).toBeVisible();
	await button(dialog, 'Abbrechen').click();

	// Out of the team: the vault goes, and its key gets a successor
	const [before] = await versionOf(ann, id);
	await button(one, `Team ${evil} verwalten`).click();
	await button(dialog, `${bob.email} aus dem Team entfernen`).click();
	await expect(dialog.locator('[data-follows]')).toContainText('Gemeinsam');
	await expect(dialog.locator('[data-follows]')).toContainText(
		'Was schon gelesen wurde'
	);
	await button(dialog, 'Speichern').click();
	await expect(dialog).toBeHidden();
	await expect(teamRow(one, evil)).not.toContainText(bob.email);
	await synced(two, () =>
		expect(inMenu(two, /^Gemeinsam/)).toBeHidden({ timeout: 1_000 })
	);
	await synced(one, async () =>
		expect(await versionOf(ann, id)).toEqual([before + 1, false])
	);

	// What he could read, at the organisation and at the vault
	const hint = one.getByText('den Zugriff auf „Gemeinsam“ verloren');
	await expect(hint).toBeVisible();
	await inMenu(one, /^Gemeinsam/).click();
	await expect(hint).toBeVisible();
	await expect(one.getByText('2 Einträge sind noch offen')).toBeVisible();
	await button(one, 'Einträge prüfen').focus();
	await one.keyboard.press('Enter');
	await expect(one).toHaveURL(/#exposed$/);
	await expect(one.getByRole('heading', { level: 1 })).toBeFocused();
	const list = one.getByRole('region', { name: 'Gemeinsam', exact: true });
	await expect(list).toContainText('2 Einträge offen');
	await expect(one.locator('main')).not.toContainText(bob.email);
	const done = (title: string) =>
		list.getByRole('checkbox', { name: `Erledigt : ${title}` });
	await done('Alt').focus();
	await one.keyboard.press('Space');
	await expect(list).toContainText('Ein Eintrag offen');
	// Only this device knows it, also after another start
	await one.reload();
	await expect(done('Alt')).toBeChecked();
	await expect(done('Noch einer')).not.toBeChecked();

	// A changed one leaves the list by itself
	await button(list, 'Ansehen: Noch einer').click();
	await expect(row(one, 'Noch einer')).toBeFocused();
	await button(one, 'Bearbeiten').click();
	await field(one, 'Titel').fill('Neu gemacht');
	await button(one, 'Speichern').click();
	await expect(row(one, 'Neu gemacht')).toBeVisible();
	await synced(one, () =>
		expect(one.getByText('Es ist nichts mehr offen.')).toBeVisible({
			timeout: 1_000,
		})
	);
	await button(one, 'Einträge prüfen').click();
	await expect(list.getByRole('listitem')).toHaveCount(1);

	// Somebody else is out meanwhile: nothing is cleared by what showed before
	await button(list, 'Für alle erledigt').click();
	await expect(dialog).toContainText('ist nichts mehr offen');
	await expect(dialog).toContainText('für alle, die diesen Tresor verwalten');
	await sql(
		`UPDATE Vault SET exposedAt = UTC_TIMESTAMP(3), revision = revision + 1, seq = seq + 1 WHERE id = '${id}'`
	);
	await button(dialog, 'Für alle erledigt').click();
	await expect(dialog.getByRole('alert')).toContainText(
		'Es wurde nichts abgehakt.'
	);
	await button(dialog, 'Abbrechen').click();
	await expect(list).toContainText('2 Einträge offen');
	await button(list, 'Für alle erledigt').click();
	await expect(dialog).toContainText('noch 2 Einträge offen');
	await button(dialog, 'Für alle erledigt').click();
	await expect(dialog).toBeHidden();
	await expect(one.getByText('Es gibt nichts zu prüfen.')).toBeVisible();
	await expect(one.getByRole('heading', { level: 1 })).toBeFocused();
	await button(one, 'Zurück zur Organisation').click();
	await expect(hint).toHaveCount(0);

	// Without the vault the team can go
	await openTab(one, 'Tresore');
	await act(one, 'Gemeinsam', 'Freigaben');
	await button(dialog, `${evil} den Zugriff entziehen`).click();
	await button(dialog, 'Entziehen').click();
	await expect(grantOf(one, evil)).toHaveCount(0);
	await expect(async () => {
		await one.keyboard.press('Escape');
		await expect(dialog).toBeHidden({ timeout: 500 });
	}).toPass({ timeout: 10_000 });
	await openTab(one, 'Teams');
	await button(one, `Team ${evil} verwalten`).click();
	await button(dialog, 'Team löschen').click();
	await button(gone, 'Team löschen').click();
	await expect(one.getByText('Team gelöscht')).toBeVisible();
	await expect(one.getByText('Hier ist noch kein Team.')).toBeVisible();
	await expect(one.getByRole('heading', { level: 1 })).toBeFocused();
});
