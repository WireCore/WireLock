// Passkeys, with the virtual authenticator of the browser
import {
	expect,
	test,
	type BrowserContext,
	type CDPSession,
	type Locator,
	type Page,
	type Worker,
} from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	PASSWORD,
	alertOf,
	contents,
	createVault,
	launchExtension,
	openApp,
	openPopup,
} from './helpers';

// The extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const PAGE = { title: 'Worker threads', url: 'https://nodejs.org/api/' };
const UNLOCK = 'Mit Passkey entsperren';
const NO_PRF =
	'Dieses Gerät kann keinen Schlüssel für WireLock erzeugen. Das Master-Passwort funktioniert weiterhin.';

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let worker: Worker;
let app: Page;
let cdp: CDPSession;
let authenticatorId: string;

const button = (name: string, root: Page | Locator = app) =>
	root.getByRole('button', { name, exact: true });
const field = (label: string, root: Page | Locator = app) =>
	root.getByLabel(label, { exact: true });
const text = (value: string, root: Page | Locator = app) =>
	root.getByText(value, { exact: true });
const dialog = () => app.getByRole('dialog');
const isLocked = (page = app) =>
	expect(text('WireLock ist gesperrt', page)).toBeVisible();
const isOpen = (page = app) =>
	expect(button('Sperren', page).first()).toBeVisible();

// It belongs to `app`, and answers at once
async function addAuthenticator(hasPrf = true) {
	cdp = await context.newCDPSession(app);
	await cdp.send('WebAuthn.enable');
	({ authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
		options: {
			protocol: 'ctap2',
			ctap2Version: 'ctap2_1',
			transport: 'internal',
			hasResidentKey: true,
			hasUserVerification: true,
			isUserVerified: true,
			hasPrf,
		},
	}));
}
const credentials = async () =>
	(await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials
		.length;
// Whether the person confirms at once, or lets the prompt wait
const setPresence = (enabled: boolean) =>
	cdp.send('WebAuthn.setAutomaticPresenceSimulation', {
		authenticatorId,
		enabled,
	});
const records = () =>
	app.evaluate(async () => {
		const { passkeys } = await chrome.storage.local.get<{
			passkeys?: unknown[];
		}>('passkeys');
		return passkeys?.length ?? 0;
	});

async function openDialog(name = 'Passkey einrichten') {
	await button('Einstellungen').click();
	await button(name).click();
	await expect(dialog()).toBeVisible();
}
async function fillDialog(password = PASSWORD) {
	await field('Name', dialog()).fill('Arbeitslaptop');
	await field('Master-Passwort', dialog()).fill(password);
	await button('Passkey anlegen', dialog()).click();
}
async function setUpPasskey() {
	await openDialog();
	await fillDialog();
	await expect(dialog()).toHaveCount(0);
	expect(await records()).toBe(1);
}
async function lock() {
	await button('Sperren').first().click();
	await isLocked();
}

test.beforeEach(async () => {
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	({ context, extensionId, worker } = await launchExtension(userDataDir));
	app = await openApp(context, extensionId);
	await app.setViewportSize({ width: 1280, height: 900 });
	await createVault(app);
});

test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
});

test('set up in the settings, unlocks the full page beside the password', async () => {
	await addAuthenticator();
	await openDialog();
	await expect(field('Name', dialog())).toBeFocused();
	await expect(dialog()).toContainText('Er gilt nur in diesem Browser.');
	await expect(button('Passkey anlegen', dialog())).toBeDisabled();

	// Nobody is asked before the password is right
	await fillDialog('wrong password');
	await expect(text('Das Master-Passwort stimmt nicht.')).toBeVisible();
	expect(await credentials()).toBe(0);
	expect(await records()).toBe(0);

	await field('Master-Passwort', dialog()).fill(PASSWORD);
	await app.keyboard.press('Enter');
	await expect(dialog()).toHaveCount(0);
	await expect(text('Passkey eingerichtet')).toBeVisible();
	await expect(text('eingerichtet')).toBeVisible();
	await expect(button('Passkeys verwalten')).toBeVisible();
	expect(await credentials()).toBe(1);

	// The same device again
	await openDialog('Passkeys verwalten');
	await expect(text('Arbeitslaptop', dialog())).toBeVisible();
	await expect(
		dialog().getByText(/^seit \d+\. \p{L}+ \d{4}$/u)
	).toBeVisible();
	await fillDialog();
	await expect(alertOf(app)).toHaveText(
		'Auf diesem Gerät ist schon ein Passkey für WireLock eingerichtet.'
	);
	await button('Abbrechen', dialog()).click();
	await button('Master-Passwort ändern').click();
	await expect(dialog()).toContainText(
		'Deine Passkeys funktionieren weiter.'
	);
	await button('Abbrechen', dialog()).click();

	await lock();
	await expect(field('Master-Passwort')).toBeFocused();
	await field('Master-Passwort').fill(PASSWORD);
	await button('Entsperren').click();
	await isOpen();
	await lock();
	// Nothing starts by itself
	await app.reload();
	await isLocked();
	await button(UNLOCK).click();
	await isOpen();
});

