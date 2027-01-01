// Creating an organisation, inviting, joining, the members, and the warnings about
// changed keys: with two or three people, each in a browser of their own
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	PASSWORD,
	launchExtension,
	openApp,
	openPopup,
	readRecoveryKey,
	wirelock,
	startSetup,
} from './helpers';
import { LOGIN_PASSWORD, Line, ServerAccount, ServerOrg } from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

// Several browsers each
test.describe.configure({ mode: 'default' });

type Device = { context: { close(): Promise<void> }; userDataDir: string };
let devices: Device[];
let lines: Line[];
test.beforeEach(() => {
	devices = [];
	lines = [];
});
test.afterEach(async () => {
	for (const { context, userDataDir } of devices) {
		await context.close();
		await rm(userDataDir, { recursive: true, force: true });
	}
	for (const line of lines) line.close();
});

async function launch(): Promise<Page> {
	const userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const { context, extensionId } = await launchExtension(
		...([userDataDir, 'de-DE', true] as const)
	);
	devices.push({ context, userDataDir });
	const page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1440, height: 900 });
	return page;
}
// Somebody with an account, in an unlocked browser
async function person(): Promise<{ who: ServerAccount; page: Page }> {
	const who = await ServerAccount.create();
	lines.push(who.line);
	const page = await launch();
	await who.connect(page);
	return { who, page };
}

const button = (at: Page | Locator, name: string | RegExp) =>
	at.getByRole('button', { name, exact: typeof name === 'string' });
const heading = (at: Page | Locator, name: string) =>
	at.getByRole('heading', { name, exact: true });
const field = (at: Page | Locator, name: string) =>
	at.getByLabel(name, { exact: true });
const dialogOf = (page: Page) =>
	page.getByRole('dialog').or(page.getByRole('alertdialog'));
const inMenu = (page: Page, name: string | RegExp) =>
	page.getByRole('navigation').getByRole('button', { name }).click();
const row = (page: Page, title: string) =>
	page
		.getByRole('region', { name: 'Liste' })
		.locator('li button[data-row]')
		.filter({ has: page.getByText(title, { exact: true }) });
const memberRow = (page: Page, text: string) =>
	page.getByRole('row').filter({ hasText: text });
// Followed by whose key it is
const ACCEPT = /^Verglichen, annehmen: /;
const print = /^[0-9A-F ]{39}$/;
// As shown beside this label
const printOf = (at: Page | Locator, label: string) =>
	at.locator(`[data-print="${label}"] code`);
const askForSync = (page: Page) =>
	page.evaluate(() =>
		chrome.runtime
			.sendMessage({ type: 'startSync', force: true })
			.catch(() => {})
	);
const everything = (page: Page) =>
	page.evaluate(async () =>
		JSON.stringify([
			location.href,
			await chrome.storage.local.get(null),
			await chrome.storage.session.get(null),
		])
	);

async function create(page: Page, name = 'Firma') {
	await inMenu(page, 'Einstellungen');
	await button(page, 'Organisation anlegen').click();
	const dialog = dialogOf(page);
	await expect(field(dialog, 'Name')).toBeFocused();
	await page.keyboard.type(name);
	await page.keyboard.press('Enter');
	await expect(heading(page, name)).toBeFocused();
}
async function enter(page: Page, code: string) {
	await inMenu(page, 'Einstellungen');
	await button(page, 'Einladungscode eingeben').click();
	const dialog = dialogOf(page);
	await field(dialog, 'Einladungscode').fill(code.toLowerCase());
	await button(dialog, 'Weiter').click();
	return dialog;
}
// Ann has made an organisation, and Bob is in it. Both have their keys.
async function pair() {
	const ann = await person();
	const bob = await person();
	await create(ann.page);
	const org = await ServerOrg.of(ann.who);
	await org.add(bob.who);
	await askForSync(bob.page);
	const hasKeys = async () =>
		(await org.members()).filter(({ key }) => key).length === 2 &&
		!!(await ann.who.org(org.id)).orgKey?.own;
	await expect.poll(hasKeys, { timeout: 15_000 }).toBe(true);
	await askForSync(ann.page);
	return { ann, bob, org };
}

