// Somebody has lost the master password and the recovery key, and an admin of the
// organisation gives the access back: with two people, each in browsers of their own
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '@wirelock/client';
import {
	PASSWORD,
	launchExtension,
	openApp,
	openPopup,
	readRecoveryKey,
} from './helpers';
import {
	LOGIN_PASSWORD,
	Line,
	ServerAccount,
	ServerOrg,
	ageSessions,
} from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

// Several browsers each
test.describe.configure({ mode: 'default' });

const NEW_PASSWORD = 'battery staple 2';
const READ_ONLY = /^Nur zum Lesen offen: /;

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
	await person.useToken(page, await person.signIn());
	await page.evaluate(() =>
		chrome.storage.local.set({ savingMethod: 'server' })
	);
	await page.reload();
	return page;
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
	page.getByRole('navigation').getByRole('button', { name }).first().click();
const row = (page: Page, title: string) =>
	page
		.getByRole('region', { name: 'Liste' })
		.locator('li button[data-row]')
		.filter({ has: page.getByText(title, { exact: true }) });
const printOf = (at: Page | Locator, label: string) =>
	at.locator(`[data-print="${label}"] code`);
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
async function unlock(page: Page, password = PASSWORD) {
	await field(page, 'Master-Passwort').fill(password);
	await button(page, 'Entsperren').click();
	await expect(button(page, 'Sperren')).toBeVisible();
}
async function toKeys(page: Page) {
	await page.evaluate(() => (location.hash = 'keys'));
	await expect(heading(page, 'Schlüssel prüfen')).toBeVisible();
}

const accountPrint = async (page: Page) => {
	await inMenu(page, 'Einstellungen');
	return printOf(page, 'Prüfzeichen deines Kontos').innerText();
};
async function openOld(page: Page, secret = PASSWORD) {
	const old = page.locator('[data-old-access]');
	await field(page, 'Altes Master-Passwort oder alter Recovery-Key').fill(
		secret
	);
	await button(old, 'Öffnen').click();
	await expect(old).toHaveCount(0, { timeout: 20_000 });
}
const note = (title: string) => ({
	...{ type: 'note' as const, title, content: '' },
	...{ parentId: null, createdAt: 1 },
});

interface Pair {
	ann: ServerAccount;
	bob: ServerAccount;
	annPage: Page;
	bobPage: Page;
}
// Ann owns the organisation, whose admins restore access. Bob has compared its key, and
// so his own is there for them.
async function begin(switchOn?: (ann: Page) => Promise<void>) {
	const ann = await ServerAccount.create();
	people.push(ann);
	const bob = await ServerAccount.create();
	people.push(bob);
	const annPage = await open(ann);
	await unlock(annPage);
	const bobPage = await open(bob);
	await unlock(bobPage);
	const org = await joinIn({ ann, bob, annPage, bobPage }, 'Firma', switchOn);
	return { ann, bob, org, annPage, bobPage };
}
async function joinIn(
	{ ann, bob, annPage, bobPage }: Pair,
	name: string,
	switchOn?: (ann: Page) => Promise<void>
): Promise<ServerOrg> {
	const org = await ServerOrg.create(ann, name);
	await org.add(bob);
	await askForSync(annPage);
	await askForSync(bobPage);
	const hasKeys = async () =>
		(await org.members()).filter(({ key }) => key).length === 2 &&
		!!(await ann.org(org.id)).orgKey?.own;
	await expect.poll(hasKeys, { timeout: 15_000 }).toBe(true);
	await askForSync(annPage);
	if (switchOn) await switchOn(annPage);
	else await org.allowRecovery();
	await toKeys(bobPage);
	const accept = button(bobPage, /^Verglichen, annehmen: /);
	await synced(bobPage, () => expect(accept).toBeVisible({ timeout: 1_000 }));
	await accept.click();
	await expect
		.poll(async () => (await bob.org(org.id)).recoverable, {
			timeout: 15_000,
		})
		.toBe(true);
	return org;
}

