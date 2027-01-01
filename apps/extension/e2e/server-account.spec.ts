import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	PASSWORD,
	alertOf,
	launchExtension,
	openApp,
	openPopup,
	startSetup,
} from './helpers';
import {
	LOGIN_PASSWORD,
	ServerAccount,
	ageSessions,
	enableTwoFactor,
	endToken,
	signIn,
	sql,
	totp,
} from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const NEW_LOGIN = 'another login password';

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let page: Page;
let account: ServerAccount;

test.beforeEach(async () => {
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	({ context, extensionId } = await launchExtension(
		userDataDir,
		'de-DE',
		true
	));
	page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1440, height: 900 });
	account = await ServerAccount.create();
	await account.connect(page);
});
test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
	account.line.close();
});

const button = (name: string, root: Page = page) =>
	root.getByRole('button', { name, exact: true });
const dialog = () => page.getByRole('dialog').or(page.getByRole('alertdialog'));
const inDialog = (name: string) =>
	dialog().getByRole('button', { name, exact: true });
const field = (label: string) => dialog().getByLabel(label, { exact: true });
const notice = (root: Page = page) => root.locator('[data-notice]');

const stored = <T = Record<string, unknown>>(key: string, root = page) =>
	root.evaluate(
		async (name) =>
			Object.values(await chrome.storage.local.get(name)).at(0),
		key
	) as Promise<T | undefined>;
const token = async () => (await stored('srv:session'))?.token as string | null;
const pending = () =>
	page.evaluate(
		async () =>
			Object.entries(await chrome.storage.local.get(null)).filter(
				([key, mark]) => key.startsWith('srv:mark:') && mark !== null
			).length
	);
const askForSync = () =>
	page.evaluate(() =>
		chrome.runtime
			.sendMessage({ type: 'startSync', force: true })
			.catch(() => {})
	);

async function openSettings() {
	await page.goto(page.url().replace(/#.*|$/, '#settings'));
	await expect(
		page.getByRole('heading', { name: 'Konto', exact: true })
	).toBeVisible();
}

async function addNote(title: string) {
	await button('Neu').click();
	await field('Titel').fill(title);
	await field('Adresse').fill('https://example.com/');
	await inDialog('Speichern').click();
	await expect(dialog()).toBeHidden();
	// The list shows when that is done, whatever was opened meanwhile
	await expect(
		page.locator('button[data-row]').filter({ hasText: title })
	).toBeFocused();
}

// The session is over at the server, and WireLock knows
async function expire() {
	await endToken(account.line.origin, (await token())!);
	await askForSync();
	await expect.poll(token).toBeNull();
}

// What the last sync has found. No other one ends from here on.
async function pretend(found: object) {
	await expect
		.poll(async () => (await stored('srv:status'))?.syncedAt)
		.toEqual(expect.any(Number));
	account.line.hold(/\/api\/v1\//);
	// One whose answer was there already still stores what it found
	await page.waitForTimeout(500);
	const now = await stored('srv:status');
	await page.evaluate(
		(status) => chrome.storage.local.set({ 'srv:status': status }),
		{ ...now, ...found }
	);
}

async function typeCode(code: string) {
	await dialog().locator('[data-pin] input').first().focus();
	await page.keyboard.type(code);
}

const signInWith = (password: string) =>
	fetch(`${account.line.origin}/api/auth/sign-in/email`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ email: account.email, password }),
	});