// As a pass would find them, while the lock of the passes lets no other one begin
const plantWarnings = (page: Page, org: string, warnings: object[]) =>
	page.evaluate(
		([warnings, id]) =>
			new Promise<void>((done) => {
				void navigator.locks.request('wirelock-orgs', async () => {
					await chrome.storage.local.set({
						'srv:orgReport': { warnings, waiting: [id], stale: [] },
					});
					done();
					await new Promise(() => {});
				});
			}),
		[warnings, org] as const
	);

test('goes from a new organisation to an entry which the invited person sees', async () => {
	const ann = await person();
	const bob = await person();
	await create(ann.page);
	await button(ann.page, 'Mitglied einladen').click();
	let dialog = dialogOf(ann.page);
	await field(dialog, 'E-Mail').fill(bob.who.email);
	// There is none yet
	await expect(field(dialog, 'Team')).toHaveCount(0);
	// Closed meanwhile, nobody would ever see the code
	const release = ann.who.line.hold(/\/invites$/);
	await button(dialog, 'Code erzeugen').click();
	await ann.page.keyboard.press('Escape');
	await expect(dialog).toBeVisible();
	release();
	await expect(heading(dialog, `Code für ${bob.who.email}`)).toBeVisible();
	const code = await dialog.locator('[data-code]').innerText();
	expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
	await ann.page
		.context()
		.grantPermissions(['clipboard-read', 'clipboard-write']);
	const copied = () =>
		ann.page.evaluate(() => navigator.clipboard.readText());
	await button(dialog, 'Code kopieren').click();
	await expect.poll(copied).toBe(code);
	await button(dialog, 'Code und Adresse kopieren').click();
	await expect
		.poll(copied)
		.toBe(
			`WireLock-Server: ${ann.who.line.origin}\nEinladungscode: ${code}`
		);
	expect(await everything(ann.page)).not.toContain(code);
	await button(dialog, 'Fertig').click();
	await expect(memberRow(ann.page, bob.who.email)).toBeVisible();
	await expect(ann.page.getByText(code)).toHaveCount(0);

	// Declining costs nothing
	dialog = await enter(bob.page, code);
	await expect(heading(dialog, 'Firma lädt dich ein')).toBeVisible();
	await expect(dialog).toContainText('Du kommst als Mitglied dazu.');
	await expect(dialog).toContainText('Admins können deinen Zugang nicht');
	await expect(dialog).toContainText('Der Code gilt weiter');
	expect(await everything(bob.page)).not.toContain(code);
	await button(dialog, 'Ablehnen').click();
	await expect(dialog).toBeHidden();
	dialog = await enter(bob.page, code);
	await button(dialog, 'Beitreten').click();
	await expect(heading(dialog, 'Du bist dabei')).toBeVisible();
	await button(dialog, 'WireLock öffnen').click();
	await expect(heading(bob.page, 'Firma')).toBeVisible();
	// Used up
	dialog = await enter(bob.page, code);
	await expect(dialog).toContainText('Der Code ist falsch, abgelaufen');
	await bob.page.keyboard.press('Escape');

	const org = await ServerOrg.of(ann.who);
	const hasKey = async () =>
		(await org.members()).every(({ key }) => key) &&
		!!(await ann.who.org(org.id)).orgKey?.own;
	await expect.poll(hasKey, { timeout: 15_000 }).toBe(true);
	await org.share('Gemeinsam', 'Erste', bob.who, 'write');
	await askForSync(bob.page);
	await inMenu(bob.page, /^Alle Einträge/);
	await expect(row(bob.page, 'Erste')).toBeVisible();
});