// From the lock screen to a request. Returns the characters to compare.
async function askForHelp(page: Page, password = NEW_PASSWORD) {
	await button(page, 'Recovery-Key verwenden').click();
	await button(page, 'Ich habe auch den Recovery-Key nicht mehr').click();
	return fillHelp(page, password);
}
async function fillHelp(page: Page, password: string) {
	await expect(heading(page, 'Ein Admin kann dir helfen')).toBeFocused();
	await field(page, 'Neues Master-Passwort').fill(password);
	await field(page, 'Wiederholen').fill(password);
	await field(page, 'Login-Passwort').fill(LOGIN_PASSWORD);
	await button(page, 'Weiter').click();
	await readRecoveryKey(page);
	await page
		.getByText('Ich habe den Key an einem sicheren Ort abgelegt.')
		.click();
	await button(page, 'Anfrage senden').click();
	await expect(
		heading(page, 'Ein Admin gibt deinen Zugang frei')
	).toBeFocused();
	return printOf(page, 'Prüfzeichen dieses Geräts').innerText();
}
async function openRequest(page: Page, email: string): Promise<Locator> {
	await inMenu(page, 'Organisation');
	const list = page.locator('[data-recoveries]');
	await synced(page, () => expect(list).toBeVisible({ timeout: 1_000 }));
	await expect(list).toContainText(email);
	await button(list, /^Prüfen: /).click();
	return dialogOf(page);
}
async function release(page: Page, email: string, told: string) {
	const dialog = await openRequest(page, email);
	await expect(printOf(dialog, 'Prüfzeichen dieser Anfrage')).toHaveText(
		told
	);
	await expect(button(dialog, 'Zugang freigeben')).toBeDisabled();
	await dialog.getByText('Wir haben am Telefon verglichen').click();
	await button(dialog, 'Zugang freigeben').click();
	await expect(dialog).toBeHidden({ timeout: 15_000 });
	await expect(page.locator('[data-recoveries]')).toHaveCount(0);
}

test('gives the access back, and the old password opens the private vaults', async () => {
	const { bob, org, annPage, bobPage } = await begin(async (page) => {
		await inMenu(page, 'Organisation');
		await page.getByRole('tab', { name: 'Einstellungen' }).click();
		const on = button(
			page,
			'Einschalten: Admins können Zugänge wiederherstellen'
		);
		await on.focus();
		await page.keyboard.press('Enter');
		const dialog = dialogOf(page);
		await expect(dialog).toContainText('dessen ganzes Konto übernehmen');
		await expect(button(dialog, 'Abbrechen')).toBeFocused();
		await button(dialog, 'Einschalten').click();
		await expect(dialog).toBeHidden();
		await expect(
			button(page, 'Ausschalten: Admins können Zugänge wiederherstellen')
		).toBeVisible();
	});
	await bob.add([note('Privates')]);
	await org.share('Gemeinsam', 'Erste', bob, 'write');
	await inMenu(bobPage, /^Alle Einträge/);
	await synced(bobPage, async () => {
		await expect(row(bobPage, 'Erste')).toBeVisible({ timeout: 1_000 });
		await expect(row(bobPage, 'Privates')).toBeVisible({ timeout: 1_000 });
	});
	await button(bobPage, 'Sperren').click();

	// The login password is known to the server, and never becomes the other one
	await button(bobPage, 'Recovery-Key verwenden').click();
	await button(bobPage, 'Ich habe auch den Recovery-Key nicht mehr').click();
	await field(bobPage, 'Neues Master-Passwort').fill(LOGIN_PASSWORD);
	await field(bobPage, 'Wiederholen').fill(LOGIN_PASSWORD);
	await field(bobPage, 'Login-Passwort').fill(LOGIN_PASSWORD);
	await expect(button(bobPage, 'Weiter')).toBeDisabled();
	await button(bobPage, 'Zurück').click();
	const told = await askForHelp(bobPage);
	expect(told).toMatch(/^[0-9A-F ]{39}$/);

	// A closed window loses nothing, and the popup leads back
	const context = bobPage.context();
	const popup = await openPopup(context, new URL(bobPage.url()).host);
	await bobPage.close();
	const [again] = await Promise.all([
		context.waitForEvent('page'),
		button(popup, 'Deine Anfrage an die Admins ansehen').click(),
	]);
	await again.setViewportSize({ width: 1440, height: 900 });
	await expect(printOf(again, 'Prüfzeichen dieses Geräts')).toHaveText(told);
	await expect(again.locator('[data-asked]')).toContainText('Wartet auf');

	await release(annPage, bob.email, told);
	await button(again, 'Jetzt nachsehen').click();
	await expect(heading(again, 'Dein Zugang ist freigegeben')).toBeFocused({
		timeout: 15_000,
	});
	await again.keyboard.press('Tab');
	await again.keyboard.press('Enter');
	await unlock(again, NEW_PASSWORD);
	await expect(row(again, 'Erste')).toBeVisible({ timeout: 20_000 });
	await expect(row(again, 'Privates')).toHaveCount(0);

	// By keyboard
	await inMenu(again, 'Gesperrte private Tresore: 1');
	const old = field(again, 'Altes Master-Passwort oder alter Recovery-Key');
	await old.fill('not the old one');
	await again.keyboard.press('Enter');
	await expect(again.locator('[data-old-access]')).toContainText(
		'Das öffnet keinen deiner alten Schlüssel.',
		{ timeout: 15_000 }
	);
	await old.fill(PASSWORD);
	await again.keyboard.press('Enter');
	await expect(again.locator('[data-old-access]')).toHaveCount(0, {
		timeout: 20_000,
	});
	await expect(heading(again, 'Schlüssel prüfen')).toBeFocused();
	await inMenu(again, /^Alle Einträge/);
	await expect(row(again, 'Privates')).toBeVisible();

	// The old one is worth nothing any more
	await button(again, 'Sperren').click();
	await field(again, 'Master-Passwort').fill(PASSWORD);
	await button(again, 'Entsperren').click();
	await expect(
		again.getByText('Das Master-Passwort stimmt nicht.')
	).toBeVisible();
	await unlock(again, NEW_PASSWORD);
	await expect(row(again, 'Privates')).toBeVisible();
});