test('says so on a device without a key for WireLock', async () => {
	await addAuthenticator(false);
	await openDialog();
	await fillDialog();
	await expect(alertOf(app)).toHaveText(NO_PRF);
	expect(await records()).toBe(0);
	await button('Abbrechen', dialog()).click();
	await lock();
	await expect(button(UNLOCK)).toHaveCount(0);
});

test('removed: the button is gone', async () => {
	await addAuthenticator();
	await setUpPasskey();
	const popup = await openPopup(context, extensionId);
	await openDialog('Passkeys verwalten');
	await button('„Arbeitslaptop“ entfernen', dialog()).click();
	const status = dialog().getByRole('status');
	await expect(status).toContainText(
		'„Arbeitslaptop“ öffnet WireLock nicht mehr.'
	);
	await expect(status).toBeFocused();
	expect(await records()).toBe(0);
	await app.keyboard.press('Escape');
	await expect(button('Passkey einrichten')).toBeVisible();
	await lock();
	await isLocked(popup);
	for (const page of [app, popup])
		await expect(button(UNLOCK, page)).toHaveCount(0);
});

for (const [how, leave] of [
	['closed', () => app.keyboard.press('Escape')],
	[
		'locked',
		() =>
			app.evaluate(() =>
				chrome.storage.session.remove('session:userKey')
			),
	],
] as const)
	test(`${how} during the prompt: no passkey is made`, async () => {
		await addAuthenticator();
		await setPresence(false);
		await openDialog();
		await fillDialog();
		await expect(button('Passkey anlegen', dialog())).toHaveAttribute(
			'aria-busy',
			'true'
		);
		// Until the password is checked and the prompt is there
		await app.waitForTimeout(3000);
		await leave();
		await expect(dialog()).toHaveCount(0);
		await setPresence(true);
		await app.waitForTimeout(500);
		expect(await credentials()).toBe(0);
		expect(await records()).toBe(0);
	});

test('two accounts: opens the one it was made for', async () => {
	await addAuthenticator();
	await setUpPasskey();
	await lock();
	const other = 'another horse battery';
	await button('Neuen Tresor anlegen').click();
	await field('Master-Passwort').fill(other);
	await field('Wiederholen').fill(other);
	await button('Weiter').click();
	await text('Ich habe den Key an einem sicheren Ort abgelegt.').click();
	await button('WireLock öffnen').click();
	await isOpen();
	const account = () =>
		app.evaluate(
			async () =>
				(await chrome.storage.session.get('session:accountId'))[
					'session:accountId'
				]
		);
	const second = await account();

	// It has none of its own
	await button('Einstellungen').click();
	await expect(button('Passkey einrichten')).toBeVisible();
	await lock();
	await button(UNLOCK).click();
	await isOpen();
	expect(await account()).not.toBe(second);
	await lock();
	await field('Master-Passwort').fill(other);
	await button('Entsperren').click();
	await isOpen();
	expect(await account()).toBe(second);
});