test.describe('settings', () => {
	test('show the server, the account and what belongs to it', async () => {
		await openSettings();
		const host = new URL(account.line.origin).host;
		await expect(page.getByText(host, { exact: true })).toBeVisible();
		await expect(page.getByText('verbunden')).toBeVisible();
		await expect(page.getByText(account.email)).toBeVisible();
		await expect(button('Zwei-Faktor-Anmeldung einrichten')).toBeEnabled();
		// Not an admin
		await expect(button('Einladungscodes verwalten')).toBeHidden();
		await expect(button('Umziehen')).toBeVisible();
	});

	test('ask for the login password if the session is old, and go on', async () => {
		await ageSessions(account.email);
		await openSettings();
		await button('Master-Passwort ändern').click();
		await field('Bisheriges Master-Passwort').fill(PASSWORD);
		await field('Neues Master-Passwort').fill('battery staple 2');
		await field('Wiederholen').fill('battery staple 2');
		await inDialog('Ändern').click();

		await expect(field('Login-Passwort')).toBeFocused();
		// The old master password counts still
		account.line.paths.length = 0;
		await field('Login-Passwort').fill(PASSWORD);
		await expect(
			dialog().getByText('Das ist dein Master-Passwort.')
		).toBeVisible();
		await expect(inDialog('Ändern')).toBeDisabled();
		await page.keyboard.press('Enter');
		expect(account.line.paths.filter((p) => p.includes('/auth/'))).toEqual(
			[]
		);
		await field('Login-Passwort').fill('wrong password');
		await page.keyboard.press('Enter');
		await expect(
			dialog().getByText('Das Login-Passwort stimmt nicht.')
		).toBeVisible();
		await expect(field('Login-Passwort')).toBeFocused();
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await page.keyboard.press('Enter');
		await expect(dialog()).toBeHidden();
		await expect(button('Master-Passwort ändern')).toBeFocused();

		await button('Sperren').click();
		await page
			.getByLabel('Master-Passwort', { exact: true })
			.fill('battery staple 2');
		await button('Entsperren').click();
		await expect(button('Sperren')).toBeVisible();
	});

	test('ask for the code too, before a new recovery key', async () => {
		const other = await account.signIn();
		const { uri } = await enableTwoFactor(account.line.origin, other);
		await ageSessions(account.email);
		await openSettings();
		await button('Neu erzeugen').click();
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await inDialog('Neu erzeugen').click();
		await expect(field('Code der Zwei-Faktor-Anmeldung')).toBeFocused();
		await page.keyboard.type('000000');
		await page.keyboard.press('Enter');
		await expect(
			dialog().getByText('Der Code stimmt nicht.')
		).toBeVisible();
		await field('Code der Zwei-Faktor-Anmeldung').fill(totp(uri));
		await page.keyboard.press('Enter');
		await expect(
			page.getByRole('heading', { name: 'Dein neuer Recovery-Key' })
		).toBeVisible();
	});

	test('sign in again on the way, while signed out', async () => {
		await expire();
		await openSettings();
		await button('Master-Passwort ändern').click();
		await field('Bisheriges Master-Passwort').fill(PASSWORD);
		await field('Neues Master-Passwort').fill('battery staple 2');
		await field('Wiederholen').fill('battery staple 2');
		await inDialog('Ändern').click();
		// The server must never get the new one
		await field('Login-Passwort').fill('battery staple 2');
		await expect(inDialog('Ändern')).toBeDisabled();
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		account.line.losesAnswer = /proof/;
		await inDialog('Ändern').click();
		await expect(
			dialog().getByText('Das Master-Passwort wurde nicht geändert.')
		).toBeVisible();
		account.line.losesAnswer = undefined;
		// Confirmed, and no longer to be seen: it must not stand in the way
		await field('Bisheriges Master-Passwort').fill(LOGIN_PASSWORD);
		await expect(inDialog('Ändern')).toBeEnabled();
		await field('Bisheriges Master-Passwort').fill(PASSWORD);
		await inDialog('Ändern').click();
		await expect(dialog()).toBeHidden();
		await expect(notice()).toBeHidden();
		expect(await token()).toEqual(expect.any(String));
	});

	test('recover with an old session', async () => {
		await openSettings();
		await button('Neu erzeugen').click();
		const groups = page
			.getByRole('group', { name: 'Recovery-Key' })
			.locator('span');
		await expect(groups).toHaveCount(8);
		const key = (await groups.allInnerTexts()).join('-');
		await button('Ich habe ihn abgelegt').click();
		await button('Sperren').click();
		await ageSessions(account.email);
		await button('Recovery-Key verwenden').click();
		const input = (label: string) =>
			page.getByLabel(label, { exact: true });
		await input('Recovery-Key').fill(key);
		await input('Neues Master-Passwort').fill('battery staple 2');
		await input('Wiederholen').fill('battery staple 2');
		await page.keyboard.press('Enter');
		await expect(input('Login-Passwort')).toBeFocused();
		await page.keyboard.type(LOGIN_PASSWORD);
		await page.keyboard.press('Enter');
		// With a new one again
		await expect(
			page.getByRole('heading', { name: 'Dein neuer Recovery-Key' })
		).toBeVisible();
	});

	test('reset the vault with the login password', async () => {
		await openSettings();
		await button('Zurücksetzen').click();
		await field('Tippe zur Bestätigung: zurücksetzen').fill('zurücksetzen');
		await expect(inDialog('Endgültig zurücksetzen')).toBeDisabled();
		await field('Login-Passwort').fill('wrong password');
		await inDialog('Endgültig zurücksetzen').click();
		await expect(
			dialog().getByText('Das Login-Passwort stimmt nicht.')
		).toBeVisible();
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await inDialog('Endgültig zurücksetzen').click();
		await expect(dialog()).toBeHidden();
		// The login stays, the vault does not
		expect((await signInWith(LOGIN_PASSWORD)).status).toBe(200);
	});

	test('say what to do if the server has older keys', async () => {
		await openSettings();
		await pretend({ keys: 'older' });
		await expect(
			alertOf(page).filter({ hasText: 'Der Server hat ältere Schlüssel' })
		).toContainText('Sperre WireLock und entsperre es einmal');
	});
});