test('asks on a new device before it takes the keys which came back', async () => {
	const { bob, org, annPage, bobPage } = await begin();
	await bob.add([note('Privates')]);
	await org.share('Gemeinsam', 'Erste', bob, 'write');
	await button(bobPage, 'Sperren').click();
	const told = await askForHelp(bobPage);
	await release(annPage, bob.email, told);
	const orgPrint = await printOf(
		annPage,
		'Schlüssel der Organisation'
	).innerText();

	const other = await open(bob);
	await unlock(other, NEW_PASSWORD);
	await toKeys(other);
	const accept = button(other, /^(Verglichen|Nachgefragt), annehmen: /);
	await synced(other, () => expect(accept).toBeVisible({ timeout: 1_000 }));
	const warning = other.locator('[data-warning]');
	await expect(warning).toContainText(
		'Ein Admin hat dir deinen Schlüssel zurückgegeben'
	);
	await expect(warning).toContainText(orgPrint);
	await inMenu(other, /^Alle Einträge/);
	await expect(row(other, 'Erste')).toHaveCount(0);
	// Usual after a recovery, so no alarm
	const notice = other.locator('[data-notice]');
	await expect(notice).toContainText(
		'Ein Schlüssel wartet auf deine Bestätigung.'
	);
	await expect(notice).toContainText(
		'Das ist nach einer Wiederherstellung normal.'
	);
	const problem = other.getByText('Abgleich gestört');
	await expect(
		other.locator('header').getByText('Schlüssel prüfen')
	).toBeVisible();
	await expect(problem).toHaveCount(0);
	await inMenu(other, 'Einstellungen');
	await expect(other.getByText('verbunden', { exact: true })).toBeVisible();
	await expect(problem).toHaveCount(0);

	// The old password would hand over the private vaults: not before the characters of
	// the device which made the access were looked at
	await toKeys(other);
	const compare = other.locator('[data-compare]');
	await expect(
		field(other, 'Altes Master-Passwort oder alter Recovery-Key')
	).toHaveCount(0);
	await expect(printOf(compare, 'Prüfzeichen des neuen Zugangs')).toHaveText(
		told
	);
	await expect(button(compare, 'Weiter')).toBeDisabled();
	await compare.getByText('Auf dem anderen Gerät stehen dieselben').click();
	await button(compare, 'Weiter').click();
	// Open here at once, also while the server gets nothing
	bob.line.refuses = /restore/;
	const secret = field(
		other,
		'Altes Master-Passwort oder alter Recovery-Key'
	);
	await secret.fill(PASSWORD);
	await secret.press('Enter');
	// This device has never had the old key, and the server could have made one up
	const question = other.locator('[data-old-question]');
	await expect(heading(question, 'Sind das deine Tresore?')).toBeFocused();
	await expect(question.locator('ul').first().locator('> li')).toHaveText([
		/^\s*Privat: ein Eintrag\s*Privates\s*$/,
	]);
	await button(question, 'Nein').click();
	await expect(
		other.getByText('Seit deinem Nein wurde nichts übernommen.')
	).toBeVisible();
	await expect(secret).toBeFocused();
	await secret.press('Enter');
	await button(question, 'Ja, das sind meine').click();
	await expect(other.locator('[data-old-access]')).toHaveCount(0, {
		timeout: 20_000,
	});
	const waits = other.locator('[data-old-here]');
	await expect(waits).toContainText('nur zum Lesen offen');
	await inMenu(other, /^Alle Einträge/);
	await expect(row(other, 'Privates')).toBeVisible();
	await inMenu(other, /^Privat /);
	await expect(other.getByText(READ_ONLY)).toBeVisible();
	await toKeys(other);
	bob.line.refuses = undefined;
	await button(waits, 'Jetzt noch einmal versuchen').click();
	await expect(waits).toHaveCount(0, { timeout: 15_000 });
	await accept.click();
	await expect(warning).toHaveCount(0, { timeout: 15_000 });
	// The keys which Bob knew came back with it, and Ann's is one of them
	await inMenu(other, /^Alle Einträge/);
	await synced(other, () =>
		expect(row(other, 'Erste')).toBeVisible({ timeout: 1_000 })
	);
	await inMenu(other, /^Privat /);
	await expect(row(other, 'Privates')).toBeVisible();
	await expect(other.getByText(READ_ONLY)).toHaveCount(0);
});

