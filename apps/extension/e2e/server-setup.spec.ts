import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '@wirelock/client';
import {
	OTHER_VAULT,
	PASSWORD,
	alertOf,
	launchExtension,
	openApp,
	openPopup,
	readRecoveryKey,
	setUpVault,
	startSetup,
} from './helpers';
import {
	LOGIN_PASSWORD,
	Line,
	MAIL_PORT,
	ServerAccount,
	ServerOrg,
	codeOfAdmin,
	createInvite,
	enableTwoFactor,
	endToken,
	openMailbox,
	signIn,
	totp,
} from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const OTHER_PASSWORD = 'staple battery horse';

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let page: Page;
let line: Line;

test.beforeEach(async () => {
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	({ context, extensionId } = await launchExtension(
		userDataDir,
		'de-DE',
		true
	));
	page = await openApp(context, extensionId);
	line = await Line.open();
});
test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
	line.close();
});

const button = (name: string) =>
	page.getByRole('button', { name, exact: true });
const field = (label: string) => page.getByLabel(label, { exact: true });
const text = (value: string | RegExp) => page.getByText(value);
const heading = (name: string) => page.getByRole('heading', { name });
const newEmail = () => `${crypto.randomUUID()}@example.com`;
const stored = () =>
	page.evaluate(() =>
		chrome.storage.local.get<Record<string, unknown>>(null)
	);

async function connect(origin = line.origin) {
	await startSetup(page);
	await page
		.getByRole('radio', { name: 'Eigener Server' })
		.check({ force: true });
	await button('Weiter').click();
	await field('Server-Adresse').fill(origin);
	await button('Weiter').click();
}

async function logIn(email: string, password = LOGIN_PASSWORD) {
	await field('E-Mail').fill(email);
	await field('Login-Passwort').fill(password);
	await button('Anmelden').click();
}

async function setMaster(password = PASSWORD) {
	await field('Master-Passwort').fill(password);
	await field('Wiederholen').fill(password);
	await button('Weiter').click();
}

async function typeCode(code: string) {
	await page.getByLabel(/1/).and(page.getByRole('textbox')).first().focus();
	await page.keyboard.type(code);
}

// On the server
async function vaultCount(token: string): Promise<number> {
	const api = createApi(line.origin, () => Promise.resolve(token));
	return (await api.sync({ keys: 0, vaults: {} })).vaults.length;
}

// A closed window, and a new one
async function reopen() {
	await page.close();
	page = await openApp(context, extensionId);
}

async function unlock(password = PASSWORD) {
	await field('Master-Passwort').fill(password);
	await button('Entsperren').click();
}

// The server has accounts already, only its answer about them is changed
async function showEmptyServer() {
	await page.route('**/api/v1/instance', async (route) => {
		const response = await route.fetch();
		const instance = (await response.json()) as object;
		await route.fulfill({
			response,
			json: { ...instance, registration: 'setup' },
		});
	});
}

const focused = (page: Page, role: 'textbox' | 'button', name: string) =>
	expect(page.getByRole(role, { name, exact: true })).toBeFocused();
// Moves on until the element has the focus
async function tabTo(
	page: Page,
	role: 'radio' | 'button' | 'checkbox',
	name: string
) {
	const target = page.getByRole(role, { name });
	for (let i = 0; i < 12; i++) {
		if (await target.evaluate((el) => el === document.activeElement))
			return;
		await page.keyboard.press('Tab');
	}
	throw new Error(`Not reached: ${name}`);
}