test.describe('login password', () => {
	async function fill(old: string, next: string) {
		await openSettings();
		await button('Login-Passwort ändern').click();
		await expect(field('Bisheriges Login-Passwort')).toBeFocused();
		await field('Bisheriges Login-Passwort').fill(old);
		await field('Neues Login-Passwort').fill(next);
		await field('Wiederholen').fill(next);
	}

	test('changes, with a new token, and ends other sessions', async () => {
		const before = await token();
		const other = await account.signIn();
		await fill('wrong password', NEW_LOGIN);
		await inDialog('Ändern').click();
		await expect(
			dialog().getByText('Das Login-Passwort stimmt nicht.')
		).toBeVisible();
		await expect(field('Bisheriges Login-Passwort')).toBeFocused();
		await field('Bisheriges Login-Passwort').fill(LOGIN_PASSWORD);
		await inDialog('Ändern').click();
		await expect(dialog()).toBeHidden();
		await expect(button('Login-Passwort ändern')).toBeFocused();

		expect(await token()).not.toBe(before);
		expect((await signInWith(LOGIN_PASSWORD)).status).toBe(401);
		const ended = await fetch(`${account.line.origin}/api/v1/keys/me`, {
			headers: { authorization: `Bearer ${other}` },
		});
		expect(ended.status).toBe(401);
		// The new token works, also for a change which needs the key proof
		await button('Neu erzeugen').click();
		await expect(
			page.getByRole('heading', { name: 'Dein neuer Recovery-Key' })
		).toBeVisible();
	});

	test('changes with an old session, after a login in between', async () => {
		await ageSessions(account.email);
		await fill(LOGIN_PASSWORD, NEW_LOGIN);
		account.line.paths.length = 0;
		await inDialog('Ändern').click();
		await expect(dialog()).toBeHidden();
		const sent = account.line.paths.filter((p) => /sign-in|change/.test(p));
		expect(sent.map((path) => path.split('/').at(-1))).toEqual([
			'change-password',
			'email',
			'change-password',
		]);
		expect((await signInWith(LOGIN_PASSWORD)).status).toBe(401);
		expect((await signInWith(NEW_LOGIN)).status).toBe(200);
	});

	test('never gets the master password', async () => {
		await fill(LOGIN_PASSWORD, PASSWORD);
		account.line.paths.length = 0;
		await inDialog('Ändern').click();
		await expect(
			dialog().getByText('Das ist dein Master-Passwort.')
		).toBeVisible();
		await expect(field('Neues Login-Passwort')).toBeFocused();
		expect(account.line.paths.filter((p) => p.includes('/auth/'))).toEqual(
			[]
		);
	});

	test('finds out which one counts after a lost answer', async () => {
		account.line.losesAnswer = /change-password/;
		await fill(LOGIN_PASSWORD, NEW_LOGIN);
		await inDialog('Ändern').click();
		await expect(dialog().getByText('Vielleicht gilt dein')).toBeVisible();
		expect((await signInWith(NEW_LOGIN)).status).toBe(200);
		account.line.losesAnswer = undefined;
		await inDialog('Ändern').click();
		await expect(dialog()).toBeHidden();
		await askForSync();
		await expect(page.getByText('verbunden')).toBeVisible();
	});

	test('sends what was typed at the click', async () => {
		await fill(LOGIN_PASSWORD, NEW_LOGIN);
		const release = account.line.hold(/change-password/);
		await inDialog('Ändern').click();
		await expect
			.poll(() => account.line.paths.some((p) => /change-pass/.test(p)))
			.toBe(true);
		await field('Neues Login-Passwort').fill('typed too late');
		release();
		await expect(dialog()).toBeHidden();
		expect((await signInWith(NEW_LOGIN)).status).toBe(200);
	});
});

// Typed where the login password belongs, it must not leave the device
test.describe('the master password as the login password', () => {
	const sent = () => account.line.paths.filter((p) => p.includes('/auth/'));
	async function isRefused(submit: string) {
		await field('Login-Passwort').fill(PASSWORD);
		account.line.paths.length = 0;
		await inDialog(submit).click();
		await expect(field('Login-Passwort')).toBeFocused();
		await expect(
			dialog().getByText('Das ist dein Master-Passwort.')
		).toBeVisible();
		expect(sent()).toEqual([]);
	}

	test('is not sent by the reset', async () => {
		await openSettings();
		await button('Zurücksetzen').click();
		await field('Tippe zur Bestätigung: zurücksetzen').fill('zurücksetzen');
		await isRefused('Endgültig zurücksetzen');
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await inDialog('Endgültig zurücksetzen').click();
		await expect(dialog()).toBeHidden();
	});

	test('cannot be told while locked, and the reset still works', async () => {
		await button('Sperren').click();
		await button('Recovery-Key verwenden').click();
		await button('Ich habe auch den Recovery-Key nicht mehr').click();
		await field('Tippe zur Bestätigung: zurücksetzen').fill('zurücksetzen');
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await inDialog('Endgültig zurücksetzen').click();
		await expect(
			page.getByRole('heading', { name: 'Master-Passwort festlegen' })
		).toBeVisible();
	});

	test('is not sent when two-factor is switched on', async () => {
		await openSettings();
		await button('Zwei-Faktor-Anmeldung einrichten').click();
		await isRefused('Weiter');
	});

	test('is not sent when two-factor is switched off', async () => {
		await enableTwoFactor(account.line.origin, await account.signIn());
		await openSettings();
		await button('Zwei-Faktor-Anmeldung ausschalten').click();
		await isRefused('Ausschalten');
	});

	test('is not sent before a new recovery key', async () => {
		await ageSessions(account.email);
		await openSettings();
		await button('Neu erzeugen').click();
		await isRefused('Neu erzeugen');
	});

	test('is sent as the old one only on purpose', async () => {
		await openSettings();
		await button('Login-Passwort ändern').click();
		await field('Bisheriges Login-Passwort').fill(PASSWORD);
		await field('Neues Login-Passwort').fill(NEW_LOGIN);
		await field('Wiederholen').fill(NEW_LOGIN);
		account.line.paths.length = 0;
		const warning = alertOf(page).filter({
			hasText: 'Das ist dein Master-Passwort',
		});
		// The usual button only says it once more
		for (let i = 0; i < 2; i++) {
			await inDialog('Ändern').click();
			await expect(warning).toBeFocused();
		}
		expect(sent()).toEqual([]);
		await inDialog('Trotzdem senden').click();
		await expect(
			dialog().getByText('Das Login-Passwort stimmt nicht.')
		).toBeVisible();
		await expect(warning).toBeHidden();
	});

	test('is sent to sign in again only on purpose', async () => {
		await expire();
		await button('Anmelden').click();
		await field('Login-Passwort').fill(PASSWORD);
		account.line.paths.length = 0;
		await inDialog('Anmelden').click();
		const warning = alertOf(page).filter({
			hasText: 'Das ist dein Master-Passwort',
		});
		await expect(warning).toBeFocused();
		expect(sent()).toEqual([]);
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await expect(warning).toBeHidden();
		await field('Login-Passwort').fill(PASSWORD);
		await inDialog('Anmelden').click();
		await inDialog('Trotzdem senden').click();
		await expect(
			dialog().getByText('E-Mail oder Login-Passwort stimmt nicht.')
		).toBeVisible();
	});
});