test('withdraws an invitation, whose code is worth nothing then', async () => {
	const ann = await person();
	const bob = await person();
	await create(ann.page);
	const code = await (await ServerOrg.of(ann.who)).invite(bob.who.email);
	await inMenu(ann.page, /^Alle Einträge/);
	await inMenu(ann.page, 'Organisation');
	// The table scrolls in a small window, not the page
	await expect(memberRow(ann.page, bob.who.email)).toBeVisible();
	await ann.page.setViewportSize({ width: 400, height: 860 });
	await expect
		.poll(() =>
			ann.page.evaluate(() => document.documentElement.scrollWidth)
		)
		.toBe(400);
	await ann.page.setViewportSize({ width: 1440, height: 900 });
	await button(
		ann.page,
		`Einladung für ${bob.who.email} zurückziehen`
	).click();
	await expect(memberRow(ann.page, bob.who.email)).toHaveCount(0);
	await expect(
		ann.page.getByText('Im Moment ist keine Einladung offen.')
	).toBeVisible();
	expect(
		await ann.page.evaluate(() => document.activeElement?.tagName)
	).not.toBe('BODY');
	const dialog = await enter(bob.page, code);
	await expect(dialog).toContainText('Der Code ist falsch, abgelaufen');
});

test('confirms an admin with the fingerprint, and removes them later', async () => {
	const { ann, bob, org } = await pair();
	await org.share('Gemeinsam', 'Erste', bob.who, 'write');
	await askForSync(ann.page);
	await inMenu(bob.page, 'Organisation');
	const told = await printOf(bob.page, 'Dein Schlüssel').innerText();
	expect(told).toMatch(print);

	await inMenu(ann.page, 'Organisation');
	const mine = memberRow(ann.page, bob.who.email);
	await expect(mine).toContainText('nicht verglichen');
	await button(mine, /verwalten$/).click();
	const dialog = dialogOf(ann.page);
	await expect(printOf(dialog, 'Fingerabdruck')).toHaveText(told);
	await expect(dialog).toContainText('beweisen nichts');
	await field(dialog, 'Rolle').selectOption('admin');
	await expect(dialog).toContainText('erst, wenn ihn jemand mit diesem');
	await button(dialog, 'Speichern').click();
	await expect(dialog).toContainText('Es fehlt noch der Vergleich');
	const accept = button(dialog, ACCEPT);
	await expect(accept).toBeVisible();
	await expect(accept).not.toBeFocused();
	await expect(printOf(dialog, 'Fingerabdruck').first()).toHaveText(told);
	const holds = async () => !!(await bob.who.org(org.id)).orgKey?.own;
	expect(await holds()).toBe(false);
	// Whose turn it is, where only the warnings are too
	await askForSync(bob.page);
	await bob.page.evaluate(() => (location.hash = 'keys'));
	await expect(
		bob.page.getByRole('heading', { name: 'Schlüssel prüfen', exact: true })
	).toBeFocused();
	await expect(bob.page.getByRole('main')).toContainText(
		'Lies ihm dafür deinen Fingerabdruck vor.'
	);
	await expect(accept).toHaveAccessibleName(
		`Verglichen, annehmen: ${bob.who.email}, Firma`
	);
	await accept.click();
	await expect(button(dialog, 'Schließen').last()).toBeFocused();
	await expect.poll(holds, { timeout: 15_000 }).toBe(true);
	await expect(accept).toBeHidden();
	await ann.page.keyboard.press('Escape');
	await expect(memberRow(ann.page, bob.who.email)).toContainText('Admin');
	await expect(memberRow(ann.page, bob.who.email)).not.toContainText(
		'nicht verglichen'
	);

	await button(memberRow(ann.page, bob.who.email), /verwalten$/).click();
	await button(dialog, 'Aus der Organisation entfernen').click();
	const removal = dialogOf(ann.page).filter({ hasText: 'entfernen?' });
	await expect(removal).toContainText('Gemeinsam');
	await expect(removal).toContainText('Alle offenen Einladungen');
	await expect(removal).toContainText('Es kann weitere geben');
	await expect(removal).not.toContainText('Provisioner');
	await expect(button(removal, 'Abbrechen')).toBeFocused();
	await removal.getByText('Danach die Einträge zeigen').click();
	await button(removal, 'Entfernen').click();
	const entries = dialogOf(ann.page);
	await expect(entries.getByRole('listitem')).toHaveText(['Erste']);
	await expect(
		entries.getByText('Diese Einträge konnte die Person')
	).toBeFocused();
	await button(entries, 'Schließen').first().click();
	await expect(memberRow(ann.page, bob.who.email)).toHaveCount(0);
	await expect(heading(ann.page, 'Firma')).toBeFocused();
});