test('makes the first account by keyboard', async () => {
	await showEmptyServer();
	const { keyboard } = page;
	await startSetup(page);
	await expect(page.getByRole('radio')).toHaveCount(4);
	await tabTo(page, 'radio', 'Nur in diesem Browser');
	await keyboard.press('ArrowDown');
	await keyboard.press('ArrowDown');
	await keyboard.press('ArrowDown');
	await expect(
		page.getByRole('radio', { name: 'Eigener Server' })
	).toBeChecked();
	await tabTo(page, 'button', 'Weiter');
	await keyboard.press('Enter');

	await focused(page, 'textbox', 'Server-Adresse');
	await keyboard.type(line.origin);
	await keyboard.press('Enter');

	await expect(
		page.getByRole('heading', { name: 'Du bist die erste Person hier' })
	).toBeVisible();
	await focused(page, 'textbox', 'E-Mail');
	await keyboard.type(newEmail());
	await keyboard.press('Tab');
	await keyboard.type(LOGIN_PASSWORD);
	await keyboard.press('Tab');
	// Past the button which shows the password
	await keyboard.press('Tab');
	await keyboard.type(LOGIN_PASSWORD);
	await keyboard.press('Enter');

	const master = page.getByLabel('Master-Passwort', { exact: true });
	await expect(master).toBeFocused();
	await keyboard.type(PASSWORD);
	await keyboard.press('Tab');
	await keyboard.press('Tab');
	await keyboard.type(PASSWORD);
	await keyboard.press('Enter');

	await readRecoveryKey(page);
	await tabTo(page, 'checkbox', 'Ich habe den Key');
	await keyboard.press('Space');
	await tabTo(page, 'button', 'WireLock öffnen');
	await keyboard.press('Enter');
	await expect(page.getByRole('button', { name: 'Sperren' })).toBeVisible();
});

test('creates an account and a vault, and stores no password', async () => {
	const email = newEmail();
	await connect();
	await button('Konto anlegen').click();
	await field('E-Mail').fill(email);
	await field('Login-Passwort').fill(LOGIN_PASSWORD);
	await button('Konto anlegen').click();

	await expect(text(`Angemeldet als ${email}`)).toBeVisible();
	await expect(text('Nimm ein anderes als')).toBeVisible();
	await field('Master-Passwort').fill(LOGIN_PASSWORD);
	await field('Wiederholen').fill(LOGIN_PASSWORD);
	await expect(text('Das ist dein Login-Passwort.')).toBeVisible();
	await expect(button('Weiter')).toBeDisabled();
	await setMaster();
	await readRecoveryKey(page);
	// It was made here, so nobody asks about an earlier one
	await expect(text('Dieser Key ersetzt jeden früheren.')).toBeHidden();
	const data = JSON.stringify(await stored());
	expect(data).toContain('srv:wl1:vault:');
	expect(data).not.toContain(LOGIN_PASSWORD);
	expect(data).not.toContain(PASSWORD);
});

test('says for a taken address that there is an account', async () => {
	const email = newEmail();
	await signIn(line.origin, 'sign-up', email);
	await connect();
	await button('Konto anlegen').click();
	await field('E-Mail').fill(email);
	await field('Login-Passwort').fill(LOGIN_PASSWORD);
	await button('Konto anlegen').click();
	await expect(text('gibt es schon ein Konto')).toBeVisible();
	await expect(field('E-Mail')).toBeFocused();
});

test('says what is wrong with an address', async () => {
	await connect('https://lock.example.com/path');
	await expect(text('Das ist keine Server-Adresse.')).toBeVisible();
	const address = field('Server-Adresse');
	await expect(address).toBeFocused();
	await expect(address).toHaveAccessibleDescription(/ohne Pfad/);

	await address.fill('http://lock.example.com');
	await page.keyboard.press('Enter');
	await expect(text('Gib die Adresse mit https ein.')).toBeVisible();

	line.cut();
	await address.fill(line.origin);
	await button('Noch einmal versuchen').click();
	const host = new URL(line.origin).host;
	await expect(alertOf(page)).toContainText(`${host} antwortet nicht`);
	await expect(alertOf(page)).toBeFocused();
	expect(await stored()).not.toHaveProperty('srv:session');

	line.mend();
	await page.route('**/api/v1/instance', (route) =>
		route.fulfill({ status: 404, body: 'Not here' })
	);
	await button('Noch einmal versuchen').click();
	await expect(alertOf(page)).toContainText('ist kein WireLock-Server');
	await page.unroute('**/api/v1/instance');
	await button('Noch einmal versuchen').click();
	await expect(field('Login-Passwort')).toBeVisible();
	await button('Adresse ändern').click();
	await button('Anderen Speicherort wählen').click();
	await expect(heading('Wo sollen deine Einträge liegen?')).toBeVisible();
});