test.describe('two factors', () => {
	const uriOf = async () => {
		const groups = dialog().locator('code span');
		await expect(groups.first()).toBeVisible();
		const secret = (await groups.allInnerTexts()).join('');
		return `otpauth://totp/WireLock?secret=${secret}`;
	};
	async function begin() {
		await openSettings();
		await button('Zwei-Faktor-Anmeldung einrichten').click();
		await expect(field('Login-Passwort')).toBeFocused();
		await page.keyboard.type(LOGIN_PASSWORD);
		await page.keyboard.press('Enter');
		return uriOf();
	}
	const codes = () =>
		dialog()
			.getByRole('list', { name: 'Ersatzcodes' })
			.getByRole('listitem');
	const isOn = async () => {
		const answer = await signInWith(LOGIN_PASSWORD);
		return answer.headers.has('set-two-factor-token');
	};

	test('turn on with a valid code, show the backup codes once, turn off', async () => {
		const uri = await begin();
		await expect(
			dialog().getByRole('img', { name: /QR-Code/ })
		).toBeVisible();
		await expect(dialog().getByRole('img')).not.toHaveAccessibleName(
			/secret/
		);
		await typeCode('000000');
		await page.keyboard.press('Enter');
		await expect(
			dialog().getByText('Der Code stimmt nicht.')
		).toBeVisible();
		expect(await isOn()).toBe(false);
		await typeCode(totp(uri));
		await page.keyboard.press('Enter');

		await expect(codes()).toHaveCount(10);
		const backup = await codes().allInnerTexts();
		await page.keyboard.press('Escape');
		await expect(codes()).toHaveCount(10);
		const sheet = page.locator('[data-print]');
		const heading = sheet.getByText('WireLock – Ersatzcodes für');
		await expect(heading).toBeHidden();
		await page.emulateMedia({ media: 'print' });
		await expect(sheet.locator('li').first()).toBeVisible();
		await expect(heading).toContainText(new URL(account.line.origin).host);
		await expect(sheet.getByText('für die Anmeldung am')).toBeVisible();
		await expect(inDialog('Drucken')).toBeHidden();
		await page.emulateMedia({ media: 'screen' });
		await inDialog('Ich habe sie abgelegt').click();
		await expect(dialog()).toBeHidden();
		await expect(page.getByText('eingerichtet')).toBeVisible();
		expect(await isOn()).toBe(true);
		const everything = await page.evaluate(async () =>
			JSON.stringify([
				await chrome.storage.local.get(null),
				await chrome.storage.session.get(null),
			])
		);
		for (const secret of [
			...backup,
			new URL(uri).searchParams.get('secret')!,
		])
			expect(everything).not.toContain(secret);

		// The session is new enough: only the password
		await button('Zwei-Faktor-Anmeldung ausschalten').click();
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await inDialog('Ausschalten').click();
		await expect(dialog()).toBeHidden();
		await expect(button('Zwei-Faktor-Anmeldung einrichten')).toBeEnabled();
		expect(await isOn()).toBe(false);
	});

	test('stay off if the dialog closes before', async () => {
		await begin();
		await page.keyboard.press('Escape');
		await expect(dialog()).toBeHidden();
		await expect(button('Zwei-Faktor-Anmeldung einrichten')).toBeFocused();
		expect(await isOn()).toBe(false);
	});

	test('show the backup codes also if the answer is lost', async () => {
		const uri = await begin();
		account.line.losesAnswer = /verify-totp|sign-in/;
		await typeCode(totp(uri));
		await page.keyboard.press('Enter');
		await expect(codes()).toHaveCount(10);
		await expect(dialog()).toContainText('Vielleicht ist die');
		await expect(dialog()).toContainText('antwortet nicht');
		// Something else than a dead line
		await page.route('**/sign-in/email', (route) =>
			route.fulfill({
				status: 429,
				json: { code: 'RL' },
			})
		);
		account.line.losesAnswer = undefined;
		await inDialog('Noch einmal prüfen').click();
		await expect(dialog()).toContainText('Sekunden');
		await expect(dialog()).not.toContainText('antwortet nicht');
		await page.unroute('**/sign-in/email');
		await inDialog('Noch einmal prüfen').click();
		await expect(dialog().getByText('Vielleicht ist die')).toBeHidden();
		await expect(codes()).toHaveCount(10);
		expect(await isOn()).toBe(true);
		const [code] = await codes().allInnerTexts();
		await inDialog('Ich habe sie abgelegt').click();

		// They count
		await ageSessions(account.email);
		await button('Zwei-Faktor-Anmeldung ausschalten').click();
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await inDialog('Ausschalten').click();
		await field('Code der Zwei-Faktor-Anmeldung').fill(code);
		await page.keyboard.press('Enter');
		await expect(dialog()).toBeHidden();
		expect(await isOn()).toBe(false);
	});

	test('go on with the next code if nothing had arrived', async () => {
		const uri = await begin();
		await page.route('**/verify-totp', (route) => route.abort(), {
			times: 1,
		});
		await typeCode(totp(uri));
		await page.keyboard.press('Enter');
		await expect(
			dialog().getByText('ist noch nicht eingeschaltet')
		).toBeVisible();
		await typeCode(totp(uri));
		await page.keyboard.press('Enter');
		await expect(codes()).toHaveCount(10);
	});
});