test('takes a new access of another device only after the comparison', async () => {
	const { bob, annPage, bobPage } = await begin();
	await bob.add([note('Privates')]);
	const second = await open(bob);
	await unlock(second);
	await synced(second, () =>
		expect(row(second, 'Privates')).toBeVisible({ timeout: 1_000 })
	);
	const oldPrint = await accountPrint(second);
	await button(second, 'Sperren').click();
	await button(bobPage, 'Sperren').click();
	const told = await askForHelp(bobPage);
	await release(annPage, bob.email, told);
	await button(bobPage, 'Jetzt nachsehen').click();
	await button(bobPage, 'Zum Entsperren').click();
	await unlock(bobPage, NEW_PASSWORD);
	const made = await accountPrint(bobPage);
	expect(made).toBe(told);
	expect(made).not.toBe(oldPrint);

	await bob.useToken(second, await bob.signIn());
	await second.reload();
	const compare = second.locator('[data-compare]');
	const type = async (password: string) => {
		await field(second, 'Master-Passwort').fill(password);
		await second.keyboard.press('Enter');
	};
	// Until the server's word is here, the new password is only a wrong one
	await synced(second, () =>
		expect(button(second, 'Passwort dafür vergessen?')).toBeVisible({
			timeout: 1_000,
		})
	);
	await type(NEW_PASSWORD);
	await expect(
		heading(compare, 'Vergleiche zuerst die Prüfzeichen')
	).toBeFocused();
	await expect(printOf(compare, 'Prüfzeichen des neuen Zugangs')).toHaveText(
		made
	);
	await expect(button(compare, 'Neuen Zugang übernehmen')).toBeDisabled();

	// Refused, the old password still opens what is here
	await button(compare, 'Das war ich nicht').click();
	await expect(second.getByRole('alert')).toContainText(
		'Der neue Zugang wurde nicht übernommen'
	);
	await expect(field(second, 'Master-Passwort')).toBeFocused();
	await type(PASSWORD);
	await inMenu(second, /^Alle Einträge/);
	await expect(row(second, 'Privates')).toBeVisible();
	await expect(
		second.getByText('Dein Konto hat einen neuen Zugang').first()
	).toBeAttached();
	expect(await accountPrint(second)).toBe(oldPrint);

	await button(second, 'Sperren').first().click();
	await type(NEW_PASSWORD);
	await compare.getByText('Auf dem anderen Gerät stehen dieselben').click();
	await button(compare, 'Neuen Zugang übernehmen').click();
	await expect(button(second, 'Sperren')).toBeVisible();
	expect(await accountPrint(second)).toBe(made);
	await toKeys(second);
	await openOld(second);
	await inMenu(second, /^Alle Einträge/);
	await expect(row(second, 'Privates')).toBeVisible();
});