test('asks for the permission in the click, also a second time', async () => {
	await page.evaluate(() => {
		const asked: unknown[] = [];
		Object.assign(window, { asked });
		chrome.permissions.request = (({ origins }: { origins: string[] }) => {
			asked.push([origins, navigator.userActivation.isActive]);
			return Promise.resolve(asked.length > 1);
		}) as never;
	});
	await connect();
	await expect(alertOf(page)).toContainText('Die Freigabe fehlt');
	await button('Noch einmal versuchen').click();
	await expect(field('Login-Passwort')).toBeVisible();
	const once = [['http://localhost/*'], true];
	expect(
		await page.evaluate(() => Reflect.get(window, 'asked') as unknown)
	).toEqual([once, once]);
});

test('opens the vault on a second device', async () => {
	const account = await ServerAccount.create();
	account.line.close();
	await connect();
	await logIn(account.email, 'not the password');
	await expect(
		text('E-Mail oder Login-Passwort stimmt nicht.')
	).toBeVisible();
	await expect(field('Login-Passwort')).toBeFocused();
	await field('Login-Passwort').fill(LOGIN_PASSWORD);
	await page.keyboard.press('Enter');

	await expect(heading('Willkommen zurück')).toBeVisible();
	await expect(field('Master-Passwort')).toBeFocused();
	// A login has one account
	await expect(button('Neuen Tresor anlegen')).toHaveCount(0);
	const popup = await openPopup(context, extensionId);
	await expect(
		popup.getByText('Das ist nicht dein Login-Passwort.')
	).toBeVisible();
	await popup.close();
	await unlock();
	await expect(button('Sperren')).toBeVisible();
	expect(
		Object.keys(await stored()).filter((k) =>
			k.startsWith('srv:wl1:vault:')
		)
	).toEqual([`srv:wl1:vault:${account.vaultId}`]);
});

test('goes on when the server is back', async () => {
	const email = newEmail();
	await signIn(line.origin, 'sign-up', email);
	await connect();
	await expect(field('E-Mail')).toBeVisible();
	line.cut();
	await logIn(email);
	await expect(alertOf(page)).toContainText('antwortet nicht');
	line.mend();
	// Signed in, but the question for the vault is not answered
	line.losesAnswer = /sync/;
	await button('Anmelden').click();
	await expect(button('Mit anderem Konto anmelden')).toBeVisible();
	await expect(alertOf(page)).toContainText('antwortet nicht');
	line.losesAnswer = undefined;
	await button('Noch einmal versuchen').click();

	await expect(heading('Master-Passwort festlegen')).toBeVisible();
	line.cut();
	await setMaster();
	await expect(alertOf(page).last()).toContainText('antwortet nicht');
	await expect(alertOf(page).last()).toBeFocused();
	line.mend();
	await button('Weiter').click();
	await readRecoveryKey(page);
});

test('makes one vault only when the answer is lost', async () => {
	const email = newEmail();
	const token = await signIn(line.origin, 'sign-up', email);
	await connect();
	await logIn(email);
	line.losesAnswer = /keys\/me/;
	await setMaster();
	await expect(alertOf(page).last()).toContainText('antwortet nicht');
	line.losesAnswer = undefined;
	await button('Weiter').click();
	await expect(
		text('Zu deinem Konto gibt es schon einen Tresor.')
	).toBeVisible();
	await unlock();
	// The key was never shown
	await readRecoveryKey(page);
	expect(await vaultCount(token)).toBe(1);
});

test('leads two devices which set up at once to one vault', async () => {
	const email = newEmail();
	await signIn(line.origin, 'sign-up', email);
	const otherDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const other = await launchExtension(otherDir, 'de-DE', true);
	try {
		await connect();
		await logIn(email);
		await expect(heading('Master-Passwort festlegen')).toBeVisible();
		const mine = page;
		page = await openApp(other.context, other.extensionId);
		await connect();
		await logIn(email);
		await setMaster(OTHER_PASSWORD);
		await readRecoveryKey(page);
		page = mine;
		await setMaster();
		await expect(
			text('Zu deinem Konto gibt es schon einen Tresor.')
		).toBeVisible();
		await unlock();
		await expect(text('Das Master-Passwort stimmt nicht.')).toBeVisible();
		await unlock(OTHER_PASSWORD);
		await readRecoveryKey(page);
	} finally {
		await other.context.close();
		await rm(otherDir, { recursive: true, force: true });
	}
});