test.describe('by way of the popup', () => {
	// An authenticator belongs to one page, but the prompt is in a new tab: `app` asks
	// for it. `asked` counts, `refuses` is a person who cancels.
	async function lendAuthenticator() {
		await app.evaluate(() => {
			const state = Object.assign(window, { asked: 0, refuses: false });
			const channel = new BroadcastChannel('authenticator');
			channel.onmessage = async ({ data }) => {
				state.asked++;
				if (state.refuses) return channel.postMessage(null);
				const credential = (await navigator.credentials.get({
					publicKey: data as PublicKeyCredentialRequestOptions,
				})) as PublicKeyCredential;
				const { prf } = credential.getClientExtensionResults();
				channel.postMessage({ rawId: credential.rawId, prf });
			};
		});
		await context.addInitScript(() => {
			if (location.hash !== '#passkey') return;
			const channel = new BroadcastChannel('authenticator');
			navigator.credentials.get = (options) =>
				new Promise((done, fail) => {
					channel.onmessage = ({ data }) => {
						const answer = data as {
							rawId: ArrayBuffer;
							prf: object;
						} | null;
						if (!answer)
							return fail(
								new DOMException('', 'NotAllowedError')
							);
						const { rawId, prf } = answer;
						done({
							rawId,
							getClientExtensionResults: () => ({ prf }),
						} as unknown as Credential);
					};
					channel.postMessage(options!.publicKey);
				});
		});
	}
	const asked = () =>
		app.evaluate(() => (window as unknown as { asked: number }).asked);
	const refuse = (refuses: boolean) =>
		app.evaluate(
			(refuses) => void Object.assign(window, { refuses }),
			refuses
		);

	// The shortcut or the menu. `real`: whether the browser opens its popup when asked
	// again; the first time the popup is a tab here.
	async function call(what: 'page' | 'tabs' | 'nothing', real = true) {
		if (what !== 'nothing')
			await worker.evaluate(
				async ([page, what]) => {
					const { openPopup } = chrome.action;
					Object.assign(globalThis, { openPopup });
					chrome.action.openPopup = () => Promise.resolve();
					const [{ windowId }] = await chrome.tabs.query({});
					const event = (what === 'page'
						? chrome.commands.onCommand
						: chrome.contextMenus.onClicked) as unknown as {
						dispatch(what: unknown, tab: object): void;
					};
					event.dispatch(
						what === 'page'
							? 'save-page'
							: { menuItemId: 'save-tabs' },
						{ ...page, windowId }
					);
				},
				[PAGE, what] as const
			);
		const popup = await openPopup(context, extensionId);
		await expect(button(UNLOCK, popup)).toBeVisible();
		await worker.evaluate((real) => {
			const { openPopup } = globalThis as unknown as {
				openPopup?: typeof chrome.action.openPopup;
			};
			if (!real)
				chrome.action.openPopup = () => Promise.reject(new Error('no'));
			else if (openPopup) chrome.action.openPopup = openPopup;
		}, real);
		return popup;
	}
	async function clickPasskey(popup: Page) {
		const opened = context.waitForEvent('page');
		const closed = popup.waitForEvent('close');
		await button(UNLOCK, popup).click();
		await closed;
		return opened;
	}

	test.beforeEach(async () => {
		await addAuthenticator();
		await setUpPasskey();
		await lendAuthenticator();
		await lock();
	});

	test('unlocks in a tab which closes, and saves the page', async () => {
		const popup = await call('page');
		await expect(text(PAGE.title, popup)).toBeVisible();
		await expect(field('Master-Passwort', popup)).toBeFocused();
		const tab = await clickPasskey(popup);
		if (!tab.isClosed()) await tab.waitForEvent('close');
		await isOpen();
		await expect.poll(async () => (await contents(app)).length).toBe(1);
		expect(await contents(app)).toEqual([expect.objectContaining(PAGE)]);
		expect(await asked()).toBe(1);
	});

	test('opens the popup again for the tabs of the same window', async () => {
		await context.route('https://a.example/', (route) =>
			route.fulfill({ contentType: 'text/html', body: 'A' })
		);
		const site = await context.newPage();
		await site.goto('https://a.example/');
		const tab = await clickPasskey(await call('tabs', false));
		const again = await context.waitForEvent('page');
		expect(tab.isClosed()).toBe(true);
		await expect(again).toHaveURL(/popup\.html\?window=\d+$/);
		await expect(
			again.getByRole('heading', { name: 'Tabs speichern' })
		).toBeVisible();
		await expect(again.getByRole('checkbox')).toHaveCount(1);

		// The page of that window can be saved too, until it is closed
		await button('Abbrechen', again).click();
		await site.bringToFront();
		await again.reload();
		await button('Diese Seite speichern', again).click();
		await expect(field('Adresse', again)).toHaveValue('https://a.example/');
		await again.goto(again.url().replace(/\d+$/, '99999'));
		await button('Tabs speichern', again).click();
		await expect(alertOf(again)).toHaveText(
			'Das Fenster, dessen Tabs du speichern wolltest, ist geschlossen.'
		);
	});

	test('cancelled: back to the form, and what waited is gone', async () => {
		await refuse(true);
		const tab = await clickPasskey(await call('page'));
		await expect.poll(asked).toBe(1);
		await expect(button(UNLOCK, tab)).not.toHaveAttribute(
			'aria-busy',
			'true'
		);
		await isLocked(tab);
		await expect(alertOf(tab)).toHaveCount(0);
		await expect(field('Master-Passwort', tab)).toBeFocused();
		// Once more, by the button
		await refuse(false);
		const closed = tab.waitForEvent('close');
		await button(UNLOCK, tab).click();
		await closed;
		await isOpen();
		await app.waitForTimeout(1000);
		expect(await contents(app)).toEqual([]);
	});

	test('does not start while a master password is typed', async () => {
		await context.addInitScript(() => {
			document.hasFocus = () => false;
		});
		const tab = await clickPasskey(await call('nothing'));
		await field('Master-Passwort', tab).fill(PASSWORD);
		await tab.evaluate(() => window.dispatchEvent(new Event('focus')));
		await tab.waitForTimeout(500);
		expect(await asked()).toBe(0);
		await button('Entsperren', tab).click();
		await isOpen(tab);
	});

	test('the address alone starts nothing', async () => {
		const tab = await openApp(context, extensionId, 'passkey');
		await isLocked(tab);
		await expect(tab).toHaveURL(/app\.html$/);
		await tab.waitForTimeout(500);
		expect(await asked()).toBe(0);
		// Not opened by the popup: it stays
		await button(UNLOCK, tab).click();
		await isOpen(tab);
		await tab.evaluate(() => (location.hash = '#passkey'));
		await expect(tab).toHaveURL(/app\.html$/);
		await isOpen(tab);
	});
});
