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
	readRecoveryKey,
} from './helpers';
import { Line, ageSessions, endToken, signIn } from './server';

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
	await page
		.getByRole('radio', { name: 'WireLock-Server' })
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

// A vault on this device, which came to be with a sign-in through WireCloud
async function setUp() {
	await connect();
	await enter();
	await page.getByLabel('Master-Passwort', { exact: true }).fill(PASSWORD);
	await page.getByLabel('Wiederholen').fill(PASSWORD);
	await button('Weiter').click();
	await readRecoveryKey(page);
	await page
		.getByText('Ich habe den Key an einem sicheren Ort abgelegt.')
		.click();
	await button('WireLock öffnen').click();
	await expect(button('Sperren')).toBeVisible();
	await expect(page.getByText('Synchron', { exact: true })).toBeVisible();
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

// The 12 hours are over: the server does not know the session any more
async function expire() {
	await endToken(CLOUD_ORIGIN, (await token())!);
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
	await dialog().getByLabel('Ziel').selectOption('WireLock-Server');
	await inDialog('Umziehen').click();
	await dialog().getByLabel('Server-Adresse').fill(line.origin);
	await inDialog('Weiter').click();
	const window = await openWindow();
	// Closing the dialog ends the attempt
	await inDialog('Schließen').click();
	await expect.poll(() => window.isClosed()).toBe(true);
	expect(await token()).toBeNull();

	await button('Umziehen').click();
	await dialog().getByLabel('Ziel').selectOption('WireLock-Server');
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
		await expect(waiting()).toBeVisible();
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
			await leadsToCloud(() => button('Anderes Konto verwenden').click());
			await expect(
				alert().filter({ hasText: 'Melde dich dort ab.' })
			).toBeFocused();
			person = newPerson();
			await goesOn();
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
		await leadsToCloud(() => button('Anderes Konto verwenden').click());
		person = newPerson();
		await goesOn();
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
		await button('Zurück').click();
		const count = context.pages().length;
		await button('Anderes Konto verwenden').click();
		await expect(
			alert().filter({ hasText: 'Melde dich zuerst dort ab.' })
		).toBeFocused();
		expect(context.pages()).toHaveLength(count);
	});
});

test.describe('with a vault from the server', () => {
	test.beforeEach(setUp);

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
		await expect(heading('Wo sollen deine Einträge liegen?')).toBeVisible();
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
		await endToken(CLOUD_ORIGIN, before!);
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
		const passwords = dialog().locator('input[type="password"]');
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