test('asks to sign in again if the session has ended before the window opens', async () => {
	const email = newEmail();
	await signIn(line.origin, 'sign-up', email);
	await connect();
	await logIn(email);
	await expect(heading('Master-Passwort festlegen')).toBeVisible();
	const session = (await stored())['srv:session'] as { token: string };
	await endToken(line.origin, session.token);
	await reopen();
	await expect(text('Deine Anmeldung ist abgelaufen.')).toBeVisible();
	await expect(field('E-Mail')).toHaveValue(email);
});

test('goes on where a closed window has stopped', async () => {
	const email = newEmail();
	await signIn(line.origin, 'sign-up', email);
	await connect();
	await expect(field('E-Mail')).toBeVisible();
	line.cut();
	await reopen();
	await expect(alertOf(page)).toContainText('antwortet nicht');
	await expect(field('Server-Adresse')).toHaveValue(line.origin);
	line.mend();
	await reopen();
	await expect(text(`Server: ${new URL(line.origin).host}`)).toBeVisible();
	await logIn(email);
	await expect(heading('Master-Passwort festlegen')).toBeVisible();
	await reopen();
	await expect(text(`Angemeldet als ${email}`)).toBeVisible();

	// The session ends meanwhile
	const session = (await stored())['srv:session'] as { token: string };
	await endToken(line.origin, session.token);
	await setMaster();
	await expect(text('Deine Anmeldung ist abgelaufen.')).toBeVisible();
	await expect(field('E-Mail')).toHaveValue(email);
	await field('Login-Passwort').fill(LOGIN_PASSWORD);
	await button('Anmelden').click();
	await expect(heading('Master-Passwort festlegen')).toBeVisible();
	await button('Mit anderem Konto anmelden').click();
	await expect(field('Server-Adresse')).toBeVisible();
	expect(await stored()).not.toHaveProperty('srv:session');
});

test('keeps no login when another place is chosen', async () => {
	const email = newEmail();
	await signIn(line.origin, 'sign-up', email);
	await connect();
	await logIn(email);
	await button('Zurück').click();
	await button('Zurück').click();
	await setUpVault(page);
	await expect.poll(stored).not.toHaveProperty('srv:session');
	expect(await stored()).toMatchObject({ savingMethod: 'local' });
});

test('asks for the second factor', async () => {
	const email = newEmail();
	const token = await signIn(line.origin, 'sign-up', email);
	const { uri, backupCodes } = await enableTwoFactor(line.origin, token);
	await connect();
	await logIn(email);
	await expect(heading('Code eingeben')).toBeVisible();
	await typeCode(totp(uri) === '000000' ? '111111' : '000000');
	await page.keyboard.press('Enter');
	await expect(text('Der Code stimmt nicht.')).toBeVisible();
	await button('Ersatzcode verwenden').click();
	await expect(text('Der Code stimmt nicht.')).toBeHidden();
	await button('Code aus der App verwenden').click();

	// The code has arrived, the answer has not
	line.losesAnswer = /verify-totp/;
	await typeCode(totp(uri));
	await page.keyboard.press('Enter');
	await expect(text('Der Code ist damit verbraucht.')).toBeVisible();
	line.losesAnswer = undefined;
	await button('Anmelden').click();

	await button('Ersatzcode verwenden').click();
	await field('Ersatzcode').fill('wrong-wrong');
	await button('Anmelden').click();
	await expect(text('Dieser Ersatzcode stimmt nicht')).toBeVisible();
	await field('Ersatzcode').fill(backupCodes[0]);
	await button('Anmelden').click();
	await expect(heading('Master-Passwort festlegen')).toBeVisible();
});

test('says how long to wait after too many attempts', async () => {
	await connect();
	await expect(field('E-Mail')).toBeVisible();
	const email = newEmail();
	for (let i = 0; i < 20; i++)
		await fetch(`${line.origin}/api/auth/sign-in/email`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ email, password: 'x' }),
		});
	await logIn(email);
	await expect(alertOf(page)).toContainText(
		/Zu viele Versuche\. In \d+ Sekunden? geht es weiter\./
	);
});

