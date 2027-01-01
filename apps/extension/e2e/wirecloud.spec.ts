// The sign-in through WireCloud, against a server in that mode and a WireCloud of the
// tests. That one has a single next answer, so these tests run one after the other.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_ORIGIN, CLOUD_PORT, CLOUD_URL } from './cloud';
import {
	PASSWORD,
	createVault,
	launchExtension,
	openApp,
	openPopup,
	passEnded,
	readRecoveryKey,
	startSetup,
} from './helpers';
import { Line, ageSessions, endToken, signIn, sql } from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

test.describe.configure({ mode: 'default' });

let dirs: string[];
let contexts: BrowserContext[];
// WireCloud sends the browser back to the server itself. The cookie for that counts
// for every port of `localhost`.
let lines: Line[];
let line: Line;
let context: BrowserContext;
let extensionId: string;
let page: Page;
let person: { sub: string; email: string };

const post = (url: string, body: unknown, token?: string) =>
	fetch(url, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			...(token && { authorization: `Bearer ${token}` }),
		},
		body: JSON.stringify(body),
	});
// What WireCloud says to the next sign-in
const answers = (next: object) => post(`${CLOUD_URL}/test/next`, next);
const wc = { ver: 1, memberships: [], acr: 'pwd', amr: ['pwd'] };
const welcome = (who = person) =>
	answers({ ...who, wc: { ...wc, private_access: true } });
const refuse = (error: string) =>
	answers({ ...person, wc: { ...wc, private_access: false, error } });
// Whether WireCloud asks first. Otherwise the browser is still signed in there.
const asks = (value: boolean) => post(`${CLOUD_URL}/test/page`, value);
const newPerson = () => {
	const id = crypto.randomUUID();
	return { sub: id, email: `${id}@example.com` };
};

// A device of its own
async function launch(locale: 'de-DE' | 'en-US' = 'de-DE') {
	const dir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	dirs.push(dir);
	({ context, extensionId } = await launchExtension(dir, locale, 'cloud'));
	contexts.push(context);
	line = await Line.open(CLOUD_PORT);
	lines.push(line);
	page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1440, height: 900 });
}