test('warns of a changed key everywhere, and takes only the one it has shown', async () => {
	const { ann, bob, org } = await pair();
	await inMenu(bob.page, 'Organisation');
	const before = await printOf(bob.page, 'Dein Schlüssel').innerText();
	await inMenu(ann.page, 'Organisation');
	await expect(memberRow(ann.page, bob.who.email)).toBeVisible();
	await inMenu(ann.page, /^Alle Einträge/);
	const first = await org.swapKey(bob.who);
	await inMenu(ann.page, 'Organisation');
	await expect(memberRow(ann.page, bob.who.email)).toContainText('geändert', {
		timeout: 15_000,
	});

	// In the member's view, with both
	await button(memberRow(ann.page, bob.who.email), /verwalten$/).click();
	const dialog = dialogOf(ann.page);
	await expect(printOf(dialog, 'Bisher')).toHaveText(before);
	await expect(printOf(dialog, 'Jetzt nennt der Server')).toHaveText(first);
	await expect(button(dialog, ACCEPT)).not.toBeFocused();
	await ann.page.keyboard.press('Escape');

	// From the popup, too
	const popup = await openPopup(
		ann.page.context(),
		new URL(ann.page.url()).host
	);
	await field(popup, 'Master-Passwort')
		.fill(PASSWORD, { timeout: 1_000 })
		.then(() => button(popup, 'Entsperren').click())
		.catch(() => {});
	await expect(
		popup.getByText('Bei einem Schlüssel stimmt').last()
	).toBeVisible();
	await button(popup, 'Prüfen').click();
	await expect(heading(ann.page, 'Schlüssel prüfen')).toBeVisible();
	const main = ann.page.getByRole('main');
	await expect(printOf(main, 'Bisher')).toHaveText(before);
	await expect(printOf(main, 'Jetzt nennt der Server')).toHaveText(first);

	// The server names a third one while the first is compared
	const second = await org.swapKey(bob.who);
	await askForSync(ann.page);
	await expect(main).toContainText('Inzwischen nennt der Server etwas', {
		timeout: 15_000,
	});
	await expect(button(main, ACCEPT)).toHaveCount(0);
	await expect(printOf(main, 'Jetzt nennt der Server')).toHaveText(first);
	await button(main, 'Neuen Stand zeigen').click();
	await expect(printOf(main, 'Jetzt nennt der Server')).toHaveText(second);
	await expect(button(main, ACCEPT)).not.toBeFocused();

	// By keyboard
	await button(main, ACCEPT).focus();
	await ann.page.keyboard.press('Enter');
	await expect(main).toContainText('Im Moment fragt WireLock hier nichts.');
	await expect(heading(ann.page, 'Schlüssel prüfen')).toBeFocused();
	await inMenu(ann.page, 'Organisation');
	await expect(memberRow(ann.page, bob.who.email)).not.toContainText(
		'geändert'
	);
});