const NEW_LOGIN = 'a new login password';
async function fillReset(code: string) {
	await field('6-stelliger Code').fill(code);
	await field('Neues Login-Passwort').fill(NEW_LOGIN);
	await field('Wiederholen').fill(NEW_LOGIN);
}
const expectNoRequest = () =>
	expect(line.paths.join()).not.toMatch(/request-password-reset|send-/);

test('resets the login password with the code of the admin, by keyboard', async () => {
	const account = await ServerAccount.create();
	account.line.close();
	await connect();
	await button('Login-Passwort vergessen').click();
	await expect(text('Dein Server verschickt keine E-Mails.')).toBeVisible();
	await expect(button('Code anfordern')).toHaveCount(0);
	await expect(button('Neuen Code anfordern')).toHaveCount(0);
	await expect(button('Ich habe schon einen Code')).toHaveCount(0);

	const code = await codeOfAdmin(account.email);
	const { keyboard } = page;
	await expect(field('E-Mail')).toBeFocused();
	await keyboard.type(account.email);
	await keyboard.press('Tab');
	await keyboard.type(code);
	await keyboard.press('Tab');
	await keyboard.type(NEW_LOGIN);
	await field('Wiederholen').focus();
	await keyboard.type(NEW_LOGIN);
	await keyboard.press('Enter');
	await expect(heading('Willkommen zurück')).toBeVisible();
	await unlock();
	await expect(button('Sperren')).toBeVisible();
	expectNoRequest();

	// The new password is the one that counts
	for (const [password, status] of [
		[NEW_LOGIN, 200],
		[LOGIN_PASSWORD, 401],
	] as const) {
		const answer = await fetch(`${line.origin}/api/auth/sign-in/email`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ email: account.email, password }),
		});
		expect(answer.status).toBe(status);
	}
});

test('sends to the admin for another code if one does not work', async () => {
	const account = await ServerAccount.create();
	account.line.close();
	await connect();
	await button('Login-Passwort vergessen').click();
	const code = await codeOfAdmin(account.email);
	await field('E-Mail').fill(account.email);
	await fillReset(code === '000000' ? '111111' : '000000');
	await button('Speichern und anmelden').click();
	await expect(
		text('Nach drei falschen Eingaben brauchst du einen neuen vom Admin.')
	).toBeVisible();
	await expect(field('6-stelliger Code')).toBeFocused();
	await expect(button('Neuen Code anfordern')).toHaveCount(0);

	// The password counts, but the answer is lost
	await field('6-stelliger Code').fill(code);
	line.losesAnswer = /reset-password/;
	await button('Speichern und anmelden').click();
	await expect(text('bitte den Admin um einen neuen Code')).toBeVisible();
	line.losesAnswer = undefined;
	await button('Anmelden').click();
	await expect(heading('Willkommen zurück')).toBeVisible();
	expectNoRequest();
});

test('signs out first if the copy here is of another account', async () => {
	const account = await ServerAccount.create();
	account.line.close();
	await connect();
	await logIn(account.email);
	await expect(heading('Willkommen zurück')).toBeVisible();
	// As if the window had closed before the place was stored
	await page.evaluate(() =>
		chrome.storage.local.remove(['savingMethod', 'srv:session'])
	);
	await reopen();

	const other = await ServerAccount.create();
	other.line.close();
	await connect();
	await logIn(other.email);
	await expect(alertOf(page)).toContainText(
		'Vielleicht wurde das Konto gelöscht'
	);
	await expect(alertOf(page)).toContainText(
		'werden die Einträge auf diesem Gerät gelöscht'
	);
	// The copy goes only after a question of its own
	const dialog = page.getByRole('dialog');
	await button('Auf diesem Gerät abmelden').click();
	await expect(dialog).toContainText('Der Server hat andere Einträge');
	await page.keyboard.press('Escape');
	await expect(dialog).toBeHidden();
	await expect(button('Auf diesem Gerät abmelden')).toBeFocused();
	expect(
		await page.evaluate(async () =>
			Object.keys(await chrome.storage.local.get(null)).some((key) =>
				key.startsWith('srv:wl1:')
			)
		)
	).toBe(true);
	await button('Auf diesem Gerät abmelden').click();
	await dialog.getByRole('button', { name: 'Trotzdem abmelden' }).click();
	await expect(text('Du bist auf diesem Gerät abgemeldet.')).toBeVisible();
	await button('Weiter').click();
	await expect(field('Login-Passwort')).toBeVisible();
	await expect(text('Du bist auf diesem Gerät abgemeldet.')).toBeHidden();
	await logIn(other.email);
	await unlock();
	await expect(button('Sperren')).toBeVisible();
});