test.beforeEach(async () => {
	[dirs, contexts, lines] = [[], [], []];
	person = newPerson();
	await welcome();
	await asks(true);
	await launch();
});
test.afterEach(async () => {
	for (const each of contexts) await each.close();
	for (const each of lines) each.close();
	for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const button = (name: string, root = page) =>
	root.getByRole('button', { name, exact: true });
const heading = (name: string) =>
	page.getByRole('heading', { name, exact: true });
const dialog = () => page.getByRole('dialog').or(page.getByRole('alertdialog'));
const inDialog = (name: string) =>
	dialog().getByRole('button', { name, exact: true });
const alert = () => page.locator('[role="alert"], [role="status"]');
const waiting = () => heading('Melde dich im WireCloud-Fenster an');
const login = () =>
	page.evaluate(
		async () =>
			(await chrome.storage.local.get('srv:session'))['srv:session']
	) as Promise<
		| { token: string | null; email?: string; cloud?: true; id?: string }
		| null
		| undefined
	>;
const token = async () => (await login())?.token;
const askForSync = () =>
	page.evaluate(() =>
		chrome.runtime
			.sendMessage({ type: 'startSync', force: true })
			.catch(() => {})
	);

async function connect() {
	await startSetup(page);
	await page
		.getByRole('radio', { name: 'Eigener Server' })
		.check({ force: true });
	await button('Weiter').click();
	await page.getByLabel('Server-Adresse').fill(line.origin);
	await button('Weiter').click();
}

// The window which the click opens
async function openWindow(name = 'Mit WireCloud anmelden'): Promise<Page> {
	const [window] = await Promise.all([
		context.waitForEvent('page'),
		button(name).click(),
	]);
	await expect(window.getByRole('link', { name: 'Sign in' })).toBeVisible();
	return window;
}
const signInAt = (window: Page) =>
	window.getByRole('link', { name: 'Sign in' }).click();
const enter = async () => signInAt(await openWindow());

// Signs in at the window which the click opens, but its answer comes only after
// `leave`
async function signInTooLate(name: string, leave: () => Promise<unknown>) {
	const held = Promise.withResolvers<void>();
	await page.route('**/wirecloud/token', async (route) => {
		await held.promise;
		await route.continue();
	});
	const asked = page.waitForRequest('**/wirecloud/token');
	await signInAt(await openWindow(name));
	await asked;
	await leave();
	const answered = page.waitForResponse('**/wirecloud/token');
	held.resolve();
	await answered;
	// Can only miss that something still happens, never fail wrongly
	await page.waitForTimeout(1000);
	await page.unroute('**/wirecloud/token');
}

// A vault on this device, which came to be with a sign-in through WireCloud.
// Returns its recovery key.
async function setUp(): Promise<string> {
	await connect();
	await enter();
	await page.getByLabel('Master-Passwort', { exact: true }).fill(PASSWORD);
	await page.getByLabel('Wiederholen').fill(PASSWORD);
	await button('Weiter').click();
	const key = await readRecoveryKey(page);
	await page
		.getByText('Ich habe den Key an einem sicheren Ort abgelegt.')
		.click();
	await button('WireLock öffnen').click();
	await expect(button('Sperren')).toBeVisible();
	// The question about the key of an organisation can be there at once
	await expect(
		page
			.getByText('Synchron', { exact: true })
			.or(page.getByText('Schlüssel prüfen', { exact: true }))
			.first()
	).toBeVisible();
	return key;
}
async function unlock(password = PASSWORD) {
	await page.getByLabel('Master-Passwort', { exact: true }).fill(password);
	await button('Entsperren').click();
	await expect(button('Sperren')).toBeVisible();
}
async function addBookmark(title: string) {
	await button('Neu').click();
	await dialog().getByLabel('Titel', { exact: true }).fill(title);
	await dialog()
		.getByLabel('Adresse', { exact: true })
		.fill('https://example.com/');
	await inDialog('Speichern').click();
	await expect(dialog()).toBeHidden();
	await expect(row(title)).toBeVisible();
}
const row = (title: string) =>
	page.locator('button[data-row]').filter({ hasText: title });
async function openSettings() {
	await page.goto(page.url().replace(/#.*|$/, '#settings'));
	await expect(heading('Einstellungen')).toBeVisible();
}

// The keys on the server
async function keys(): Promise<unknown> {
	const answer = await fetch(`${CLOUD_ORIGIN}/api/v1/keys/me`, {
		headers: { authorization: `Bearer ${await token()}` },
	});
	return answer.json();
}
// The vaults on this device, and their keys
const copy = () =>
	page.evaluate(async () =>
		Object.fromEntries(
			Object.entries(await chrome.storage.local.get(null)).filter(
				([key]) => /^(srv:)?wl1:/.test(key)
			)
		)
	);
// Another page of this device locks all of them
async function lockElsewhere() {
	const other = await openApp(context, extensionId);
	await button('Sperren', other).click();
	await expect(button('Entsperren')).toBeVisible();
	await other.close();
}
async function fillRecovery(key: string) {
	await page.getByLabel('Recovery-Key', { exact: true }).fill(key);
	for (const name of ['Neues Master-Passwort', 'Wiederholen'])
		await page.getByLabel(name, { exact: true }).fill('battery staple 2');
	await button('Entsperren und ändern').click();
	await expect(page.getByText('Beim Fortfahren öffnet sich')).toBeVisible();
}
async function askForReset() {
	await openSettings();
	await button('Zurücksetzen').click();
	await dialog()
		.getByLabel('Tippe zur Bestätigung: zurücksetzen')
		.fill('zurücksetzen');
}
const RESET = 'Endgültig zurücksetzen';

// The 12 hours are over: the server does not know the session any more
async function expire() {
	await endToken(line.origin, (await token())!);
	await askForSync();
	await expect.poll(token).toBeNull();
}

test('sets up a vault without a login password', async () => {
	await connect();
	await expect(button('Mit WireCloud anmelden')).toBeFocused();
	await expect(page.getByText('Login-Passwort')).toHaveCount(0);
	await expect(page.getByText('Einladungscode')).toHaveCount(0);
	await enter();
	await expect(heading('Master-Passwort festlegen')).toBeVisible();
	await expect(page.getByText(person.email)).toBeVisible();
	await expect(page.getByText('Login-Passwort')).toHaveCount(0);
	expect(await login()).toMatchObject({ email: person.email, cloud: true });
});

test('opens the vault on a second device', async () => {
	await setUp();
	await addBookmark('Vom ersten Gerät');
	await askForSync();
	await expect(page.getByText('Synchron', { exact: true })).toBeVisible();
	await launch();
	await connect();
	await enter();
	await expect(button('Entsperren')).toBeVisible();
	await expect(page.getByText('Login-Passwort')).toHaveCount(0);
	await unlock();
	await expect(row('Vom ersten Gerät')).toBeVisible();
});

test('moves the vault of this browser to the server', async () => {
	await createVault(page);
	await addBookmark('Aus dem Browser');
	await openSettings();
	await button('Umziehen').click();
	await dialog().getByLabel('Ziel').selectOption('Eigener Server');
	await inDialog('Umziehen').click();
	await dialog().getByLabel('Server-Adresse').fill(line.origin);
	await inDialog('Weiter').click();
	const window = await openWindow();
	// Closing the dialog ends the attempt
	await inDialog('Schließen').click();
	await expect.poll(() => window.isClosed()).toBe(true);
	expect(await token()).toBeNull();

	await button('Umziehen').click();
	await dialog().getByLabel('Ziel').selectOption('Eigener Server');
	await inDialog('Umziehen').click();
	await enter();
	await expect(page.getByText('Deine Tresore sind umgezogen')).toBeVisible();
	await expect(dialog()).toBeHidden();
	await expect(page.getByText('verbunden')).toBeVisible();
	await page.goto(page.url().replace(/#.*/, ''));
	await expect(row('Aus dem Browser')).toBeVisible();
});

test.describe('while the window is open', () => {
	test.beforeEach(() => connect());

	test('says so, and goes back at once', async () => {
		const window = await openWindow();
		await expect(waiting()).toBeFocused();
		await expect(page.getByText('Wartet auf WireCloud')).toBeVisible();
		await button('Abbrechen').click();
		await expect(button('Mit WireCloud anmelden')).toBeFocused();
		await expect.poll(() => window.isClosed()).toBe(true);
		expect(await token()).toBeNull();
	});

	test('opens it once more, and the first one does nothing', async () => {
		const first = await openWindow();
		const second = await openWindow('Fenster noch einmal öffnen');
		await expect.poll(() => first.isClosed()).toBe(true);
		await expect(waiting()).toBeFocused();
		await signInAt(second);
		await expect(heading('Master-Passwort festlegen')).toBeVisible();
	});

	test('asks which account, also in the window after that', async () => {
		await asks(false);
		const first = await openWindow('Mit anderem WireCloud-Konto anmelden');
		const second = await openWindow('Fenster noch einmal öffnen');
		await expect.poll(() => first.isClosed()).toBe(true);
		await signInAt(second);
		await expect(heading('Master-Passwort festlegen')).toBeVisible();
	});

	test('takes no late answer after "Abbrechen"', async () => {
		let release = () => {};
		const held = new Promise<void>((done) => (release = done));
		await page.route('**/wirecloud/token', async (route) => {
			await held;
			await route.continue();
		});
		const asked = page.waitForRequest('**/wirecloud/token');
		await enter();
		await asked;
		await button('Abbrechen').click();
		await expect(button('Mit WireCloud anmelden')).toBeVisible();
		const answered = page.waitForResponse('**/wirecloud/token');
		release();
		await answered;
		// Can only miss a late answer which shows, never fail wrongly
		await page.waitForTimeout(500);
		await expect(alert()).toHaveCount(0);
		await expect(button('Mit WireCloud anmelden')).toBeVisible();
		expect(await token()).toBeNull();
	});

	test('says that it was closed, and starts again', async () => {
		await (await openWindow()).close();
		const notice = alert().filter({
			hasText: 'Das WireCloud-Fenster wurde geschlossen.',
		});
		await expect(notice).toBeFocused();
		await enter();
		await expect(heading('Master-Passwort festlegen')).toBeVisible();
	});

	test('goes on after the page was closed', async () => {
		await openWindow();
		await page.close();
		page = await openApp(context, extensionId);
		await enter();
		await expect(heading('Master-Passwort festlegen')).toBeVisible();
	});

	test('works by keyboard', async () => {
		await expect(button('Mit WireCloud anmelden')).toBeFocused();
		const [window] = await Promise.all([
			context.waitForEvent('page'),
			page.keyboard.press('Enter'),
		]);
		await expect(waiting()).toBeFocused();
		await page.keyboard.press('Tab');
		await expect(button('Fenster noch einmal öffnen')).toBeFocused();
		await page.keyboard.press('Tab');
		await expect(button('Abbrechen')).toBeFocused();
		await page.keyboard.press('Enter');
		await expect(button('Mit WireCloud anmelden')).toBeFocused();
		await expect.poll(() => window.isClosed()).toBe(true);
	});
});

test.describe('at a server which has changed how it signs in', () => {
	const pretendLocal = () =>
		page.route('**/api/v1/instance', async (route) => {
			const response = await route.fetch();
			const json = (await response.json()) as object;
			await route.fulfill({
				response,
				json: { ...json, authMode: 'local', registration: 'invite' },
			});
		});

	test('shows the password after the window was closed', async () => {
		await connect();
		const window = await openWindow();
		await pretendLocal();
		await window.close();
		await expect(page.getByLabel('Login-Passwort')).toBeVisible();
		await expect(button('Mit WireCloud anmelden')).toHaveCount(0);
	});

	test('shows the password after the sign-in failed', async () => {
		await connect();
		await pretendLocal();
		await answers({ error: 'server_error' });
		await enter();
		await expect(page.getByLabel('Login-Passwort')).toBeVisible();
	});

	test('keeps saying what happened if it does not answer', async () => {
		await connect();
		const window = await openWindow();
		await page.route('**/api/v1/instance', (route) => route.abort());
		const failed = page.waitForEvent('requestfailed');
		await window.close();
		await failed;
		await expect(
			alert().filter({ hasText: 'wurde geschlossen' })
		).toBeFocused();
		await expect(button('Mit WireCloud anmelden')).toBeVisible();
	});

	test('shows WireCloud after a password', async () => {
		await pretendLocal();
		await connect();
		await page.getByLabel('E-Mail').fill(person.email);
		await page.unroute('**/api/v1/instance');
		await page.getByLabel('Login-Passwort').fill('the login password');
		await button('Anmelden').click();
		await expect(button('Mit WireCloud anmelden')).toBeVisible();
		await expect(page.getByLabel('Login-Passwort')).toHaveCount(0);
		await enter();
		await expect(heading('Master-Passwort festlegen')).toBeVisible();
	});
});

test.describe('a refusal', () => {
	const link = (name: string) => page.getByRole('link', { name });
	async function isRefused(title: string, text: string) {
		await enter();
		await expect(heading('Anmeldung nicht möglich')).toBeVisible();
		const box = alert().filter({ hasText: title });
		await expect(box).toBeFocused();
		await expect(box).toContainText(text);
		expect(await token()).toBeNull();
	}
	// In a new tab, and this page stays
	async function leadsToCloud(click: () => Promise<void>) {
		const [tab] = await Promise.all([
			context.waitForEvent('page'),
			click(),
		]);
		expect(new URL(tab.url()).origin).toBe(CLOUD_URL);
		await tab.close();
	}
	async function goesOn(name?: string) {
		await welcome();
		await signInAt(await openWindow(name));
		await expect(heading('Master-Passwort festlegen')).toBeVisible();
	}
	const isUntilNow = () =>
		expect(button('Ohne Abgleich weiter')).toHaveCount(0);

	test('without a subscription', async () => {
		await refuse('subscription_required');
		await connect();
		await isRefused(
			'Für WireLock fehlt ein aktives Abo',
			'Einen eigenen Server kannst du ohne Abo nutzen.'
		);
		await isUntilNow();
		await leadsToCloud(() => link('In WireCloud ansehen').click());
		await button('Eigenen Server verwenden').click();
		await expect(page.getByLabel('Server-Adresse')).toBeFocused();
		await button('Weiter').click();
		await goesOn();
	});

	test('with a suspended access', async () => {
		await refuse('account_suspended');
		await connect();
		await isRefused(
			'Dein Zugang ist gesperrt',
			'Den Grund sieht ein Inhaber in WireCloud.'
		);
		await expect(page.getByText('bleiben lesbar')).toHaveCount(0);
		await isUntilNow();
		await expect(button('Zurück')).toBeVisible();
		await goesOn('Noch einmal versuchen');
	});

	for (const reason of ['no_grant', 'app_not_available'])
		test(`without access: ${reason}`, async () => {
			await refuse(reason);
			await connect();
			await isRefused(
				'Dein Konto hat keinen Zugriff auf WireLock',
				'Bitte einen Admin deiner Firma'
			);
			person = newPerson();
			await asks(false);
			await goesOn('Mit anderem WireCloud-Konto anmelden');
			expect((await login())?.email).toBe(person.email);
		});

	test('for the address of a local account', async () => {
		const local = await Line.open();
		await signIn(local.origin, 'sign-up', person.email);
		local.close();
		await connect();
		await isRefused(
			'Zu dieser E-Mail gibt es hier schon ein Konto',
			'Aus Sicherheitsgründen verbinden wir beide nicht von allein.'
		);
		await button('Zurück').click();
		await expect(button('Mit WireCloud anmelden')).toBeFocused();
		await enter();
		person = newPerson();
		await asks(false);
		await goesOn('Mit anderem WireCloud-Konto anmelden');
	});

	test('without a second factor', async () => {
		await refuse('mfa_required');
		await connect();
		await isRefused(
			'Deine Firma verlangt eine Zwei-Faktor-Anmeldung',
			'Richte sie in WireCloud ein'
		);
		await leadsToCloud(() => link('In WireCloud einrichten').click());
		await button('Zurück').click();
		await goesOn();
	});

	test('without a reason of its own', async () => {
		await answers({ error: 'access_denied' });
		await connect();
		await isRefused('WireCloud hat die Anmeldung abgelehnt', 'Versuch');
		await answers({ error: 'server_error' });
		await signInAt(await openWindow('Noch einmal versuchen'));
		await expect(
			alert().filter({ hasText: 'Ist noch ein WireCloud-Fenster offen' })
		).toBeFocused();
		await button('Zurück').click();
		await goesOn();
	});

	test('offers no way to WireCloud which the server does not name', async () => {
		await page.route('**/api/v1/instance', async (route) => {
			const response = await route.fetch();
			const json = (await response.json()) as { wirecloudUrl?: string };
			delete json.wirecloudUrl;
			await route.fulfill({ response, json });
		});
		await refuse('mfa_required');
		await connect();
		await isRefused('Deine Firma verlangt', 'Richte sie in WireCloud ein');
		await expect(page.getByRole('link')).toHaveCount(0);
	});
});

test('does not move after the dialog was closed', async () => {
	await createVault(page);
	await addBookmark('Bleibt hier');
	await openSettings();
	await button('Umziehen').click();
	await dialog().getByLabel('Ziel').selectOption('Eigener Server');
	await inDialog('Umziehen').click();
	await dialog().getByLabel('Server-Adresse').fill(line.origin);
	await inDialog('Weiter').click();
	// Signed in, and stopped before anything is there
	await page.route('**/api/v1/keys/me', (route) =>
		route.request().method() === 'POST' ? route.abort() : route.fallback()
	);
	await enter();
	await expect(inDialog('Fortsetzen')).toBeVisible();
	await page.unroute('**/api/v1/keys/me');
	await endToken(line.origin, (await token())!);
	await inDialog('Fortsetzen').click();
	await expect(dialog()).toContainText('Beim Fortfahren öffnet sich');
	const here = await copy();
	const sent: string[] = [];
	page.on('request', (request) => {
		if (/\/v1\/(keys|changes|sync)/.test(request.url()))
			sent.push(request.url());
	});

	await signInTooLate('Fortsetzen', async () => {
		await page.keyboard.press('Escape');
		await expect(dialog()).toBeHidden();
	});
	expect(sent).toEqual([]);
	expect(await copy()).toEqual(here);
	await expect(
		page.getByText('Der Umzug ist noch nicht abgeschlossen').first()
	).toBeVisible();
});

test.describe('with the recovery key', () => {
	let key: string;
	test.beforeEach(async () => {
		key = await setUp();
		await ageSessions(person.email);
		await button('Sperren').click();
	});

	test('changes nothing after "Zurück"', async () => {
		await button('Recovery-Key verwenden').click();
		await fillRecovery(key);
		const [there, here] = [await keys(), await copy()];
		await signInTooLate('Entsperren und ändern', () =>
			button('Zurück').click()
		);
		expect(await keys()).toEqual(there);
		expect(await copy()).toEqual(here);
		await unlock();
	});

	test('goes from the popup to the page, which opens the window', async () => {
		// The page is open, elsewhere
		await page.goto(page.url().replace(/#.*|$/, '#settings'));
		await expect(button('Entsperren')).toBeVisible();
		const count = context.pages().length;
		const popup = await openPopup(context, extensionId);
		const closed = popup.waitForEvent('close');
		await button('Recovery-Key verwenden', popup).click();
		await closed;
		await expect(heading('Recovery-Key eingeben')).toBeVisible();
		expect(context.pages()).toHaveLength(count);
		await fillRecovery(key);
		await signInAt(await openWindow('Entsperren und ändern'));
		await expect(heading('Dein neuer Recovery-Key')).toBeVisible();
	});

	test('goes from the popup to the page, however early the click is', async () => {
		const popup = await context.newPage();
		await popup.addInitScript(() => {
			const { local } = chrome.storage;
			const get = local.get.bind(local) as (
				keys: unknown
			) => Promise<Record<string, unknown>>;
			const held = Promise.withResolvers<void>();
			Object.assign(window, { release: held.resolve });
			local.get = async (keys: unknown) => {
				if (JSON.stringify(keys)?.includes('srv:session'))
					await held.promise;
				return get(keys);
			};
		});
		await popup.goto(`chrome-extension://${extensionId}/popup.html`);
		await button('Recovery-Key verwenden', popup).click();
		const closed = popup.waitForEvent('close');
		await popup.evaluate(() =>
			(window as unknown as { release(): void }).release()
		);
		await closed;
		await expect(heading('Recovery-Key eingeben')).toBeVisible();
	});
});

test.describe('with a vault from the server', () => {
	test.beforeEach(async () => {
		await setUp();
	});

	test('resets nothing after it was locked', async () => {
		await askForReset();
		const [there, here] = [await keys(), await copy()];
		await signInTooLate(RESET, lockElsewhere);
		expect(await keys()).toEqual(there);
		expect(await copy()).toEqual(here);
		await unlock();
	});

	test('closes the window when it is locked', async () => {
		await askForReset();
		const window = await openWindow(RESET);
		await lockElsewhere();
		await expect.poll(() => window.isClosed()).toBe(true);
		await unlock();
	});

	test('says nothing old between the window and the end, and keeps the focus', async () => {
		await askForReset();
		const held = Promise.withResolvers<void>();
		await page.route('**/api/v1/keys/me', async (route) => {
			if (route.request().method() === 'DELETE') await held.promise;
			await route.fallback();
		});
		const window = await openWindow(RESET);
		await expect(dialog()).toContainText('brich sie ab');
		await inDialog('Anmeldung abbrechen').focus();
		await signInAt(window);
		await expect(inDialog('Anmeldung abbrechen')).toHaveCount(0);
		const status = dialog().getByRole('status');
		await expect(status).toBeFocused();
		await expect(status).toHaveText('');
		held.resolve();
		// Of the next vault: the login stays
		await expect(heading('Master-Passwort festlegen')).toBeVisible();
	});

	test('refuses a new recovery key without a second factor, then goes on', async () => {
		await ageSessions(person.email);
		await refuse('mfa_required');
		await openSettings();
		await button('Neu erzeugen').click();
		await expect(dialog()).toBeVisible();
		const before = await keys();
		await signInAt(await openWindow('Neu erzeugen'));
		await expect(
			alert().filter({ hasText: 'verlangt eine Zwei-Faktor-Anmeldung' })
		).toBeFocused();
		await expect(
			dialog().getByRole('link', { name: 'In WireCloud einrichten' })
		).toHaveAttribute('href', CLOUD_URL);
		expect(await keys()).toEqual(before);
		await welcome();
		await signInAt(await openWindow('Neu erzeugen'));
		await expect(heading('Dein neuer Recovery-Key')).toBeVisible();
	});

	test('resets nothing for another account, and says what to do', async () => {
		await askForReset();
		const [there, here] = [await keys(), await copy()];
		await welcome(newPerson());
		await signInAt(await openWindow(RESET));
		const box = alert().filter({ hasText: 'passt nicht zu diesem Gerät' });
		await expect(box).toBeFocused();
		await expect(box).toContainText('zuletzt angemeldet warst');
		expect(await keys()).toEqual(there);
		expect(await copy()).toEqual(here);

		// WireCloud remembers the wrong one, and asks all the same
		await asks(false);
		await welcome();
		// It goes on with the form, so not before that is filled in
		const word = dialog().getByLabel('Tippe zur Bestätigung: zurücksetzen');
		await word.fill('');
		await expect(
			inDialog('Mit anderem WireCloud-Konto anmelden')
		).toBeDisabled();
		await word.fill('zurücksetzen');
		await signInAt(
			await openWindow('Mit anderem WireCloud-Konto anmelden')
		);
		await expect(dialog()).toBeHidden();
		expect(await copy()).toEqual({});
	});

	test('takes the newest attempt of two pages, and both go on', async () => {
		await expire();
		await button('Anmelden').click();
		const first = await openWindow();
		const one = page;
		page = await openApp(context, extensionId);
		await button('Anmelden').click();
		const second = await openWindow();
		await expect.poll(() => first.isClosed()).toBe(true);
		await expect(button('Mit WireCloud anmelden', one)).toBeVisible();
		await signInAt(second);
		for (const each of [page, one]) {
			await expect(each.getByRole('dialog')).toBeHidden();
			await expect(
				each.getByText('Synchron', { exact: true })
			).toBeVisible();
		}
	});

	test('shows the account in the settings, without a password', async () => {
		await openSettings();
		await expect(
			page.getByText(`${person.email}, angemeldet über WireCloud`)
		).toBeVisible();
		await expect(
			page.getByRole('link', { name: 'In WireCloud verwalten' })
		).toHaveAttribute('href', CLOUD_URL);
		await expect(page.getByText('Login-Passwort')).toHaveCount(0);
		await expect(page.getByText('Einladungscodes')).toHaveCount(0);
		await expect(button('Zwei-Faktor-Anmeldung einrichten')).toHaveCount(0);
		await page.goto(page.url().replace(/#.*/, '#invites'));
		await expect(heading('Einstellungen')).toBeVisible();

		await button('Abmelden').click();
		await expect(dialog()).toContainText('wieder über WireCloud an');
		await expect(dialog()).not.toContainText('Login-Passwort');
		await inDialog('Abmelden').click();
		await expect(heading('Was möchtest du tun?')).toBeVisible();
	});

	test('leaves members, roles and invitations to WireCloud', async () => {
		await openSettings();
		await expect(heading('Organisationen')).toHaveCount(0);
		const company = { company: crypto.randomUUID(), name: 'Firma' };
		await answers({
			...person,
			wc: {
				...wc,
				private_access: true,
				memberships: [
					{
						...{ ...company, tool_role: 'owner' },
						teams: [{ id: crypto.randomUUID(), name: 'Technik' }],
						plan: { key: 'team', limits: { vaults: 1 } },
					},
				],
			},
		});
		await asks(false);
		await endToken(line.origin, (await token())!);
		await askForSync();
		await expect(heading('Organisationen')).toBeVisible();
		await expect(button('Einladungscode eingeben')).toHaveCount(0);
		await expect(button('Organisation anlegen')).toHaveCount(0);
		await button('Firma öffnen').click();
		await expect(heading('Firma')).toBeVisible();
		await expect(
			page.getByText('Mitglieder und Teams kommen aus WireCloud')
		).toBeVisible();
		await expect(page.getByRole('row')).toHaveCount(2);
		await expect(button('Mitglied einladen')).toHaveCount(0);
		await expect(button('Organisation verlassen')).toHaveCount(0);
		await expect(heading('Offene Einladungen')).toHaveCount(0);
		await expect(
			page.getByRole('link', { name: 'In WireCloud öffnen' })
		).toHaveAttribute('href', /^http/);

		const tab = (name: string) =>
			page.getByRole('tab', { name, exact: true }).click();
		await tab('Tresore');
		await expect(page.getByText('Tresore: 0 von 1')).toBeVisible();
		await button('Tresor anlegen').click();
		await page.keyboard.type('Gemeinsam');
		await page.keyboard.press('Enter');
		await expect(dialog()).toBeHidden();
		await expect(page.getByText('Tresore: 1 von 1')).toBeVisible();
		await button('Tresor anlegen').click();
		await page.keyboard.type('Zu viel');
		await page.keyboard.press('Enter');
		await expect(dialog()).toContainText(
			'Euer WireCloud-Tarif erlaubt keine weiteren Tresore.'
		);
		await inDialog('Abbrechen').click();
		await expect(page.getByText('Zu viel')).toHaveCount(0);

		await tab('Teams');
		await expect(button('Team Technik ansehen')).toBeVisible();
		await expect(button('Team anlegen')).toHaveCount(0);

		await tab('Einstellungen');
		await expect(
			button('Ausschalten: Admins sehen alle Tresore')
		).toBeVisible();
		await expect(button('Organisation löschen')).toHaveCount(0);
		await expect(page.getByLabel('Name der Organisation')).toHaveCount(0);
		await tab('Protokoll');
		await expect(
			page.locator('[data-event]').filter({ hasText: 'beigetreten' })
		).toContainText('Server');

		// The key of a team does not come from there: once nobody has it, replacing it is
		// the only thing which one can do
		await tab('Teams');
		const team = page.locator('[data-team]');
		await expect(async () => {
			await askForSync();
			await expect(team).toContainText('aktuell', { timeout: 1_000 });
		}).toPass({ timeout: 20_000 });
		const ids = await page.evaluate(async () => {
			const { 'srv:orgs': orgs } =
				await chrome.storage.local.get('srv:orgs');
			const [{ id, teams }] = orgs as {
				id: string;
				teams: { id: string }[];
			}[];
			return { org: id, team: teams[0].id };
		});
		await sql(`DELETE FROM TeamKeyGrant WHERE teamId = '${ids.team}'`);
		await sql(`UPDATE TeamKey SET stale = 1 WHERE teamId = '${ids.team}'`);
		await expect(async () => {
			await askForSync();
			await expect(team).toContainText('wird erneuert', {
				timeout: 1_000,
			});
		}).toPass({ timeout: 20_000 });
		await passEnded(page);
		// As if this had begun two days ago
		await page.evaluate(async ({ org, team: id }) => {
			const since = Date.now() - 2 * 24 * 60 * 60_000;
			const stale = [
				{ ...{ org, id, since }, kind: 'team', reason: 'right' },
			];
			await chrome.storage.local.set({
				'srv:orgReport': { warnings: [], waiting: [], stale },
			});
		}, ids);
		await expect(team.getByRole('button')).toHaveText([
			'Ersetzen',
			'Ansehen',
		]);
		await expect(button('Team anlegen')).toHaveCount(0);
		await button('Team Technik ansehen').click();
		await expect(dialog()).toContainText(person.email);
		await expect(dialog().getByRole('button')).toHaveCount(2);
		await expect(dialog().getByRole('textbox')).toHaveCount(0);
		await inDialog('Schließen').last().click();
		await team.getByRole('button', { name: /ersetzen/i }).click();
		await dialog().getByRole('button', { name: 'Ersetzen' }).click();
		await expect(dialog()).toBeHidden();
		await expect(team).toContainText('aktuell');
	});

	test('gives a team its first key, and a member of it reads what is shared', async () => {
		const plan = { key: 'team', limits: { vaults: 5 } };
		const company = { company: crypto.randomUUID(), name: 'Firma', plan };
		const joins = (tool_role: string, teams: object[]) =>
			answers({
				...person,
				wc: {
					...{ ...wc, private_access: true },
					memberships: [{ ...company, tool_role, teams }],
				},
			});
		await joins('owner', []);
		await asks(false);
		await endToken(line.origin, (await token())!);
		await askForSync();
		await openSettings();
		await button('Firma öffnen').click();
		const tab = (name: string) =>
			page.getByRole('tab', { name, exact: true }).click();
		await tab('Teams');
		await expect(page.getByText('Hier ist noch kein Team.')).toBeVisible();

		// The team comes with somebody who is in it
		const owner = page;
		await asks(true);
		await launch();
		person = newPerson();
		await joins('member', [{ id: crypto.randomUUID(), name: 'Technik' }]);
		await setUp();
		const member = page;

		page = owner;
		await page.bringToFront();
		await expect(async () => {
			await askForSync();
			await expect(page.locator('[data-team]')).toContainText('aktuell', {
				timeout: 1_000,
			});
		}).toPass({ timeout: 20_000 });
		await tab('Tresore');
		await button('Tresor anlegen').click();
		await page.keyboard.type('Gemeinsam');
		await page.keyboard.press('Enter');
		await expect(dialog()).toBeHidden();
		await button('Tresor-Aktionen: „Gemeinsam“').click();
		await inDialog('Freigaben').click();
		await dialog()
			.getByRole('combobox', { name: 'Person oder Team' })
			.fill('Technik');
		await expect(
			page.getByRole('option', { name: 'Technik', exact: true })
		).toBeVisible();
		await page.keyboard.press('ArrowDown');
		await page.keyboard.press('Enter');
		await inDialog('Teilen').click();
		await expect(
			dialog().locator('[data-row]').filter({ hasText: 'Technik' })
		).toBeVisible();
		await inDialog('Schließen').last().click();
		const inMenu = () =>
			page
				.getByRole('navigation')
				.getByRole('button', { name: /^Gemeinsam/ })
				.first();
		await inMenu().click();
		await addBookmark('Für alle');

		page = member;
		await page.bringToFront();
		await expect(async () => {
			await askForSync();
			await inMenu().click({ timeout: 1_000 });
			await expect(row('Für alle')).toBeVisible({ timeout: 1_000 });
		}).toPass({ timeout: 30_000 });
	});

	test('gets a lost access back from an admin, after the window', async () => {
		const plan = { key: 'team', limits: { vaults: 5 } };
		const company = { company: crypto.randomUUID(), name: 'Firma', plan };
		const joins = (tool_role: string) =>
			answers({
				...person,
				wc: {
					...{ ...wc, private_access: true },
					memberships: [{ ...company, tool_role, teams: [] }],
				},
			});
		await joins('owner');
		await asks(false);
		await endToken(line.origin, (await token())!);
		await askForSync();
		await openSettings();
		await button('Firma öffnen').click();
		await page
			.getByRole('tab', { name: 'Einstellungen', exact: true })
			.click();
		const on = 'Einschalten: Admins können Zugänge wiederherstellen';
		await expect(button(on)).toBeEnabled({ timeout: 20_000 });
		await button(on).click();
		await inDialog('Einschalten').click();
		await expect(dialog()).toBeHidden();

		const owner = page;
		await asks(true);
		await launch();
		person = newPerson();
		await joins('member');
		await setUp();
		await addBookmark('Nur meins');
		await page.evaluate(() => (location.hash = 'keys'));
		const accept = page.getByRole('button', {
			name: /^Verglichen, annehmen: /,
		});
		const synced = (check: () => Promise<void>) =>
			expect(async () => {
				await askForSync();
				await check();
			}).toPass({ timeout: 20_000 });
		await synced(() => expect(accept).toBeVisible({ timeout: 1_000 }));
		await accept.click();
		await expect(accept).toHaveCount(0);
		// The own key is there for the admins only after the pass over the keys
		const isRecoverable = () =>
			page.evaluate(async () => {
				const { 'srv:orgs': orgs } =
					await chrome.storage.local.get('srv:orgs');
				return (orgs as { recoverable?: boolean }[])[0].recoverable;
			});
		await synced(async () => expect(await isRecoverable()).toBe(true));
		await button('Sperren').click();

		await button('Recovery-Key verwenden').click();
		await button('Ich habe auch den Recovery-Key nicht mehr').click();
		await expect(page.getByLabel('Login-Passwort')).toHaveCount(0);
		for (const name of ['Neues Master-Passwort', 'Wiederholen'])
			await page
				.getByLabel(name, { exact: true })
				.fill('battery staple 2');
		await button('Weiter').click();
		await readRecoveryKey(page);
		await page
			.getByText('Ich habe den Key an einem sicheren Ort abgelegt.')
			.click();
		await ageSessions(person.email);
		await button('Anfrage senden').click();
		// The same key once more, after the window
		await expect(
			page.getByText('Beim Fortfahren öffnet sich')
		).toBeVisible();
		await signInAt(await openWindow('Anfrage senden'));
		await expect(
			heading('Ein Admin gibt deinen Zugang frei')
		).toBeVisible();
		const told = await page
			.locator('[data-print="Prüfzeichen dieses Geräts"] code')
			.innerText();

		const member = page;
		page = owner;
		await page.bringToFront();
		const list = page.locator('[data-recoveries]');
		await synced(() => expect(list).toBeVisible({ timeout: 1_000 }));
		await list.getByRole('button', { name: /^Prüfen: / }).click();
		await expect(dialog().locator('[data-print] code')).toHaveText(told);
		await dialog().getByText('Wir haben am Telefon verglichen').click();
		await inDialog('Zugang freigeben').click();
		await expect(dialog()).toBeHidden({ timeout: 15_000 });

		page = member;
		await page.bringToFront();
		await button('Jetzt nachsehen').click();
		await expect(heading('Dein Zugang ist freigegeben')).toBeVisible({
			timeout: 15_000,
		});
		await button('Zum Entsperren').click();
		await unlock('battery staple 2');
		await expect(row('Nur meins')).toHaveCount(0);
		await button('Gesperrte private Tresore: 1').click();
		await page
			.getByLabel('Altes Master-Passwort oder alter Recovery-Key')
			.fill(PASSWORD);
		await button('Öffnen').click();
		await expect(page.locator('[data-old-access]')).toHaveCount(0, {
			timeout: 20_000,
		});
		await page.evaluate(() => (location.hash = ''));
		await expect(row('Nur meins')).toBeVisible();
	});

	test('signs in again after 12 hours, from the popup', async () => {
		await expire();
		await addBookmark('Ohne Anmeldung');
		const popup = await openPopup(context, extensionId);
		await expect(
			popup.getByText(
				'Deine Anmeldung über WireCloud gilt höchstens 12 Stunden.'
			)
		).toBeVisible();
		await button('Mit WireCloud anmelden', popup).click();
		await expect(dialog()).toBeVisible();
		await enter();
		await expect(dialog()).toBeHidden();
		await expect(page.getByText('Synchron', { exact: true })).toBeVisible();
		await expect(row('Ohne Anmeldung')).toBeVisible();
	});

	test('needs no click while WireCloud knows the browser', async () => {
		await asks(false);
		const before = await token();
		await endToken(line.origin, before!);
		await askForSync();
		await expect
			.poll(async () => ![before, null].includes(await token()))
			.toBe(true);
		await expect(page.getByText('Synchron', { exact: true })).toBeVisible();
	});

	test('keeps the copy when the access is taken away, and syncs once it is back', async () => {
		const answer = await post(`${CLOUD_URL}/test/admin-token`, {
			scope: 'events:write',
		});
		const admin = ((await answer.json()) as { token: string }).token;
		const events = [
			{
				id: crypto.randomUUID(),
				type: 'account.suspended',
				sequence: 1,
				at: 'now',
				account: person.sub,
			},
		];
		const delivered = await post(
			`${CLOUD_ORIGIN}/wc/v1/events`,
			{ events },
			admin
		);
		expect(await delivered.json()).toMatchObject({ applied: 1 });
		await refuse('account_suspended');
		await askForSync();
		await expect.poll(token).toBeNull();
		await addBookmark('Trotzdem da');

		await button('Anmelden').click();
		await enter();
		await expect(dialog()).toContainText(
			'Deine privaten Einträge auf diesem Gerät bleiben lesbar.'
		);
		await inDialog('Ohne Abgleich weiter').click();
		await expect(dialog()).toBeHidden();
		await expect(page.locator('[data-notice]')).toBeHidden();
		await expect(row('Trotzdem da')).toBeVisible();

		await page.goto(page.url().replace(/#.*|$/, '#transfer'));
		await button('Backup erstellen').click();
		const passwords = dialog().locator('input');
		await expect(passwords).toHaveCount(2);
		for (const input of await passwords.all())
			await input.fill('a password for the backup');
		const [download] = await Promise.all([
			page.waitForEvent('download'),
			inDialog('Backup speichern').click(),
		]);
		expect(download.suggestedFilename()).toMatch(/^wirelock-backup-/);

		await welcome();
		await page.goto(page.url().replace(/#.*|$/, '#signin'));
		await enter();
		await expect(dialog()).toBeHidden();
		await openSettings();
		await expect(page.getByText('verbunden')).toBeVisible();
	});

	test('changes the master password after the window, without another password', async () => {
		await ageSessions(person.email);
		await openSettings();
		await button('Master-Passwort ändern').click();
		await expect(dialog()).not.toContainText('Login-Passwort');
		await dialog().getByLabel('Bisheriges Master-Passwort').fill(PASSWORD);
		await dialog()
			.getByLabel('Neues Master-Passwort')
			.fill('battery staple 2');
		await dialog().getByLabel('Wiederholen').fill('battery staple 2');
		await inDialog('Ändern').click();
		await expect(dialog()).toContainText('Beim Fortfahren öffnet sich');

		// The user can stop waiting, and start again
		const window = await openWindow('Ändern');
		await inDialog('Anmeldung abbrechen').click();
		await expect(inDialog('Anmeldung abbrechen')).toHaveCount(0);
		await expect.poll(() => window.isClosed()).toBe(true);
		await signInAt(await openWindow('Ändern'));
		await expect(dialog()).toBeHidden();
		await button('Sperren').click();
		await unlock('battery staple 2');
	});

	test('refuses another account without vaults, and keeps what was not sent', async () => {
		await addBookmark('Vorher');
		await askForSync();
		await expect(page.getByText('Synchron', { exact: true })).toBeVisible();
		const stored = () =>
			page.evaluate(async () => {
				const all = await chrome.storage.local.get(null);
				return Object.fromEntries(
					Object.entries(all).filter(
						([key]) =>
							key.startsWith('srv:') && key !== 'srv:status'
					)
				);
			});
		const ended = () =>
			line.paths.filter((path) => path.endsWith('/sign-out')).length;

		// The browser is signed in there as somebody else: the background is
		// refused, and says nothing
		await asks(false);
		await welcome(newPerson());
		await expire();
		// The first one is that of `expire`
		await expect.poll(ended).toBe(2);
		await addBookmark('Danach');
		await expect(dialog()).toHaveCount(0);
		const before = await stored();

		await asks(true);
		await button('Anmelden').click();
		await enter();
		await expect(
			alert().filter({ hasText: 'passt nicht zu diesem Gerät' })
		).toBeFocused();
		await expect.poll(ended).toBe(3);
		expect(await stored()).toEqual(before);
		await expect(inDialog('Auf diesem Gerät abmelden')).toBeVisible();

		await welcome();
		await signInAt(
			await openWindow('Mit anderem WireCloud-Konto anmelden')
		);
		await expect(dialog()).toBeHidden();
		await expect(page.getByText('Synchron', { exact: true })).toBeVisible();
		for (const title of ['Vorher', 'Danach'])
			await expect(row(title)).toBeVisible();
		await expect
			.poll(async () =>
				Object.keys(await stored()).filter((key) =>
					key.startsWith('srv:mark:')
				)
			)
			.toEqual([]);
	});

	test('refuses another account without vaults also after another address', async () => {
		await expire();
		await addBookmark('Meins');
		const before = [await login(), await copy()];
		const other = await Line.open(CLOUD_PORT);
		lines.push(other);
		await button('Anmelden').click();
		for (const { origin } of [other, line]) {
			await inDialog('Adresse ändern').click();
			await dialog().getByLabel('Server-Adresse').fill(origin);
			await inDialog('Weiter').click();
			await expect(inDialog('Mit WireCloud anmelden')).toBeVisible();
		}
		await welcome(newPerson());
		await enter();
		await expect(
			alert().filter({ hasText: 'passt nicht zu diesem Gerät' })
		).toBeFocused();
		expect([await login(), await copy()]).toEqual(before);

		await welcome();
		await signInAt(
			await openWindow('Mit anderem WireCloud-Konto anmelden')
		);
		await expect(dialog()).toBeHidden();
		await expect(page.getByText('Synchron', { exact: true })).toBeVisible();
		await expect(row('Meins')).toBeVisible();
	});

	test('refuses another account and leaves the copy alone', async () => {
		await addBookmark('Meins');
		await askForSync();
		await expect(page.getByText('Synchron', { exact: true })).toBeVisible();
		await launch();
		person = newPerson();
		await welcome();
		await setUp();
		const other = person;
		[context, page] = [contexts[0], contexts[0].pages().at(-1)!];
		await page.bringToFront();
		await expire();
		await welcome(other);
		await button('Anmelden').click();
		await enter();
		await expect(
			alert().filter({ hasText: 'passt nicht zu diesem Gerät' })
		).toBeFocused();
		expect(await token()).toBeNull();
		await inDialog('Auf diesem Gerät abmelden').click();
		await page
			.getByRole('dialog')
			.last()
			.getByRole('button', { name: 'Abbrechen' })
			.click();
		await inDialog('Zurück').click();
		await inDialog('Schließen').click();
		await expect(row('Meins')).toBeVisible();
	});
});

test('shows the way in that fits the server, whatever it was before', async () => {
	const local = await Line.open();
	const seen = async (login: object) => {
		await page.evaluate(
			(value) => chrome.storage.local.set({ 'srv:session': value }),
			login
		);
		await page.reload();
	};
	await seen({ origin: CLOUD_ORIGIN, email: 'a@example.com', token: null });
	await expect(button('Mit WireCloud anmelden')).toBeVisible();
	await expect(page.getByLabel('Login-Passwort')).toHaveCount(0);
	await seen({
		origin: local.origin,
		email: 'a@example.com',
		id: 'x',
		cloud: true,
		token: null,
	});
	await expect(page.getByLabel('Login-Passwort')).toBeVisible();
	await expect(button('Mit WireCloud anmelden')).toHaveCount(0);
	local.close();
});