test('leads to the old access when another device has deleted a closed vault', async () => {
	const { bob, annPage, bobPage } = await begin();
	await bob.add([note('Privates')]);
	await bob.addVaults(1);
	// A device with a line of its own
	const line = await Line.open();
	const away = Object.assign(Object.create(bob) as ServerAccount, { line });
	people.push(away);
	const second = await open(away);
	await unlock(second);
	await synced(second, () =>
		expect(row(second, 'Privates')).toBeVisible({ timeout: 1_000 })
	);
	// It has to remember the key of the organisation, which comes after the sync. Else it
	// asks about that key first.
	const hasPins = () =>
		second.evaluate(async () => {
			const { 'srv:orgKeys': known } =
				await chrome.storage.local.get('srv:orgKeys');
			return Object.values(
				(known ?? {}) as Record<string, { pins?: string }>
			).some(({ pins }) => pins);
		});
	await expect.poll(hasPins, { timeout: 15_000 }).toBe(true);
	line.cut();
	await inMenu(second, /^Privat /);
	await second.locator('[data-new]').click();
	const form = dialogOf(second);
	await form
		.getByLabel('Art des Eintrags')
		.getByText('Notiz', { exact: true })
		.click();
	await field(form, 'Titel').fill('Nie gesendet');
	await button(form, 'Speichern').click();
	await expect(row(second, 'Nie gesendet')).toBeVisible();
	// A passkey of this device, whose prompt waits until it is given up
	await second.evaluate(async () => {
		const all = await chrome.storage.local.get<Record<string, unknown>>();
		const [key, record] = Object.entries(all).find(([key]) =>
			key.startsWith('srv:wl1:account:')
		)!;
		await chrome.storage.local.set({
			passkeys: [
				{
					...{ credentialId: 'AAAA', name: 'Laptop', createdAt: 1 },
					accountId: key.split(':').at(-1),
					...{
						keyId: 1,
						data: `wl1.a256gcm.${'A'.repeat(16)}.${'A'.repeat(64)}`,
					},
					publicKey: (record as { publicKey: string }).publicKey,
				},
			],
		});
	});
	await button(second, 'Sperren').click();

	await button(bobPage, 'Sperren').click();
	const told = await askForHelp(bobPage);
	await release(annPage, bob.email, told);
	const token = await bob.signIn();
	const api = createApi(bob.line.origin, async () => token);
	const { accountId, vaultId: id } = bob;
	const { vaults } = await api.sync({ accountId, keys: 0, vaults: {} });
	const other = vaults.find((one) => one.id !== id)!.id;
	const { epoch, seq, revision } = vaults.find((one) => one.id === id)!;
	const [result] = await api.changes({
		epochs: { [id]: epoch },
		changes: [{ kind: 'deleteVault', id, revision, seq }],
	});
	expect(result).toMatchObject({ ok: true });

	line.mend();
	await away.useToken(second, token);
	await second.reload();
	await synced(second, () =>
		expect(button(second, 'Passwort dafür vergessen?')).toBeVisible({
			timeout: 1_000,
		})
	);
	await second.evaluate(() => {
		navigator.credentials.get = (options) =>
			new Promise((_, fail) => {
				Object.assign(window, { prompt: options!.signal });
				options!.signal!.addEventListener('abort', () =>
					fail(new DOMException('', 'AbortError'))
				);
			});
	});
	const passkey = button(second, 'Mit Passkey entsperren');
	await passkey.click();
	await field(second, 'Master-Passwort').fill(NEW_PASSWORD);
	await second.keyboard.press('Enter');
	const compare = second.locator('[data-compare]');
	// No prompt beside the comparison
	await expect(compare).toBeVisible();
	await expect(passkey).toHaveCount(0);
	expect(
		await second.evaluate(
			() => (window as unknown as { prompt: AbortSignal }).prompt.aborted
		)
	).toBe(true);
	await compare.getByText('Auf dem anderen Gerät stehen dieselben').click();
	await button(compare, 'Neuen Zugang übernehmen').click();
	await expect(button(second, 'Sperren')).toBeVisible();
	const notice = second.locator('[data-notice]');
	await synced(second, () =>
		expect(notice).toContainText('gibt es auf dem Server nicht mehr', {
			timeout: 1_000,
		})
	);
	await expect(notice).not.toContainText('verloren');
	await expect(button(notice, 'Tresor löschen')).toHaveCount(0);
	await button(notice, 'Alten Zugang eingeben').click();
	await openOld(second);

	// What was never sent is still there, and can be moved out of it
	await inMenu(second, /^Privat /);
	await expect(row(second, 'Nie gesendet')).toBeVisible();
	await expect(notice).toContainText('Verschiebe, was du behalten willst');
	await row(second, 'Nie gesendet').click();
	await button(
		second.getByRole('complementary', { name: 'Eintrag' }),
		'Verschieben'
	).click();
	const move = dialogOf(second);
	await move.getByLabel('Tresor').selectOption({ label: 'Tresor 0' });
	await button(move, 'Verschieben').click();
	await expect(move).toHaveCount(0);
	await synced(second, async () => {
		const { vaults: now } = await api.sync({
			...{ accountId, keys: 0, vaults: {} },
		});
		expect(now.find((one) => one.id === other)!.items).toHaveLength(1);
	});
});