// Whatever happens in the fields while the server is asked
test('goes to the address which was sent, not to a later one', async () => {
	const other = await Line.open();
	const host = new URL(line.origin).host;
	for (const typed of [other.origin, 'http://']) {
		const release = line.hold(/instance/);
		if (typed === other.origin) await connect();
		else await button('Weiter').click();
		await expect.poll(() => line.paths).toContain('/api/v1/instance');
		await field('Server-Adresse').fill(typed);
		release();
		await expect(text(`Server: ${host}`)).toBeVisible();
		await button('Adresse ändern').click();
		await expect(field('Server-Adresse')).toHaveValue(line.origin);
		line.paths.length = 0;
	}
	other.close();
});

test('compares with the login password which was sent', async () => {
	const email = newEmail();
	await signIn(line.origin, 'sign-up', email);
	await connect();
	const release = line.hold(/sign-in/);
	await logIn(email);
	await field('Login-Passwort').press('End');
	await page.keyboard.type('x');
	release();
	await expect(heading('Master-Passwort festlegen')).toBeVisible();
	await field('Master-Passwort').fill(LOGIN_PASSWORD);
	await field('Wiederholen').fill(LOGIN_PASSWORD);
	await expect(text('Das ist dein Login-Passwort.')).toBeVisible();
	await expect(button('Weiter')).toBeDisabled();
});

test('compares also if the master password was typed first', async () => {
	const email = newEmail();
	await signIn(line.origin, 'sign-up', email);
	await startSetup(page);
	await page
		.getByRole('radio', { name: 'Nur in diesem Browser' })
		.check({ force: true });
	await button('Weiter').click();
	await field('Master-Passwort').fill(LOGIN_PASSWORD);
	await field('Wiederholen').fill(LOGIN_PASSWORD);
	await button('Zurück').click();
	await button('Zurück').click();
	await connect();
	await logIn(email);
	await expect(field('Master-Passwort')).toHaveValue(LOGIN_PASSWORD);
	await expect(text('Das ist dein Login-Passwort.')).toBeVisible();
	await expect(button('Weiter')).toBeDisabled();
});

test('sends no password to a server chosen in another window', async () => {
	const other = await Line.open();
	const email = newEmail();
	await signIn(line.origin, 'sign-up', email);
	const release = line.hold(/sign-in/);
	await connect();
	await logIn(email, 'not the password');
	await expect.poll(() => line.paths).toContain('/api/auth/sign-in/email');

	const mine = page;
	page = await openApp(context, extensionId);
	const choose = async (origin: string) => {
		await button('Adresse ändern').click();
		await field('Server-Adresse').fill(origin);
		await button('Weiter').click();
		await expect(text(`Server: ${new URL(origin).host}`)).toBeVisible();
	};
	await choose(other.origin);
	const theirs = page;
	page = mine;
	release();
	await expect(text(`Server: ${new URL(other.origin).host}`)).toBeVisible();
	await expect(text('In einem anderen Fenster')).toBeVisible();
	await expect(field('Login-Passwort')).toHaveValue('');
	expect(other.paths).not.toContain('/api/auth/sign-in/email');

	// Also while nothing is asked
	await field('Login-Passwort').fill(LOGIN_PASSWORD);
	page = theirs;
	await choose(line.origin);
	page = mine;
	await expect(text(`Server: ${new URL(line.origin).host}`)).toBeVisible();
	await expect(field('Login-Passwort')).toHaveValue('');
	other.close();
});

test('makes one vault in two windows at once', async () => {
	const email = newEmail();
	await signIn(line.origin, 'sign-up', email);
	const token = await signIn(line.origin, 'sign-in', email);
	await connect();
	await logIn(email);
	await expect(heading('Master-Passwort festlegen')).toBeVisible();
	const second = await openApp(context, extensionId);
	const both = [page, second];
	for (const window of both) {
		await window.getByLabel('Master-Passwort').fill(PASSWORD);
		await window.getByLabel('Wiederholen').fill(PASSWORD);
	}
	await Promise.all(
		both.map((window) =>
			window
				.locator('form')
				.evaluate((form: HTMLFormElement) => form.requestSubmit())
		)
	);
	for (const window of both)
		await expect(
			window
				.getByRole('group', { name: 'Recovery-Key' })
				.or(window.getByRole('button', { name: 'Entsperren' }))
		).toBeVisible({ timeout: 15_000 });
	expect(await vaultCount(token)).toBe(1);
});