test('says each reason in words of its own, and to a manager what to do', async () => {
	const { ann, org } = await pair();
	const key = { keyId: 9, publicKey: 'A'.repeat(42) + 'E' };
	const vault = { id: 'V'.repeat(21) + 'A', version: 2, hash: 'h' };
	const member = (await org.members()).find(
		({ email }) => email !== ann.who.email
	)!.id;
	const of = (reason: string, more: object = {}) => ({
		...{ org: org.id, reason },
		...more,
	});
	const cases: [object, string, string | null][] = [
		[of('changed', { member, key }), 'hat einen anderen', 'Verglichen'],
		[of('changed', { member }), 'Der Server nennt zwei', null],
		[of('changed', { key }), 'Die Organisation hat einen', 'Verglichen'],
		[of('changed'), 'Organisation passt nicht mehr', null],
		[of('confirm', { member, key }), 'Vergleiche den', 'Verglichen'],
		[of('confirm', { key }), 'Schlüssel der Organisation', 'Verglichen'],
		[of('own', { key }), 'anderen Schlüssel für dich', 'Verglichen'],
		[of('own'), 'in dieser Organisation fehlt', 'Neuen Schlüssel'],
		[of('pins', { key }), 'fehlt etwas auf dem Server', 'Verglichen'],
		[of('sender'), 'den WireLock nicht kennt', null],
		[of('closed'), 'öffnet sich nicht', null],
		[of('vaultKey', { vault }), 'anderen Schlüssel', 'Nachgefragt'],
		[of('vaultOlder', { vault }), 'älteren Schlüssel', 'Nachgefragt'],
		[of('forged', { member, key }), 'für den Provisioner', null],
	];
	await inMenu(ann.page, 'Organisation');
	await expect(memberRow(ann.page, ann.who.email)).toBeVisible();
	await plantWarnings(
		ann.page,
		org.id,
		cases.map(([warning]) => warning)
	);
	await button(ann.page, 'Prüfen').first().click();
	const all = ann.page.locator('[data-warning]');
	await expect(all).toHaveCount(cases.length);
	for (const [n, [, text, action]] of cases.entries()) {
		await expect(all.nth(n)).toContainText(text);
		const accept = button(
			all.nth(n),
			/^(Verglichen, annehmen|Nachgefragt, annehmen|Neuen Schlüssel anlegen): /
		);
		await expect(accept).toHaveCount(action ? 1 : 0);
		if (action) await expect(accept).toContainText(action);
	}
	await expect(all.nth(11)).toContainText(
		'Seine Kennung beginnt mit VVVVVVVV'
	);
	await expect(all.nth(11)).toContainText(
		'jemanden, der diesen Tresor verwaltet'
	);
	// The lock is still taken, as by a renewal in another window
	await button(all.nth(4), ACCEPT).click();
	await expect(all.nth(4)).toContainText('Du kannst weitermachen');
	expect(await button(all.nth(5), ACCEPT).isEnabled()).toBe(true);
});