test('asks again when the new password is forgotten too', async () => {
	const { bob, annPage, bobPage } = await begin();
	await bob.add([note('Privates')]);
	await inMenu(bobPage, /^Alle Einträge/);
	await synced(bobPage, () =>
		expect(row(bobPage, 'Privates')).toBeVisible({ timeout: 1_000 })
	);
	await button(bobPage, 'Sperren').click();
	const first = await askForHelp(bobPage);
	await release(annPage, bob.email, first);
	await button(bobPage, 'Jetzt nachsehen').click();
	await expect(heading(bobPage, 'Dein Zugang ist freigegeben')).toBeVisible({
		timeout: 15_000,
	});
	await button(bobPage, 'Zum Entsperren').click();
	await button(bobPage, 'Passwort dafür vergessen?').click();
	await expect(heading(bobPage, 'Dein Zugang ist freigegeben')).toBeFocused();
	await expect(
		button(bobPage, 'Alles löschen und neu anfangen')
	).toBeVisible();
	await button(bobPage, 'Selbst neu anfragen').click();
	const third = 'battery staple 3';
	const told = await fillHelp(bobPage, third);
	expect(told).not.toBe(first);
	await release(annPage, bob.email, told);
	await button(bobPage, 'Jetzt nachsehen').click();
	await expect(heading(bobPage, 'Dein Zugang ist freigegeben')).toBeVisible({
		timeout: 15_000,
	});
	await button(bobPage, 'Zum Entsperren').click();
	await unlock(bobPage, third);
	// The very first password is what the private vaults are still sealed with
	await toKeys(bobPage);
	await openOld(bobPage);
	await inMenu(bobPage, /^Alle Einträge/);
	await expect(row(bobPage, 'Privates')).toBeVisible();
});