test.describe('signing out', () => {
	const leave = () => page.getByRole('button', { name: 'Abmelden' });
	const isEmpty = async () => {
		const data = await page.evaluate(() => chrome.storage.local.get(null));
		return !Object.keys(data).some((key) => key.startsWith('srv:'));
	};

	test('removes the copy after a last sync', async () => {
		await addNote('Unsent');
		const old = (await token())!;
		await openSettings();
		await leave().click();
		await expect(dialog()).toContainText(
			'Die Kopie auf diesem Gerät wird dabei entfernt.'
		);
		await expect(inDialog('Abbrechen')).toBeFocused();
		await inDialog('Abmelden').click();
		await expect(
			page.getByRole('heading', { name: 'Was möchtest du tun?' })
		).toBeVisible();
		await expect.poll(isEmpty).toBe(true);
		// The app asks for it only after the copy is gone
		await expect
			.poll(async () => {
				const { status } = await fetch(
					`${account.line.origin}/api/v1/keys/me`,
					{ headers: { authorization: `Bearer ${old}` } }
				);
				return status;
			})
			.toBe(401);
		await account.connect(page);
		await expect(page.getByText('Unsent').first()).toBeVisible();
	});

	test('counts what is not sent, and discards it only on purpose', async () => {
		account.line.cut();
		await addNote('One');
		await addNote('Two');
		await openSettings();
		await leave().click();
		await expect(dialog()).toContainText(
			'2 Änderungen sind noch nicht auf dem Server'
		);
		await expect(inDialog('Trotzdem abmelden')).toBeHidden();
		await inDialog('Abmelden').click();
		await expect(inDialog('Trotzdem abmelden')).toBeVisible();
		await expect(dialog()).toContainText('WireLock kann nicht prüfen');
		await expect(dialog()).toContainText('2 Änderungen sind noch nicht');
		await expect(inDialog('Abbrechen')).toBeFocused();
		await page.keyboard.press('Enter');
		await expect(dialog()).toBeHidden();
		expect(await pending()).toBe(2);

		await leave().click();
		await inDialog('Abmelden').click();
		await inDialog('Trotzdem abmelden').click();
		await expect.poll(isEmpty).toBe(true);
	});

	test('can be cancelled while a sync hangs', async () => {
		await addNote('Kept');
		const release = account.line.hold(/\/api\/v1\//);
		await openSettings();
		await leave().click();
		await inDialog('Abmelden').click();
		await expect(dialog()).toContainText('Du kannst jederzeit abbrechen.');
		await inDialog('Abbrechen').click();
		await expect(dialog()).toBeHidden();
		await expect(leave()).toBeFocused();
		release();
		await askForSync();
		await expect.poll(pending, { timeout: 15_000 }).toBe(0);
		expect(await token()).toEqual(expect.any(String));
		expect(await isEmpty()).toBe(false);
	});

	test('warns also where another login is chosen', async () => {
		const other = await ServerAccount.create();
		other.line.close();
		account.line.cut();
		await addNote('Only here');
		// As if the window had closed before the place was stored
		await page.evaluate(() =>
			chrome.storage.local.remove(['savingMethod', 'srv:session'])
		);
		await page.goto(page.url().replace(/#.*$/, ''));
		await page.reload();
		account.line.mend();
		await startSetup(page);
		await page
			.getByRole('radio', { name: 'Eigener Server' })
			.check({ force: true });
		await button('Weiter').click();
		await page.getByLabel('Server-Adresse').fill(account.line.origin);
		await button('Weiter').click();
		await page.getByLabel('E-Mail').fill(other.email);
		await page
			.getByLabel('Login-Passwort', { exact: true })
			.fill(LOGIN_PASSWORD);
		await button('Anmelden').click();
		await button('Auf diesem Gerät abmelden').click();
		await expect(dialog()).toContainText('1 Änderung ist noch nicht');
		await inDialog('Abbrechen').click();
		expect(await pending()).toBe(1);
		await button('Auf diesem Gerät abmelden').click();
		await inDialog('Trotzdem abmelden').click();
		await expect(
			page.getByText('Du bist auf diesem Gerät abgemeldet.')
		).toBeVisible();
		expect(await pending()).toBe(0);
	});

	test('offers no way back once the copy is gone', async () => {
		account.line.cut();
		// As if the window had closed before the place was stored
		await page.evaluate(() => chrome.storage.local.remove('savingMethod'));
		await page.goto(page.url().replace(/#.*$/, ''));
		await page.reload();
		await button('Mit anderem Konto anmelden').click();
		await inDialog('Abmelden').click();
		await expect(inDialog('Trotzdem abmelden')).toBeVisible();
		account.line.mend();
		const release = account.line.hold(/sign-out/);
		await inDialog('Trotzdem abmelden').click();
		await expect(dialog()).toContainText('Die Kopie ist entfernt.');
		await expect(dialog()).not.toContainText('jederzeit abbrechen');
		await expect(inDialog('Abbrechen')).toBeHidden();
		release();
		await expect(dialog()).toBeHidden();
		await expect(page.getByLabel('Server-Adresse')).toBeVisible();
	});

	test('asks once more if the server cannot be asked', async () => {
		account.line.cut();
		await openSettings();
		await leave().click();
		await inDialog('Abmelden').click();
		await expect(dialog()).toContainText('WireLock kann nicht prüfen');
		expect(await isEmpty()).toBe(false);
		await inDialog('Trotzdem abmelden').click();
		await expect.poll(isEmpty).toBe(true);
	});

	test('names every reason, newer keys too', async () => {
		account.line.cut();
		await addNote('One');
		await pretend({ keys: 'older' });
		await openSettings();
		await leave().click();
		await inDialog('Abmelden').click();
		await expect(inDialog('Trotzdem abmelden')).toBeVisible();
		await expect(dialog()).toContainText('1 Änderung ist noch nicht');
		await expect(dialog()).toContainText('neueres Passwort gibt es nur');
	});

	test('is possible while locked, if the server is gone', async () => {
		account.line.cut();
		await addNote('Only here');
		await button('Sperren').click();
		await button('Recovery-Key verwenden').click();
		await button('Vom Server abmelden').click();
		await expect(dialog()).toContainText('1 Änderung ist noch nicht');
		await inDialog('Abmelden').click();
		await expect(dialog()).toContainText('WireLock kann nicht prüfen');
		await expect(inDialog('Abbrechen')).toBeFocused();
		expect(await isEmpty()).toBe(false);
		await inDialog('Trotzdem abmelden').click();
		await expect(
			page.getByRole('heading', { name: 'Was möchtest du tun?' })
		).toBeVisible();
		await expect.poll(isEmpty).toBe(true);
	});

	test('says that the passkeys go, if there are any', async () => {
		const warning = dialog().getByText(
			'Deine Passkeys in diesem Browser werden entfernt'
		);
		await openSettings();
		await leave().click();
		await expect(inDialog('Abbrechen')).toBeFocused();
		await expect(warning).toHaveCount(0);
		await inDialog('Abbrechen').click();

		const cdp = await context.newCDPSession(page);
		await cdp.send('WebAuthn.enable');
		await cdp.send('WebAuthn.addVirtualAuthenticator', {
			options: {
				protocol: 'ctap2',
				ctap2Version: 'ctap2_1',
				transport: 'internal',
				hasResidentKey: true,
				hasUserVerification: true,
				isUserVerified: true,
				hasPrf: true,
			},
		});
		await button('Passkey einrichten').click();
		await field('Name').fill('Laptop');
		await field('Master-Passwort').fill(PASSWORD);
		await inDialog('Passkey anlegen').click();
		await expect(dialog()).toBeHidden();
		expect(await stored('passkeys')).toHaveLength(1);

		// On the lock screen it can be the last way in
		await button('Sperren').click();
		await button('Recovery-Key verwenden').click();
		await button('Vom Server abmelden').click();
		await expect(warning).toBeVisible();
		await inDialog('Abmelden').click();
		await expect.poll(() => stored('passkeys')).toEqual([]);
		// Not that the login has expired
		await expect(
			page.getByRole('heading', { name: 'Was möchtest du tun?' })
		).toBeVisible();
	});

	test('warns more while signed out', async () => {
		await expire();
		await openSettings();
		await leave().click();
		await expect(dialog()).toContainText('kann deshalb nicht prüfen');
	});
});

test.describe('invitation codes', () => {
	test.beforeEach(async () => {
		await sql(
			`UPDATE User SET role = 'admin' WHERE email = '${account.email}'`
		);
	});

	const row = (text: string) =>
		page.getByRole('row').filter({ hasText: text });

	test('are made, copied, recognised and taken back', async () => {
		await openSettings();
		await button('Einladungscodes verwalten').click();
		await expect(
			page.getByRole('heading', { name: 'Einladungscodes', level: 1 })
		).toBeFocused();
		const email = `${crypto.randomUUID()}@example.com`;
		await page.getByLabel('E-Mail (optional)').fill('no address');
		await button('Code erzeugen').click();
		await expect(page.getByText('Prüfe die E-Mail-Adresse.')).toBeVisible();
		await page.getByLabel('E-Mail (optional)').fill(email);
		await button('Code erzeugen').click();
		await expect(row(email)).toBeVisible();
		const code = await row(email).locator('code').innerText();
		await context.grantPermissions(['clipboard-read', 'clipboard-write']);
		await button(`Kopieren: ${code}`).click();
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
			code
		);

		await sql(
			`UPDATE InstanceInvite SET expiresAt = NOW() - INTERVAL 1 DAY WHERE code = '${code}'`
		);
		await page.reload();
		await expect(row(email)).toContainText('abgelaufen');
		await sql(
			`UPDATE InstanceInvite SET usedAt = NOW() WHERE code = '${code}'`
		);
		await page.reload();
		await expect(row(email)).toContainText('benutzt');
		await expect(button(`Zurückziehen: ${code}`)).toBeHidden();
		await sql(
			`UPDATE InstanceInvite SET usedAt = NULL WHERE code = '${code}'`
		);
		await page.reload();
		await button(`Zurückziehen: ${code}`).click();
		await expect(row(email)).toBeHidden();
	});

	test('go on at the server which another window has chosen', async () => {
		await openSettings();
		await button('Einladungscodes verwalten').click();
		await expect(button('Code erzeugen')).toBeVisible();
		const login = await stored('srv:session');
		const save = (value?: object) =>
			page.evaluate(
				(value) => chrome.storage.local.set({ 'srv:session': value }),
				value
			);
		await save({ ...login, origin: 'https://other.example.com' });
		await button('Code erzeugen').click();
		await expect(alertOf(page)).toContainText('ein anderer Server gewählt');
		await expect(alertOf(page)).not.toContainText('Dialog');
		await save(login);
		await button('Noch einmal versuchen').click();
		await expect(alertOf(page)).toBeHidden();
		await button('Code erzeugen').click();
		await expect(page.locator('[data-invite]')).toHaveCount(1);
	});

	test('disappear without an error for who is no admin any more', async () => {
		await openSettings();
		await expect(button('Einladungscodes verwalten')).toBeVisible();
		await sql(
			`UPDATE User SET role = NULL WHERE email = '${account.email}'`
		);
		await button('Einladungscodes verwalten').click();
		await expect(
			page.getByRole('heading', { name: 'Einstellungen', level: 1 })
		).toBeVisible();
		await expect(alertOf(page)).toBeHidden();
		await expect(button('Einladungscodes verwalten')).toBeHidden();
	});
});

test.describe('notices', () => {
	test('say nothing about a short disturbance, then count the changes', async () => {
		account.line.cut();
		await addNote('Later');
		await askForSync();
		await expect
			.poll(async () => (await stored('srv:status'))?.offlineSince)
			.toEqual(expect.any(Number));
		await expect(notice()).toBeHidden();
		await expect(notice()).toContainText('Du arbeitest offline', {
			timeout: 15_000,
		});
		await expect(notice()).toContainText('Deine Änderung geht');
		await expect(
			page.getByText('Offline, 1 Änderung wartet')
		).toBeVisible();
		const spoken = page
			.locator('p[role="status"]')
			.filter({ hasText: 'Du arbeitest offline' });
		await expect(spoken).toHaveText('Du arbeitest offline');
		await addNote('Another');
		await expect(notice()).toContainText('Deine 2 Änderungen');
		await expect(spoken).toHaveText('Du arbeitest offline');

		const popup = await openPopup(context, extensionId);
		await expect(notice(popup)).toContainText(
			'Offline. 2 Änderungen gehen später an den Server.'
		);
		await popup.close();
		account.line.mend();
		await askForSync();
		await expect(notice()).toBeHidden({ timeout: 15_000 });
		await expect(page.getByText('Synchron', { exact: true })).toBeVisible();
	});

	test('say in the settings too that the sync is disturbed', async () => {
		await openSettings();
		await expect(
			page.getByText('verbunden', { exact: true })
		).toBeVisible();
		await pretend({ keys: 'other' });
		await expect(page.getByText('verbunden', { exact: true })).toBeHidden();
		await expect(page.getByText('Abgleich gestört')).toHaveCount(2);
	});

	test('lead back to the sign-in, over what is shown', async () => {
		await expire();
		await expect(notice()).toContainText('Bitte neu anmelden');
		await notice().getByRole('button', { name: 'Anmelden' }).click();
		await expect(field('E-Mail')).toHaveValue(account.email);
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await page.keyboard.press('Enter');
		await expect(dialog()).toBeHidden();
		await expect(notice()).toBeHidden();
		await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
		await expect.poll(token).toEqual(expect.any(String));
	});

	test('go on without the sync until the next sign-in', async () => {
		await expire();
		const popup = await openPopup(context, extensionId);
		await expect(
			popup.getByText('Bitte neu anmelden', { exact: true }).last()
		).toBeVisible();
		await button('Ohne Abgleich weiter', popup).click();
		await expect(button('Neue Notiz', popup)).toBeVisible();
		await expect(button('Ohne Abgleich weiter', popup)).toBeHidden();
		await expect(notice()).toBeHidden();
		await expect(page.getByText('abgemeldet')).toBeVisible();
		await popup.reload();
		await expect(button('Vollseite öffnen', popup)).toBeVisible();
		await expect(button('Ohne Abgleich weiter', popup)).toBeHidden();

		await account.useToken(page, await account.signIn());
		await askForSync();
		await expect(page.getByText('Synchron', { exact: true })).toBeVisible();
	});

	test('open the sign-in from the popup, also in a new tab', async () => {
		await expire();
		const other = await openApp(context, extensionId, 'signin');
		await expect(
			other
				.getByRole('dialog')
				.getByLabel('Login-Passwort', { exact: true })
		).toBeVisible();
		await other.close();
		const popup = await openPopup(context, extensionId);
		await button('Anmelden', popup).click();
		await expect(field('Login-Passwort')).toBeVisible();
		expect(new URL(page.url()).hash).toBe('');
	});

	test('offer an empty account the vaults of this device', async () => {
		const email = `${crypto.randomUUID()}@example.com`;
		const mine = await signIn(account.line.origin, 'sign-up', email);
		await expire();
		await notice().getByRole('button', { name: 'Anmelden' }).click();
		await field('E-Mail').fill(email);
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await page.keyboard.press('Enter');
		await expect(dialog()).toBeHidden();
		await addNote('Only here');
		await askForSync();

		await expect(notice()).toContainText(
			'Dieses Konto auf dem Server ist leer',
			{ timeout: 15_000 }
		);
		await expect(notice()).toContainText(email);
		await expect(page.getByText('Synchron', { exact: true })).toBeHidden();
		const upload = notice().getByRole('button', {
			name: 'Tresore dieses Geräts in dieses Konto hochladen',
		});
		await upload.click();
		await expect(notice()).toContainText(
			'Dieser Tresor gehört dort schon zu einem anderen Konto'
		);
		// The server was set up anew
		await sql(`DELETE FROM User WHERE email = '${account.email}'`);
		await upload.click();
		await expect(notice()).toBeHidden({ timeout: 15_000 });
		await expect(page.getByText('Synchron', { exact: true })).toBeVisible();
		expect(await pending()).toBe(0);
		await endToken(account.line.origin, mine);
	});

	test.describe('about vaults which were deleted on the server', () => {
		test.beforeEach(async () => {
			await addNote('First');
			await expect.poll(pending, { timeout: 15_000 }).toBe(0);
			account.line.cut();
			await addNote('Never sent');
			account.line.mend();
			await account.erase();
			await askForSync();
			await expect(notice()).toContainText(
				'Deine Tresore wurden auf dem Server gelöscht'
			);
		});

		test('keep all of it in this browser', async () => {
			await expect(
				page.getByText('Synchron', { exact: true })
			).toBeHidden();
			const popup = await openPopup(context, extensionId);
			await expect(notice(popup)).toContainText(
				'Deine Tresore wurden auf dem Server gelöscht'
			);
			await expect(
				notice(popup).getByRole('button', { name: 'Vollseite öffnen' })
			).toBeVisible();
			await popup.close();

			await page.reload();
			await notice()
				.getByRole('button', { name: 'In diesem Browser behalten' })
				.click();
			await expect(dialog()).toContainText('auch was nie gesendet wurde');
			await expect(dialog().getByLabel('Login-Passwort')).toHaveCount(0);
			await inDialog('In diesem Browser behalten').click();
			await expect(dialog()).toBeHidden();
			await expect(notice()).toBeHidden();
			await expect(page.getByText('Nur in diesem Browser')).toBeVisible();
			for (const title of ['First', 'Never sent'])
				await expect(
					page
						.locator('li button[data-row]')
						.filter({ hasText: title })
				).toBeVisible();
			expect(await stored('srv:session')).toBeFalsy();
			expect(await stored('savingMethod')).toBe('local');
		});

		test('stay in the settings too', async () => {
			await openSettings();
			await button('Umziehen').click();
			await expect(dialog()).toContainText('In diesem Browser behalten?');
			await inDialog('In diesem Browser behalten').click();
			await expect(dialog()).toBeHidden();
			await expect.poll(() => stored('savingMethod')).toBe('local');
		});

		test('or delete it after the question', async () => {
			const drop = notice().getByRole('button', {
				name: 'Auf diesem Gerät löschen',
			});
			await drop.click();
			await expect(dialog()).toContainText(
				'1 Änderung gibt es nur auf diesem Gerät'
			);
			await inDialog('Abbrechen').click();
			await expect(drop).toBeVisible();
			await drop.click();
			await inDialog('Auf diesem Gerät löschen').click();
			await expect(
				page.getByRole('radio', { name: 'Neu anfangen' })
			).toBeVisible();
		});
	});

	test('say that the account is full, without blocking', async () => {
		await pretend({ refused: { 'wl1:item:x': 'S-FL' } });
		await expect(notice()).toContainText(
			'Dein Konto auf dem Server ist voll'
		);
		await notice().getByRole('button', { name: 'Einstellungen' }).click();
		await expect(
			page.getByRole('heading', { name: 'Einstellungen', level: 1 })
		).toBeFocused();
	});
});

test('says that the vault was deleted on another device', async () => {
	const answer = await fetch(`${account.line.origin}/api/v1/keys/me`, {
		method: 'DELETE',
		headers: {
			authorization: `Bearer ${await signIn(account.line.origin, 'sign-in', account.email)}`,
		},
	});
	expect(answer.ok).toBe(true);
	await askForSync();
	await expect(page.getByText('Dein Tresor wurde gelöscht')).toBeVisible();
	const popup = await openPopup(context, extensionId);
	await expect(popup.getByText('Dein Tresor wurde gelöscht')).toBeVisible();
	await expect(button('Einrichten', popup)).toBeVisible();
});