test('sets up a provisioner, gives it the key by itself, and removes it', async () => {
	const { ann, bob, org } = await pair();
	const { page } = ann;
	await inMenu(page, 'Organisation');
	const openSettings = () =>
		page.getByRole('tab', { name: 'Einstellungen', exact: true }).click();
	await openSettings();
	const settings = page.locator('[data-provisioner]');
	await expect(settings).toContainText('nicht eingerichtet');
	await button(settings, 'Einrichten: Provisioner').click();
	const dialog = dialogOf(page);
	await expect(dialog).toContainText('alle Tresore der Organisation öffnen');
	await expect(dialog).toContainText('Erfindet er ein Mitglied');
	await expect(dialog).toContainText(
		'Besser nicht auf dem Rechner des WireLock-Servers'
	);
	await button(dialog, 'Zugang erstellen').click();
	const shown = dialog.locator('[data-access]');
	await expect(shown).toBeVisible();
	const access = await shown.innerText();
	const { origin } = ann.who.line;
	await expect(dialog.locator('[data-commands]')).toContainText(
		`docker compose run --rm provisioner provision init --server ${origin} --key-file /data/provisioner.json`
	);
	await page
		.context()
		.grantPermissions(['clipboard-read', 'clipboard-write']);
	await button(dialog, 'Zugang kopieren').click();
	await expect
		.poll(() => page.evaluate(() => navigator.clipboard.readText()))
		.toBe(access);
	// Neither the access nor its secret stay here to be read
	const kept = await everything(page);
	for (const part of [access, access.split('.')[4]])
		expect(kept).not.toContain(part);
	await button(dialog, 'Fertig').click();
	await expect(page.getByText(access)).toHaveCount(0);
	await expect(settings).toContainText('wartet auf den Start');
	await expect(
		button(settings, 'Neuer Zugang für den Provisioner')
	).toBeFocused();

	// Another access, which is used while its dialog is still open. No pass goes on here
	// for now.
	await plantWarnings(page, org.id, []);
	await button(settings, 'Neuer Zugang für den Provisioner').click();
	await button(dialog, 'Zugang erstellen').click();
	await expect(shown).not.toHaveText(access);
	const second = await shown.innerText();
	const folder = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const file = ['--key-file', join(folder, 'key.json')];
	const init = wirelock(['init', '--server', origin, ...file], second);
	expect(await init.code).toBe(0);
	expect(init.said.text).not.toContain(second);
	await askForSync(page);
	await expect(settings).toContainText('wartet auf den Schlüssel');
	await button(dialog, 'Fertig').click();
	await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
	// What another admin sees of it, who has not made the access
	const { id: member, key } = (await org.members()).find(
		({ service }) => service
	)!;
	const of = (reason: string) => ({ org: org.id, reason, member, key });
	await page.evaluate(
		(warnings) =>
			chrome.storage.local.set({
				'srv:orgReport': { warnings, waiting: [], stale: [] },
			}),
		[of('confirm'), of('changed')]
	);
	await page.evaluate(() => (location.hash = 'keys'));
	const [confirm, changed] = [0, 1].map((n) =>
		page.locator('[data-warning]').nth(n)
	);
	await expect(confirm).toContainText('Schlüssel des Provisioners');
	expect(init.said.text).toContain(
		await printOf(confirm, 'Fingerabdruck').innerText()
	);
	await expect(button(confirm, ACCEPT)).toBeVisible();
	await expect(changed).toContainText('falschen Schlüssel');
	await expect(button(changed, ACCEPT)).toHaveCount(0);

	// The page which has made it needs no click
	await page.reload();
	await inMenu(page, 'Organisation');
	await expect(memberRow(page, ann.who.email)).toBeVisible();
	await expect(page.locator('[data-member]')).toHaveCount(2);
	await openSettings();
	const comesTo = (text: string) =>
		expect(async () => {
			await askForSync(page);
			await expect(settings).toContainText(text, { timeout: 2000 });
		}).toPass({ timeout: 20_000 });
	await comesTo('noch nicht gemeldet');
	const service = wirelock([...file, '--interval', '1']);
	await expect.poll(() => service.said.text).toContain('Ready');
	await comesTo('Zuletzt gesehen');

	// Whoever could get at it keeps what it gets
	const { id: admin } = (await org.members()).find(
		({ email }) => email === bob.who.email
	)!;
	const about = `orgs/${org.id}/members/${admin}`;
	await ann.who.ask('PATCH', about, { role: 'admin' });
	await askForSync(page);
	await page.getByRole('tab', { name: 'Mitglieder', exact: true }).click();
	await expect(memberRow(page, bob.who.email)).toContainText('Admin');
	await button(memberRow(page, bob.who.email), /verwalten$/).click();
	await button(dialog, 'Aus der Organisation entfernen').click();
	await expect(dialog).toContainText('die Schlüsseldatei des Provisioners');
	await button(dialog, 'Abbrechen').click();
	await openSettings();

	await button(settings, 'Entfernen: Provisioner').click();
	await expect(dialog).toContainText('Schlüsseldatei');
	await button(dialog, 'Entfernen').click();
	await expect(settings).toContainText('nicht eingerichtet');
	await expect
		.poll(() => page.evaluate(() => document.activeElement?.tagName))
		.not.toBe('BODY');
	expect(await service.code).toBe(3);
	await page.getByRole('tab', { name: 'Protokoll' }).click();
	await expect(
		page
			.locator('[data-event]')
			.filter({ hasText: 'Zugang benutzt und eingerichtet' })
	).toContainText('Provisioner');
	await rm(folder, { recursive: true });
});