test('says before the form that the own key was never stored for a recovery', async () => {
	const ann = await ServerAccount.create();
	const bob = await ServerAccount.create();
	people.push(ann, bob);
	const annPage = await open(ann);
	await unlock(annPage);
	const bobPage = await open(bob);
	await unlock(bobPage);
	const org = await ServerOrg.create(ann, 'Firma');
	await org.add(bob);
	await askForSync(annPage);
	await expect
		.poll(async () => !!(await ann.org(org.id)).orgKey?.own, {
			timeout: 15_000,
		})
		.toBe(true);
	await org.allowRecovery();
	// Bob has not compared the key of the organisation
	await toKeys(bobPage);
	await synced(bobPage, () =>
		expect(button(bobPage, /^Verglichen, annehmen: /)).toBeVisible({
			timeout: 1_000,
		})
	);
	await button(bobPage, 'Sperren').click();
	await button(bobPage, 'Recovery-Key verwenden').click();
	await button(bobPage, 'Ich habe auch den Recovery-Key nicht mehr').click();
	await expect(
		heading(bobPage, 'Hier kann dir kein Admin helfen')
	).toBeFocused();
	const unable = bobPage.locator('[data-unable]');
	await expect(unable).toContainText('Firma');
	await expect(unable).toContainText('nie hinterlegt');
	await expect(
		bobPage.getByText(
			'Dann sperre und lösche nichts, und melde dich nicht ab.'
		)
	).toBeVisible();
	await expect(field(bobPage, 'Neues Master-Passwort')).toHaveCount(0);
	await expect(
		button(bobPage, 'Alles löschen und neu anfangen')
	).toBeVisible();
});

test('warns on every other device, where it can be stopped', async () => {
	const { bob, org, annPage, bobPage } = await begin();
	const thief = await open(bob);
	await askForHelp(thief);
	const alarm = bobPage.locator('[data-alarm]');
	await inMenu(bobPage, /^Alle Einträge/);
	await synced(bobPage, () =>
		expect(
			bobPage.getByText('Jemand fordert deinen Zugang an').first()
		).toBeVisible({ timeout: 1_000 })
	);
	await button(bobPage, 'Ansehen').click();
	await expect(alarm).toContainText('Gefragt sind die Admins von: Firma');
	const dialog = await openRequest(annPage, bob.email);
	await ageSessions(bob.email);

	await button(alarm, 'Das war ich nicht: stoppen').focus();
	await bobPage.keyboard.press('Enter');
	await expect(bobPage.getByText('Gestoppt.')).toBeVisible({
		timeout: 15_000,
	});
	await expect(bobPage.getByText('Jemand kennt dein Login.')).toBeVisible();
	await expect(alarm).toHaveCount(0);

	// Nothing is left to release, not even in an open dialog
	await synced(annPage, () =>
		expect(dialog).toContainText('Diese Anfrage gibt es nicht mehr.', {
			timeout: 1_000,
		})
	);
	await expect(button(dialog, 'Zugang freigeben')).toHaveCount(0);
	expect(await bob.ask('GET', 'keys/me')).toMatchObject({
		record: { keyId: 1 },
	});
	await synced(thief, () =>
		expect(thief.locator('[data-asked]')).toContainText(
			'Nicht freigegeben',
			{ timeout: 1_000 }
		)
	);
	expect((await org.members()).length).toBe(2);
});

test('says that it was denied, and asks again with the same key', async () => {
	const { bob, annPage, bobPage } = await begin();
	await button(bobPage, 'Sperren').click();
	const told = await askForHelp(bobPage);
	const dialog = await openRequest(annPage, bob.email);
	await button(dialog, 'Ablehnen').click();
	await expect(dialogOf(annPage)).toContainText('ablehnen?');
	await expect(button(dialogOf(annPage), 'Abbrechen')).toBeFocused();
	await button(dialogOf(annPage), 'Ablehnen').click();
	await expect(dialogOf(annPage)).toBeHidden();
	await expect(annPage.locator('[data-recoveries]')).toHaveCount(0);

	const asked = bobPage.locator('[data-asked]');
	await synced(bobPage, () =>
		expect(asked).toContainText('Nicht freigegeben', { timeout: 1_000 })
	);
	await expect(heading(bobPage, 'Deine Anfrage ist zu Ende')).toBeVisible();
	await button(asked, 'Noch einmal fragen: Firma').click();
	await expect(asked).toContainText('Wartet auf Freigabe');
	await expect(printOf(bobPage, 'Prüfzeichen dieses Geräts')).toHaveText(
		told
	);

	await release(annPage, bob.email, told);
	await button(bobPage, 'Jetzt nachsehen').click();
	await expect(heading(bobPage, 'Dein Zugang ist freigegeben')).toBeVisible({
		timeout: 15_000,
	});
});

