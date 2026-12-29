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
	await button('Passkey anlegen', dialog()).focus();
	await field('Master-Passwort', dialog()).evaluate((input) =>
		input.addEventListener('focus', () =>
			Object.assign(window, { refocused: true })
		)
	);
	await app.keyboard.press('Enter');
	await expect(dialog()).toHaveCount(0);
	await expect(text('Passkey eingerichtet')).toBeVisible();
	await expect(text('eingerichtet')).toBeVisible();
	await expect(button('Passkeys verwalten')).toBeVisible();
	// Not back to the password field on the way out
	expect(
		await app.evaluate(
			() => (window as unknown as { refocused?: true }).refocused
		)
	).toBeUndefined();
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
	// Nobody else can go on with it
	await expect(field('Master-Passwort', dialog())).toHaveValue('');
	await expect(field('Master-Passwort', dialog())).toBeFocused();
	await expect(button('Passkey anlegen', dialog())).toBeDisabled();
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
		await app.evaluate(() => {
			const { credentials } = navigator;
			const create = credentials.create.bind(credentials);
			credentials.create = (options) => {
				Object.assign(window, { prompt: options!.signal });
				return create(options);
			};
		});
		// Whether the prompt was reached, and given up
		const prompt = () =>
			app.evaluate(
				() =>
					(window as unknown as { prompt?: AbortSignal }).prompt
						?.aborted
			);
		await openDialog();
		await fillDialog();
		await expect.poll(prompt).toBe(false);
		await leave();
		await expect(dialog()).toHaveCount(0);
		expect(await prompt()).toBe(true);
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

// Changes the stored passkeys: only here they are not made by the browser
const changeRecords = (change: 'damaged' | 'ten') =>
	app.evaluate(async (change) => {
		type Stored = { credentialId: string; data: string };
		const { passkeys } = await chrome.storage.local.get<{
			passkeys: Stored[];
		}>('passkeys');
		const [one] = passkeys;
		await chrome.storage.local.set({
			passkeys:
				change === 'ten'
					? Array.from({ length: 10 }, (_, i) => ({
							...one,
							credentialId: `AAA${i}`,
						}))
					: [{ ...one, data: `${one.data.slice(0, -4)}AAAA` }],
		});
	}, change);

test('says so if the passkey opens nothing here', async () => {
	await addAuthenticator();
	await setUpPasskey();
	await changeRecords('damaged');
	await lock();
	await button(UNLOCK).click();
	const message =
		'Dieser Passkey öffnet hier keinen Tresor. Nimm dein Master-Passwort.';
	await expect(alertOf(app)).toHaveText(message);

	// Also if its record goes during the prompt
	await app.evaluate(() => {
		const { credentials } = navigator;
		const get = credentials.get.bind(credentials);
		credentials.get = async (options) => {
			const answer = await get(options);
			await chrome.storage.local.remove('passkeys');
			await new Promise((done) => setTimeout(done, 500));
			return answer;
		};
	});
	await button(UNLOCK).click();
	await expect(button(UNLOCK)).toHaveCount(0);
	await expect(alertOf(app)).toHaveText(message);
});

test('takes no more than ten', async () => {
	await addAuthenticator();
	await setUpPasskey();
	await changeRecords('ten');
	await openDialog('Passkeys verwalten');
	await expect(dialog()).toContainText(
		'Mehr als 10 Passkeys sind nicht möglich.'
	);
	await expect(field('Master-Passwort', dialog())).toHaveCount(0);
	await expect(button('Passkey anlegen', dialog())).toHaveCount(0);
	await button('„Arbeitslaptop“ entfernen', dialog()).first().click();
	await expect(button('Passkey anlegen', dialog())).toBeVisible();
});