test('says that the server hides whose provisioner it is, with and without its answer', async () => {
	const { ann, org } = await pair();
	const { page } = ann;
	await inMenu(page, 'Organisation');
	const tab = (name: string) => page.getByRole('tab', { name, exact: true });
	const settings = page.locator('[data-provisioner]');
	await tab('Einstellungen').click();
	await expect(settings).toContainText('nicht eingerichtet');
	const dialog = dialogOf(page);
	await button(settings, 'Einrichten: Provisioner').click();
	await button(dialog, 'Zugang erstellen').click();
	const access = await dialog.locator('[data-access]').innerText();
	await button(dialog, 'Fertig').click();
	// No pass goes on here from now on
	await plantWarnings(page, org.id, []);
	const folder = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const file = ['--key-file', join(folder, 'key.json')];
	const { origin } = ann.who.line;
	const init = wirelock(['init', '--server', origin, ...file], access);
	expect(await init.code).toBe(0);
	await rm(folder, { recursive: true });
	await page.evaluate(
		(id) =>
			chrome.storage.local.set({
				'srv:orgReport': {
					...{ warnings: [], waiting: [], stale: [] },
					unproven: [id],
				},
			}),
		org.id
	);
	const HIDDEN = 'Der Server sagt gerade nicht';
	await askForSync(page);
	await expect(settings).toContainText(HIDDEN);
	await expect(button(settings, 'Entfernen: Provisioner')).toBeVisible();
	// Opened anew, and the server keeps this to itself
	ann.who.line.losesAnswer = /\/provisioner$/;
	await tab('Protokoll').click();
	await tab('Einstellungen').click();
	await expect(settings).toContainText(HIDDEN);
	await expect(settings).toContainText('wartet auf den Schlüssel');
	await expect(settings.getByRole('button')).toHaveCount(0);
});

test('names the person of a warning once the server answers again', async () => {
	const { ann, bob, org } = await pair();
	const people = await org.members();
	const { id, key } = people.find(({ email }) => email === bob.who.email)!;
	ann.who.line.losesAnswer = /\/members$/;
	const warning = { org: org.id, reason: 'confirm', member: id, key };
	await plantWarnings(ann.page, org.id, [warning]);
	await ann.page.evaluate(() => (location.hash = 'keys'));
	const shown = ann.page.locator('[data-warning]');
	await expect(shown).toContainText('Ein Mitglied');
	ann.who.line.losesAnswer = undefined;
	await askForSync(ann.page);
	await expect(shown).toContainText(bob.who.email);
});

test('leaves only after a question about what was never sent', async () => {
	const { ann, bob, org } = await pair();
	const id = await org.share('Gemeinsam', 'Erste', bob.who, 'write');
	await askForSync(bob.page);
	await expect(row(bob.page, 'Erste')).toBeVisible();
	// With the right known, the form would offer the own vault
	bob.who.line.cut();
	await bob.page.locator('[data-vault]').last().click();
	await bob.page.locator('[data-new]').click();
	const form = dialogOf(bob.page);
	await form
		.getByLabel('Art des Eintrags')
		.getByText('Notiz', { exact: true })
		.click();
	await field(form, 'Titel').fill('Nur hier');
	await button(form, 'Speichern').click();
	await expect(row(bob.page, 'Nur hier')).toBeVisible();
	await org.setRight(id, bob.who, 'read');
	bob.who.line.mend();

	await inMenu(bob.page, 'Organisation');
	await button(bob.page, 'Organisation verlassen').click();
	const dialog = dialogOf(bob.page);
	await expect(button(dialog, 'Abbrechen')).toBeFocused();
	await expect(dialog).toContainText('Gemeinsam');
	await button(dialog, 'Verlassen').click();
	await expect(dialog).toContainText('1 Änderung in diesen Tresoren ist');
	await expect(button(dialog, 'Abbrechen')).toBeFocused();
	expect(await org.members()).toHaveLength(2);
	await button(dialog, 'Trotzdem verlassen').click();
	await expect(dialog).toBeHidden({ timeout: 15_000 });
	expect(await org.members()).toHaveLength(1);
	await inMenu(bob.page, /^Alle Einträge/);
	await expect(row(bob.page, 'Nur hier')).toHaveCount(0);
	await expect(row(bob.page, 'Erste')).toHaveCount(0);

	// The last owner cannot
	await inMenu(ann.page, 'Organisation');
	await button(ann.page, 'Organisation verlassen').click();
	await button(dialogOf(ann.page), 'Verlassen').click();
	await expect(dialogOf(ann.page)).toContainText(
		'Mache zuerst eine andere Person zum Inhaber.'
	);
});