test('starts the sign-in again if the window closes at the code', async () => {
	const email = newEmail();
	const token = await signIn(line.origin, 'sign-up', email);
	const { uri } = await enableTwoFactor(line.origin, token);
	await connect();
	await logIn(email);
	await expect(heading('Code eingeben')).toBeVisible();
	await reopen();
	await logIn(email);
	await typeCode(totp(uri));
	await page.keyboard.press('Enter');
	await expect(heading('Master-Passwort festlegen')).toBeVisible();
});

test('leads to the sign-in after a sign-up without an answer', async () => {
	const email = newEmail();
	await connect();
	await button('Konto anlegen').click();
	await field('E-Mail').fill(email);
	await field('Login-Passwort').fill(LOGIN_PASSWORD);
	line.losesAnswer = /sign-up/;
	await button('Konto anlegen').click();
	await expect(alertOf(page)).toContainText('antwortet nicht');
	line.losesAnswer = undefined;
	await button('Konto anlegen').click();
	await expect(text('gibt es schon ein Konto')).toBeVisible();
	await button('Ich habe schon ein Konto').click();
	await logIn(email);
	await expect(heading('Master-Passwort festlegen')).toBeVisible();
});

test('keeps no login if there is a vault at the other place', async () => {
	const email = newEmail();
	await signIn(line.origin, 'sign-up', email);
	await connect();
	await logIn(email);
	await button('Zurück').click();
	await page
		.getByRole('radio', { name: 'Browsercloud' })
		.check({ force: true });
	await button('Weiter').click();
	await page.evaluate((vault) => chrome.storage.sync.set(vault), OTHER_VAULT);
	await setMaster();
	await expect(
		text('Auf diesem Speicherort liegt schon ein Tresor.')
	).toBeVisible();
	await expect.poll(stored).not.toHaveProperty('srv:session');
});

test('needs an invitation if somebody else was first', async () => {
	line.close();
	line = await Line.open(MAIL_PORT);
	// As it was before that one signed up
	await showEmptyServer();
	await connect();
	await expect(heading('Du bist die erste Person hier')).toBeVisible();
	await field('E-Mail').fill(newEmail());
	await field('Login-Passwort').fill(LOGIN_PASSWORD);
	await field('Wiederholen').fill(LOGIN_PASSWORD);
	await button('Admin-Konto anlegen').click();
	await expect(text('Sonst brauchst du einen Einladungscode')).toBeVisible();
	await expect(field('Einladungscode')).toBeFocused();
	await field('Einladungscode').fill('AAAA-BBBB-CCCC');
	await button('Konto anlegen').click();
	await expect(text('Der Code ist falsch, abgelaufen')).toBeVisible();
});