test.describe('by way of the popup', () => {
	const DROPPED =
		'Die Seite wartet nicht mehr aufs Speichern. Speichere sie noch einmal.';

	// An authenticator belongs to one page, but the prompt is in a new tab: `app` asks
	// for it. `asked` counts, `answers`: the person cancels, or lets the prompt wait.
	async function lendAuthenticator() {
		await app.evaluate(() => {
			const state = Object.assign(window, { asked: 0, answers: 'yes' });
			const channel = new BroadcastChannel('authenticator');
			channel.onmessage = async ({ data }) => {
				state.asked++;
				if (state.answers === 'wait') return;
				if (state.answers === 'no') return channel.postMessage(null);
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
					options!.signal!.addEventListener('abort', () => {
						Object.assign(window, { isGivenUp: true });
						fail(new DOMException('', 'AbortError'));
					});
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
	const answer = (answers: 'yes' | 'no' | 'wait') =>
		app.evaluate(
			(answers) => void Object.assign(window, { answers }),
			answers
		);
	// The tab does not have the focus until `focusTab`
	const holdFocus = () =>
		context.addInitScript(() => {
			document.hasFocus = () => false;
		});
	const focusTab = (tab: Page) =>
		tab.evaluate(() => window.dispatchEvent(new Event('focus')));
	async function unlockWithPassword(page: Page) {
		await field('Master-Passwort', page).fill(PASSWORD);
		await button('Entsperren', page).click();
		await isOpen(page);
	}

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
		await answer('no');
		const tab = await clickPasskey(await call('page'));
		await expect.poll(asked).toBe(1);
		await expect(button(UNLOCK, tab)).not.toHaveAttribute(
			'aria-busy',
			'true'
		);
		await isLocked(tab);
		// Calmly, but not in silence
		await expect(alertOf(tab)).toHaveCount(0);
		await expect(
			tab.getByRole('status').filter({ hasText: DROPPED }).first()
		).toBeVisible();
		await expect(field('Master-Passwort', tab)).toBeFocused();
		// Once more, by the button
		await answer('yes');
		const closed = tab.waitForEvent('close');
		await button(UNLOCK, tab).click();
		await closed;
		await isOpen();
		await app.waitForTimeout(1000);
		expect(await contents(app)).toEqual([]);
	});

	test('does not start while a master password is typed', async () => {
		await holdFocus();
		const tab = await clickPasskey(await call('page'));
		await field('Master-Passwort', tab).fill(PASSWORD);
		await focusTab(tab);
		await expect(text(DROPPED, tab)).toBeVisible();
		expect(await asked()).toBe(0);
		await button('Entsperren', tab).click();
		await isOpen(tab);
		// Said once more where the person goes on
		await expect(text(DROPPED, tab)).toBeVisible();
	});

	test('the password during the prompt gives it up, and says what is gone', async () => {
		await answer('wait');
		const tab = await clickPasskey(await call('tabs'));
		await expect.poll(asked).toBe(1);
		await unlockWithPassword(tab);
		expect(
			await tab.evaluate(
				() => (window as unknown as { isGivenUp?: true }).isGivenUp
			)
		).toBe(true);
		await expect(
			text(
				'Deine Tabs warten nicht mehr aufs Speichern. Speichere sie noch einmal.',
				tab
			)
		).toBeVisible();
		await tab.waitForTimeout(500);
		expect(tab.isClosed()).toBe(false);
	});

	test('the background may forget it once the tab is there', async () => {
		await holdFocus();
		const tab = await clickPasskey(await call('page'));
		await expect(button(UNLOCK, tab)).toBeVisible();
		// The browser stops it after 30 seconds without work, but not one with a test
		// attached to it
		const internals = await context.newPage();
		await internals.goto('chrome://serviceworker-internals');
		await internals.locator('[data-command="stop"]').click();
		await expect(
			internals.getByText('Running Status: STOPPED')
		).toBeVisible();
		await internals.close();
		expect(await asked()).toBe(0);
		const closed = tab.waitForEvent('close');
		await focusTab(tab);
		await closed;
		await isOpen();
		await expect.poll(async () => (await contents(app)).length).toBe(1);
		expect(await contents(app)).toEqual([expect.objectContaining(PAGE)]);
		expect(await asked()).toBe(1);
	});

	for (const [how, let60SecondsPass] of [
		[
			'by its timer',
			() => {
				const later = window.setTimeout.bind(window);
				window.setTimeout = ((task: () => void, ms = 0) =>
					later(task, ms > 50_000 ? 0 : ms)) as never;
			},
		],
		[
			'by the clock, after the computer has slept',
			() => {
				if (location.hash !== '#passkey') return;
				const now = Date.now.bind(Date);
				window.addEventListener(
					'focus',
					() => (Date.now = () => now() + 61_000),
					{ capture: true }
				);
			},
		],
	] as const)
		test(`the tab keeps it for 60 seconds before the prompt, ${how}`, async () => {
			await holdFocus();
			await context.addInitScript(let60SecondsPass);
			const tab = await clickPasskey(await call('page'));
			await expect(button(UNLOCK, tab)).toBeVisible();
			await tab.waitForTimeout(300);
			await focusTab(tab);
			await isOpen(tab);
			await expect(text(DROPPED, tab)).toBeVisible();
			expect(await contents(app)).toEqual([]);
		});

	test('a lock ends what the tab keeps, and no prompt starts', async () => {
		await holdFocus();
		const tab = await clickPasskey(await call('page'));
		await expect(button(UNLOCK, tab)).toBeVisible();
		await tab.waitForTimeout(300);
		// A session which this tab has never seen open
		await app.evaluate(async () => {
			const { session } = chrome.storage;
			await session.set({ 'session:userKey': 'x' });
			await session.remove('session:userKey');
		});
		await focusTab(tab);
		await tab.waitForTimeout(500);
		expect(await asked()).toBe(0);
		// By the button it only opens
		await button(UNLOCK, tab).click();
		await isOpen(tab);
		await tab.waitForTimeout(500);
		expect(tab.isClosed()).toBe(false);
		expect(await contents(app)).toEqual([]);
	});

	test('says what is gone if the tab got no focus for a minute', async () => {
		await holdFocus();
		const popup = await call('page');
		await expect(text(PAGE.title, popup)).toBeVisible();
		await worker.evaluate(() => {
			const { setTimeout } = globalThis;
			globalThis.setTimeout = ((task: () => void, ms?: number) =>
				setTimeout(task, ms === 60_000 ? 0 : ms)) as never;
		});
		const tab = await clickPasskey(popup);
		await isLocked(tab);
		await focusTab(tab);
		// There is nothing to hand back: the tab stays and says so
		await isOpen(tab);
		await expect(text(DROPPED, tab)).toBeVisible();
		expect(await contents(app)).toEqual([]);
	});

	test('a way which was not used does not outlive locking', async () => {
		await holdFocus();
		const tab = await clickPasskey(await call('page'));
		await isLocked(tab);
		await unlockWithPassword(app);
		await isOpen(tab);
		await expect(text(DROPPED, tab)).toBeVisible();
		await lock();
		await isLocked(tab);
		await focusTab(tab);
		await tab.waitForTimeout(1000);
		expect(await asked()).toBe(0);
		expect(tab.isClosed()).toBe(false);
		await isLocked(tab);
	});

	test('a recovery key to be confirmed comes first', async () => {
		await unlockWithPassword(app);
		await button('Einstellungen').click();
		await button('Neu erzeugen').click();
		const confirm = 'Ich habe den Key an einem sicheren Ort abgelegt.';
		await expect(text('Dein neuer Recovery-Key')).toBeVisible();
		await app.evaluate(() =>
			chrome.storage.session.remove('session:userKey')
		);
		await isLocked();
		const tab = await clickPasskey(await call('page'));
		await text(confirm, tab).click();
		await tab.getByRole('button', { name: 'WireLock öffnen' }).click();
		await isOpen(tab);
		await expect(text(DROPPED, tab)).toBeVisible();
		expect(await contents(app)).toEqual([]);
	});

	test('the popup opens one tab, and says when it cannot', async () => {
		const popup = await call('page');
		await popup.evaluate(() => {
			const { runtime } = chrome;
			const send = runtime.sendMessage.bind(runtime) as unknown;
			Object.assign(window, { send });
			runtime.sendMessage = () => Promise.reject(new Error('no'));
		});
		await button(UNLOCK, popup).click();
		await expect(alertOf(popup)).toHaveText(
			'Der Tab für den Passkey ging nicht auf. Versuch es noch einmal oder nimm dein Master-Passwort.'
		);
		await expect(text(PAGE.title, popup)).toBeVisible();

		await answer('wait');
		await popup.evaluate(() => {
			const { send } = window as unknown as {
				send: typeof chrome.runtime.sendMessage;
			};
			chrome.runtime.sendMessage = send;
		});
		const before = context.pages().length;
		const closed = popup.waitForEvent('close');
		await button(UNLOCK, popup).dblclick();
		await closed;
		await expect.poll(asked).toBe(1);
		// One has gone, one has come
		expect(context.pages()).toHaveLength(before);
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