test('offers the code of the first start once WireLock is open', async () => {
	const ann = await person();
	await create(ann.page);
	const org = await ServerOrg.of(ann.who);
	const has = async () => !!(await ann.who.org(org.id)).orgKey?.own;
	await expect.poll(has, { timeout: 15_000 }).toBe(true);
	const team = await org.addTeam('Technik');
	const email = `${crypto.randomUUID()}@example.com`;
	const code = await org.invite(email, team.id);

	const line = await Line.open();
	lines.push(line);
	const page = await launch();
	await startSetup(page);
	await page
		.getByRole('radio', { name: 'Eigener Server' })
		.check({ force: true });
	await button(page, 'Weiter').click();
	await field(page, 'Server-Adresse').fill(line.origin);
	await button(page, 'Weiter').click();
	await button(page, 'Konto anlegen').click();
	await field(page, 'E-Mail').fill(email);
	await field(page, 'Login-Passwort').fill(LOGIN_PASSWORD);
	await field(page, 'Einladungscode (falls du einen hast)').fill(code);
	await button(page, 'Konto anlegen').click();
	await field(page, 'Master-Passwort').fill(PASSWORD);
	await field(page, 'Wiederholen').fill(PASSWORD);
	await button(page, 'Weiter').click();
	await readRecoveryKey(page);
	await page
		.getByText('Ich habe den Key an einem sicheren Ort abgelegt.')
		.click();
	await button(page, 'WireLock öffnen').click();
	const dialog = dialogOf(page);
	await expect(heading(dialog, 'Firma lädt dich ein')).toBeVisible();
	await expect(dialog).toContainText('Du kommst ins Team „Technik“');
	expect(await everything(page)).not.toContain(code);
	// Ann's browser is open, so nobody has to wait for long
	await button(dialog, 'Beitreten').click();
	await expect(heading(dialog, 'Gleich hast du Zugriff')).toBeVisible();
	await expect(dialog).toContainText('Deine privaten Tresore');
	await button(dialog, 'WireLock öffnen').click();
	await expect(heading(page, 'Firma')).toBeVisible();
});

test('finds one of 500 members', async () => {
	const ann = await person();
	await create(ann.page);
	const org = await ServerOrg.of(ann.who);
	await org.fill(500);
	await inMenu(ann.page, /^Alle Einträge/);
	const { paths } = ann.who.line;
	paths.length = 0;
	await inMenu(ann.page, 'Organisation');
	await expect(ann.page.getByText('501 Mitglieder')).toBeVisible();
	expect(await ann.page.getByRole('row').count()).toBeLessThan(110);
	expect(paths.filter((path) => path.includes('members'))).toHaveLength(1);
	await ann.page
		.getByRole('searchbox', { name: 'Mitglieder durchsuchen' })
		.fill('Person 437');
	await expect(memberRow(ann.page, 'Person 437')).toBeVisible();
	await expect(memberRow(ann.page, 'Person 4')).toHaveCount(1);
});