test('asks each organisation on its own, and gets the keys back one by one', async () => {
	const pair = await begin();
	const { ann, bob, org, annPage, bobPage } = pair;
	const second = await joinIn(pair, 'Verein');
	await org.share('Gemeinsam', 'Erste', bob, 'write');
	await second.share('Vereinstresor', 'Zweite', bob, 'write');
	await button(bobPage, 'Sperren').click();
	await button(bobPage, 'Recovery-Key verwenden').click();
	await button(bobPage, 'Ich habe auch den Recovery-Key nicht mehr').click();
	await field(bobPage, 'Neues Master-Passwort').fill(NEW_PASSWORD);
	await field(bobPage, 'Wiederholen').fill(NEW_PASSWORD);
	await field(bobPage, 'Login-Passwort').fill(LOGIN_PASSWORD);
	await expect(button(bobPage, 'Weiter')).toBeDisabled();
	await bobPage.getByText('Firma', { exact: true }).click();
	await button(bobPage, 'Weiter').click();
	await readRecoveryKey(bobPage);
	await bobPage
		.getByText('Ich habe den Key an einem sicheren Ort abgelegt.')
		.click();
	await button(bobPage, 'Anfrage senden').click();
	const asked = bobPage.locator('[data-asked]');
	await expect(asked.filter({ hasText: 'Firma' })).toContainText('Wartet');
	const other = asked.filter({ hasText: 'Verein' });
	await expect(other).toContainText('Noch nicht gefragt');
	expect((await ann.org(second.id)).recoveryRequests).toBeUndefined();
	await button(other, 'Fragen: Verein').click();
	await expect(other).toContainText('Wartet auf Freigabe');
	const told = await printOf(
		bobPage,
		'Prüfzeichen dieses Geräts'
	).innerText();

	const releaseIn = async (name: string) => {
		await inMenu(annPage, 'Organisation');
		const list = annPage.locator('[data-recoveries]');
		await field(annPage, 'Organisation wählen').selectOption({
			label: name,
		});
		await synced(annPage, () =>
			expect(list).toBeVisible({ timeout: 1_000 })
		);
		await button(list, /^Prüfen: /).click();
		const dialog = dialogOf(annPage);
		await expect(dialog.locator('[data-print] code')).toHaveText(told);
		await dialog.getByText('Wir haben am Telefon verglichen').click();
		await button(dialog, 'Zugang freigeben').click();
		await expect(dialog).toBeHidden({ timeout: 15_000 });
	};
	await releaseIn('Firma');
	await button(bobPage, 'Jetzt nachsehen').click();
	await expect(heading(bobPage, 'Dein Zugang ist freigegeben')).toBeVisible({
		timeout: 15_000,
	});
	await button(bobPage, 'Zum Entsperren').click();
	await unlock(bobPage, NEW_PASSWORD);
	await synced(bobPage, () =>
		expect(row(bobPage, 'Erste')).toBeVisible({ timeout: 1_000 })
	);
	await expect(row(bobPage, 'Zweite')).toHaveCount(0);
	await toKeys(bobPage);
	await expect(bobPage.locator('[data-warning]')).toContainText(
		'noch mit deinem alten Zugang verschlossen'
	);
	await releaseIn('Verein');
	await inMenu(bobPage, /^Alle Einträge/);
	await synced(bobPage, () =>
		expect(row(bobPage, 'Zweite')).toBeVisible({ timeout: 1_000 })
	);
	await expect(row(bobPage, 'Erste')).toBeVisible();
});