test.describe('with mails', () => {
	// One mailbox for the server, so one after the other
	test.describe.configure({ mode: 'default' });
	let mailbox: Awaited<ReturnType<typeof openMailbox>>;
	test.beforeAll(async () => {
		mailbox = await openMailbox();
	});
	test.afterAll(() => mailbox.close());
	test.beforeEach(async () => {
		line.close();
		line = await Line.open(MAIL_PORT);
	});

	async function signUpInvited(
		email: string,
		meanwhile?: () => Promise<void>,
		inviteCode?: string
	) {
		const code = inviteCode ?? (await createInvite());
		await connect();
		await button('Konto mit Einladungscode anlegen').click();
		await field('Einladungscode').fill(code);
		await field('E-Mail').fill(email);
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await button('Konto anlegen').click();
		await meanwhile?.();
		await expect(heading('E-Mail bestätigen')).toBeVisible();
	}

	test('confirms the address with the code of a mail', async () => {
		const email = newEmail();
		await signUpInvited(email);
		const first = await mailbox.codeOf(email);
		await typeCode(first === '000000' ? '111111' : '000000');
		await button('Bestätigen').click();
		await expect(text('Der Code stimmt nicht oder gilt')).toBeVisible();
		await button('Neuen Code anfordern').click();
		await expect(text('Ein neuer Code ist angefordert.')).toBeVisible();
		await typeCode(await mailbox.codeOf(email, 2));
		// Confirmed, but the sign-in does not arrive
		line.losesAnswer = /sign-in/;
		await button('Bestätigen').click();
		await expect(text('Deine E-Mail-Adresse ist bestätigt.')).toBeVisible();
		line.losesAnswer = undefined;
		await button('Anmelden').click();
		await setMaster();
		await readRecoveryKey(page);
	});

	test('leads from the code of an organisation into it', async () => {
		const owner = await ServerAccount.create();
		const org = await ServerOrg.create(owner);
		const email = newEmail();
		const code = await org.invite(email);
		owner.line.close();
		await signUpInvited(email, undefined, code);
		await typeCode(await mailbox.codeOf(email));
		await button('Bestätigen').click();
		await setMaster();
		await readRecoveryKey(page);
		await text('Ich habe den Key an einem sicheren Ort').click();
		await button('WireLock öffnen').click();
		await expect(heading('Firma lädt dich ein')).toBeVisible();
		await button('Beitreten').click();
		await expect(heading('Du bist dabei')).toBeVisible();
	});

	test('confirms the address which was sent, not a later one', async () => {
		const email = newEmail();
		const release = line.hold(/sign-up/);
		await signUpInvited(email, async () => {
			await expect
				.poll(() => line.paths)
				.toContain('/api/auth/sign-up/email');
			await field('E-Mail').fill(newEmail());
			release();
		});
		await expect(text(`Der Code für ${email}`)).toBeVisible();
		await typeCode(await mailbox.codeOf(email));
		await button('Bestätigen').click();
		await expect(heading('Master-Passwort festlegen')).toBeVisible();
	});

	test('sends a new code after the window was closed', async () => {
		const email = newEmail();
		await signUpInvited(email);
		await mailbox.codeOf(email);
		await reopen();
		await logIn(email);
		await expect(heading('E-Mail bestätigen')).toBeVisible();
		await typeCode(await mailbox.codeOf(email, 2));
		await page.keyboard.press('Enter');
		await expect(heading('Master-Passwort festlegen')).toBeVisible();
	});

	test('takes a code which is there already, without a new one', async () => {
		const account = await ServerAccount.create();
		account.line.close();
		const code = await codeOfAdmin(account.email);
		await connect();
		await button('Login-Passwort vergessen').click();
		await field('E-Mail').fill(account.email);
		await button('Ich habe schon einen Code').click();
		await expect(field('E-Mail')).toHaveValue(account.email);
		await expect(field('E-Mail')).toBeFocused();
		await expect(text('per E-Mail')).toHaveCount(0);
		await expect(button('Neuen Code anfordern')).toHaveCount(0);
		await fillReset(code);
		await button('Speichern und anmelden').click();
		await expect(heading('Willkommen zurück')).toBeVisible();
		expectNoRequest();
	});

	test('resets the login password', async () => {
		const account = await ServerAccount.create();
		account.line.close();
		const reset = async (email: string) => {
			await button('Login-Passwort vergessen').click();
			await field('E-Mail').fill(email);
			await button('Code anfordern').click();
			await expect(text(`Gibt es zu ${email} ein Konto`)).toBeVisible();
		};
		await connect();
		// The same for one which does not exist
		await reset(newEmail());
		await button('Zurück').click();
		await reset(account.email);
		await field('Code aus der E-Mail').fill(
			await mailbox.codeOf(account.email)
		);
		await field('Neues Login-Passwort').fill('a new login password');
		await field('Wiederholen').fill('a new login password');
		// The new password counts, but nobody says so
		line.losesAnswer = /reset-password/;
		await button('Speichern und anmelden').click();
		await expect(text('Vielleicht gilt dein neues')).toBeVisible();
		line.losesAnswer = undefined;
		await button('Anmelden').click();
		// Made on the server without mails: never confirmed until now
		await expect(heading('Willkommen zurück')).toBeVisible();
		await unlock();
		await expect(button('Sperren')).toBeVisible();
	});
});
