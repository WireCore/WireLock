import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomId, type ItemContent } from '@wirelock/core';
import {
	PASSWORD,
	contents,
	createVault,
	launchExtension,
	openApp,
	seed,
} from './helpers';
import {
	LOGIN_PASSWORD,
	Line,
	ServerAccount,
	ageSessions,
	signIn,
} from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let page: Page;
let line: Line;
let email: string;

async function launch() {
	({ context, extensionId } = await launchExtension(
		userDataDir,
		'de-DE',
		true
	));
	page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1440, height: 900 });
}
test.beforeEach(async () => {
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	line = await Line.open();
	email = `${crypto.randomUUID()}@example.com`;
	await launch();
});
test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
	line.close();
});

const button = (name: string) =>
	page.getByRole('button', { name, exact: true });
const dialog = () => page.getByRole('dialog').or(page.getByRole('alertdialog'));
const inDialog = (name: string) =>
	dialog().getByRole('button', { name, exact: true });
const field = (label: string) => dialog().getByLabel(label, { exact: true });

const place = () =>
	page.evaluate(
		async () =>
			(await chrome.storage.local.get('savingMethod'))
				.savingMethod as string
	);
// The entries which an area has
const entriesIn = (area: 'local' | 'sync', prefix = 'wl1:') =>
	page.evaluate(
		async ([area, prefix]) =>
			Object.entries(
				await chrome.storage[area as 'local'].get(null)
			).filter(
				([key, value]) =>
					key.startsWith(`${prefix}item:`) && value !== null
			).length,
		[area, prefix]
	);

// What the server has for this login: null without an account
async function onServer(): Promise<{ entries: number } | null> {
	const token = await signIn(line.origin, 'sign-in', email);
	const ask = async <T>(path: string, body?: object): Promise<T | null> => {
		const answer = await fetch(`${line.origin}/api/v1/${path}`, {
			method: body ? 'POST' : 'GET',
			headers: {
				authorization: `Bearer ${token}`,
				...(body && { 'content-type': 'application/json' }),
			},
			body: body && JSON.stringify(body),
		});
		return answer.ok ? ((await answer.json()) as T) : null;
	};
	const keys = await ask<{ accountId: string }>('keys/me');
	if (!keys) return null;
	let entries = 0;
	let isMore = true;
	const known = new Map<string, object>();
	while (isMore) {
		const answer = (await ask<{
			more: boolean;
			vaults: {
				id: string;
				seq: number;
				epoch: number;
				items: { k: string | null }[];
			}[];
		}>('sync', {
			accountId: keys.accountId,
			keys: 0,
			vaults: Object.fromEntries(known),
		}))!;
		for (const { id, seq, epoch, items } of answer.vaults) {
			known.set(id, { seq, epoch });
			entries += items.filter(({ k }) => k !== null).length;
		}
		isMore = answer.more;
	}
	return { entries };
}

const bookmarks = (count: number) =>
	Array.from({ length: count }, (_, i) => ({
		id: randomId(),
		type: 'bookmark',
		title: `Seite ${String(i).padStart(3, '0')}`,
		url: 'https://example.com/',
		parentId: null,
		createdAt: 1_700_000_000_000 + i,
	}));

async function openSettings() {
	await page.goto(page.url().replace(/#.*|$/, '#settings'));
	await expect(
		page.getByRole('heading', { name: 'Speicherort', exact: true })
	).toBeVisible();
}

// Up to the click after which the move runs
async function moveToServer(
	way: 'sign-in' | 'sign-up' = 'sign-up',
	password = LOGIN_PASSWORD
) {
	await openSettings();
	await button('Umziehen').click();
	await field('Ziel').selectOption('WireLock-Server');
	await inDialog('Umziehen').click();
	await field('Server-Adresse').fill(line.origin);
	await inDialog('Weiter').click();
	if (way === 'sign-up') await inDialog('Konto anlegen').click();
	await field('E-Mail').fill(email);
	await field('Login-Passwort').fill(password);
	await inDialog(way === 'sign-up' ? 'Konto anlegen' : 'Anmelden').click();
}
const moved = () =>
	expect(page.getByText('Deine Tresore sind umgezogen')).toBeVisible({
		timeout: 20_000,
	});

async function moveAway(to: string, password = LOGIN_PASSWORD) {
	await openSettings();
	await button('Umziehen').click();
	await field('Ziel').selectOption(to);
	await field('Login-Passwort').fill(password);
	await inDialog('Umziehen').click();
}

async function unlock() {
	await expect(button('Entsperren')).toBeVisible();
	await page.getByLabel('Master-Passwort').fill(PASSWORD);
	await button('Entsperren').click();
	await expect(button('Sperren')).toBeVisible();
}

test.describe('to the server', () => {
	test('moves everything, with its progress', async () => {
		await createVault(page);
		await seed(page, bookmarks(214));
		const release = line.hold(/\/api\/v1\/changes$/);
		await moveToServer();

		await expect(
			page.getByRole('heading', { name: 'Einträge ziehen um' })
		).toBeVisible();
		await expect(dialog().getByText('Verbindung geprüft')).toBeVisible();
		await expect(dialog().getByText('0 von 214')).toBeVisible();
		await expect(
			dialog().getByRole('progressbar', { name: 'Fortschritt' })
		).toBeVisible();
		// Nothing closes it by accident
		await page.keyboard.press('Escape');
		await expect(inDialog('Umzug abbrechen')).toBeVisible();
		expect(await place()).toBe('local');
		release();

		await moved();
		expect(await place()).toBe('server');
		expect(await entriesIn('local')).toBe(0);
		expect(await entriesIn('local', 'srv:wl1:')).toBe(214);
		expect(await onServer()).toEqual({ entries: 214 });
		await expect(dialog()).toBeHidden();
		await page.reload();
		await expect(page.getByText('verbunden')).toBeVisible();
	});

	test('goes on after the browser was closed, with what is missing', async () => {
		await createVault(page);
		await seed(page, bookmarks(214));
		line.cutsAt = { path: /\/changes$/, count: 2 };
		await moveToServer();

		await expect(
			page.getByRole('heading', { name: 'Der Umzug wurde unterbrochen' })
		).toBeVisible();
		await expect(
			dialog().getByText('Der Server antwortet nicht mehr')
		).toBeVisible();
		await expect(
			dialog().getByText(/200 von 214 Einträgen sind angekommen/)
		).toBeVisible();
		await inDialog('Später').click();
		await expect(
			page.getByText('Der Umzug ist noch nicht abgeschlossen')
		).toBeVisible();
		await context.close();

		await launch();
		await unlock();
		// Told outside the settings too
		await expect(page.locator('[data-notice]')).toContainText(
			'Der Umzug ist noch nicht abgeschlossen'
		);
		expect(await contents(page)).toHaveLength(214);
		await seed(page, bookmarks(3));
		line.mend();
		line.paths.length = 0;
		await openSettings();
		await button('Fortsetzen oder abbrechen').click();
		await expect(
			dialog().getByText(/200 von 217 Einträgen sind angekommen/)
		).toBeVisible();
		await inDialog('Fortsetzen').click();
		await moved();
		// The 14 which were missing, and the 3 new ones. All would need three.
		expect(
			line.paths.filter((path) => path.endsWith('/changes'))
		).toHaveLength(2);
		expect(await onServer()).toEqual({ entries: 217 });
		expect(await entriesIn('local')).toBe(0);
	});

	test('survives answers which are lost', async () => {
		await createVault(page);
		await seed(page, bookmarks(5));
		line.losesAnswer = /\/changes$/;
		await moveToServer();
		for (const next of [/\/pending$/, /\/sync$/, undefined]) {
			await expect(
				dialog().getByText('Der Server antwortet nicht mehr')
			).toBeVisible();
			expect(await place()).toBe('local');
			expect(await entriesIn('local')).toBe(5);
			line.losesAnswer = next;
			await inDialog('Fortsetzen').click();
			// Else the last answer is taken for this one
			await expect(inDialog('Fortsetzen')).toBeHidden();
		}
		await moved();
		expect(await onServer()).toEqual({ entries: 5 });
	});

	test('removes everything again when it is cancelled', async () => {
		await createVault(page);
		await seed(page, bookmarks(214));
		const release = line.hold(/\/api\/v1\/changes$/);
		await moveToServer();
		await expect(dialog().getByText('0 von 214')).toBeVisible();
		await inDialog('Umzug abbrechen').click();
		await expect(
			dialog().getByText(/WireLock entfernt wieder/)
		).toBeVisible();
		release();
		await expect(page.getByText('Umzug abgebrochen')).toBeVisible();
		await expect(dialog()).toBeHidden();
		expect(await onServer()).toBeNull();
		expect(await place()).toBe('local');
		expect(await contents(page)).toHaveLength(214);
		expect(await entriesIn('local', 'srv:wl1:')).toBe(0);
	});

	test('cleans up later if the server is away', async () => {
		await createVault(page);
		await seed(page, bookmarks(214));
		line.cutsAt = { path: /\/changes$/, count: 2 };
		await moveToServer();
		await expect(
			dialog().getByText(/200 von 214 Einträgen sind angekommen/)
		).toBeVisible();
		await inDialog('Umzug abbrechen').click();
		await expect(
			page.getByRole('heading', { name: 'Daten auf dem Server löschen?' })
		).toBeVisible();
		await inDialog('Auf dem Server löschen').click();
		await expect(
			dialog().getByText('Der Server antwortet nicht mehr')
		).toBeVisible();
		await inDialog('Schließen').click();
		line.mend();
		// The session is too old by now
		await ageSessions(email);
		await button('Auf dem Server aufräumen').click();
		await inDialog('Auf dem Server löschen').click();
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await inDialog('Auf dem Server löschen').click();
		await expect(page.getByText('Auf dem Server gelöscht')).toBeVisible();
		expect(await onServer()).toBeNull();
		await expect(
			page.getByText('Der Umzug ist noch nicht abgeschlossen')
		).toBeHidden();
		expect(await contents(page)).toHaveLength(214);
	});

	test('stops when another page locks, and goes on', async () => {
		await createVault(page);
		await seed(page, bookmarks(5));
		const release = line.hold(/\/api\/v1\/changes$/);
		await moveToServer();
		await expect(dialog().getByText('0 von 5')).toBeVisible();
		const other = await openApp(context, extensionId);
		await other.getByRole('button', { name: 'Sperren' }).click();
		await expect(button('Entsperren')).toBeVisible();
		release();
		await other.close();
		expect(await place()).toBe('local');
		await unlock();
		await openSettings();
		await button('Fortsetzen oder abbrechen').click();
		await inDialog('Fortsetzen').click();
		await moved();
		expect(await onServer()).toEqual({ entries: 5 });
	});

	test('never sends the master password as login', async () => {
		await createVault(page);
		await seed(page, bookmarks(1));
		const sent = () =>
			line.paths.filter((path) => !path.endsWith('/instance'));
		const refused = async () => {
			await expect(
				dialog().getByText(/^Das ist dein Master-Passwort/)
			).toBeVisible();
			expect(sent()).toEqual([]);
		};
		await moveToServer('sign-up', PASSWORD);
		await refused();
		await inDialog('Konto anlegen').click();
		await refused();
		// With the login of an account which is there
		await inDialog('Ich habe schon ein Konto').click();
		await field('E-Mail').fill(email);
		await field('Login-Passwort').fill(PASSWORD);
		await inDialog('Anmelden').click();
		await refused();
		await dialog().getByRole('button', { name: 'Schließen' }).click();
		// Only an address is left
		await expect(
			page.getByText('Du bist noch an einem Server angemeldet')
		).toBeHidden();
		await expect(
			page.getByText('Die Adresse eines Servers ist noch gespeichert')
		).toBeVisible();

		await context.close();
		await launch();
		await unlock();
		await openSettings();
		await button('Umziehen').click();
		await field('Ziel').selectOption('WireLock-Server');
		await inDialog('Umziehen').click();
		// The address is known
		await inDialog('Konto anlegen').click();
		await field('E-Mail').fill(email);
		await field('Login-Passwort').fill(PASSWORD);
		await inDialog('Konto anlegen').click();
		await refused();
		await field('Login-Passwort').fill(LOGIN_PASSWORD);
		await inDialog('Konto anlegen').click();
		await moved();

		// Nor on the way back
		line.paths.length = 0;
		await moveAway('Nur in diesem Browser', PASSWORD);
		await expect(
			dialog().getByText(/^Das ist dein Master-Passwort/)
		).toBeVisible();
		expect(line.paths.filter((path) => path.includes('/auth/'))).toEqual(
			[]
		);
		expect(await place()).toBe('server');
	});

	test('forgets an address without a login', async () => {
		await createVault(page);
		await openSettings();
		await button('Umziehen').click();
		await field('Ziel').selectOption('WireLock-Server');
		await inDialog('Umziehen').click();
		await field('Server-Adresse').fill(line.origin);
		await inDialog('Weiter').click();
		await expect(field('E-Mail')).toBeVisible();
		await dialog().getByRole('button', { name: 'Schließen' }).click();
		await button('Adresse entfernen').click();
		await expect(
			page.getByText('Die Adresse eines Servers ist noch gespeichert')
		).toBeHidden();
	});

	test('leaves no entry without a vault behind', async () => {
		await createVault(page);
		await seed(page, bookmarks(2));
		const vault = await page.evaluate(async () => {
			const all = await chrome.storage.local.get(null);
			const [id, item] = Object.entries(all).find(([key]) =>
				key.startsWith('wl1:item:')
			)!;
			await chrome.storage.local.set({
				[id]: { ...(item as object), v: 'missing' },
			});
			return { id, item };
		});
		await moveToServer();
		await expect(
			dialog().getByText('Hier liegen Einträge ohne lesbaren Tresor')
		).toBeVisible();
		await expect(
			dialog().getByText(/^1 Eintrag bliebe beim Umzug zurück/)
		).toBeVisible();
		expect(await onServer()).toBeNull();
		expect(await place()).toBe('local');
		// The browser cloud has brought the rest
		await page.evaluate(
			({ id, item }) => chrome.storage.local.set({ [id]: item }),
			vault
		);
		await inDialog('Noch einmal versuchen').click();
		await moved();
		expect(await onServer()).toEqual({ entries: 2 });
	});

	test('says so if it is too late to cancel', async () => {
		await createVault(page);
		await seed(page, bookmarks(2));
		// The write which changes the place waits
		await page.evaluate(() => {
			const { local } = chrome.storage;
			const set = local.set.bind(local);
			local.set = async (values: object) => {
				if ('savingMethod' in values)
					await new Promise((go) =>
						Object.assign(window, { goOn: go })
					);
				return set(values);
			};
		});
		await moveToServer();
		await page.waitForFunction(() => 'goOn' in window);
		await inDialog('Umzug abbrechen').click();
		await page.evaluate(() =>
			(window as unknown as { goOn(): void }).goOn()
		);
		await moved();
		await expect(page.getByText('Umzug abgebrochen')).toBeHidden();
		await expect(dialog()).toBeHidden();
		expect(await place()).toBe('server');
		expect(await onServer()).toEqual({ entries: 2 });
	});

	test('closes if the page cannot follow after that', async () => {
		await createVault(page);
		await seed(page, bookmarks(2));
		// This page hears of the new place only from the move itself, and then
		// fails to look at it
		await page.addInitScript(() => {
			const { local } = chrome.storage;
			const { onChanged } = local;
			const listen = onChanged.addListener.bind(onChanged);
			onChanged.addListener = (listener: (changes: object) => void) =>
				listen((changes) => {
					if (!('savingMethod' in changes)) listener(changes);
				});
			const set = local.set.bind(local);
			local.set = async (values: object) => {
				if (!('savingMethod' in values)) return set(values);
				await new Promise((go) => Object.assign(window, { goOn: go }));
				await set(values);
				const { locks } = navigator;
				const request = locks.request.bind(locks) as (
					...args: unknown[]
				) => Promise<unknown>;
				locks.request = (name: string, ...args: unknown[]) =>
					name === 'wirelock-vault'
						? Promise.reject(new Error('fails'))
						: request(name, ...args);
			};
		});
		await page.reload();
		await moveToServer();
		await page.waitForFunction(() => 'goOn' in window);
		await inDialog('Umzug abbrechen').click();
		await page.evaluate(() =>
			(window as unknown as { goOn(): void }).goOn()
		);
		await moved();
		await expect(dialog()).toBeHidden();
	});

	test('refuses an account with another vault', async () => {
		const other = await ServerAccount.create(email);
		await other.add([
			{ type: 'note', content: 'Fremd', parentId: null, createdAt: 1 },
		] as ItemContent[]);
		await createVault(page);
		await seed(page, bookmarks(2));
		await moveToServer('sign-in');
		await expect(
			dialog().getByText('In diesem Konto liegt schon ein anderer Tresor')
		).toBeVisible();
		await expect(inDialog('Fortsetzen')).toBeHidden();
		expect(await onServer()).toEqual({ entries: 1 });
		expect(await contents(page)).toHaveLength(2);

		// What is left of it can be removed
		await inDialog('Schließen').last().click();
		await expect(
			page.getByText('Du bist noch an einem Server angemeldet')
		).toBeVisible();
		await button('Abmelden').click();
		await inDialog('Abmelden').click();
		await expect(
			page.getByText('Du bist noch an einem Server angemeldet')
		).toBeHidden();
		expect(await contents(page)).toHaveLength(2);
		other.line.close();
	});
});

test.describe('away from the server', () => {
	let account: ServerAccount;
	test.beforeEach(async () => {
		account = await ServerAccount.create(email);
		await account.add(
			bookmarks(3).map((item) => ({ ...item, id: undefined })) as never
		);
		// Through the line of this test
		await account.connect(page);
		await expect.poll(() => entriesIn('local', 'srv:wl1:')).toBe(3);
	});
	test.afterEach(() => account.line.close());

	for (const [to, area] of [
		['Nur in diesem Browser', 'local'],
		['Browsercloud', 'sync'],
	] as const)
		test(`moves to ${area} and deletes on the server`, async () => {
			await openSettings();
			await button('Umziehen').click();
			await field('Ziel').selectOption(to);
			await expect(
				dialog().getByText(/Andere Geräte, die dort angemeldet sind/)
			).toBeVisible();
			await expect(inDialog('Umziehen')).toBeDisabled();
			await field('Login-Passwort').fill('wrong password');
			await inDialog('Umziehen').click();
			await expect(
				dialog().getByText('Das Login-Passwort stimmt nicht.')
			).toBeVisible();
			expect(await place()).toBe('server');
			await field('Login-Passwort').fill(LOGIN_PASSWORD);
			await inDialog('Umziehen').click();
			await moved();
			expect(await entriesIn(area)).toBe(3);
			expect(await entriesIn('local', 'srv:wl1:')).toBe(0);
			expect(await onServer()).toBeNull();
			await expect(button('Umziehen')).toBeVisible();
			await page.reload();
			await expect(page.getByText('Seite 001')).toBeHidden();
			await page.goto(page.url().replace(/#.*/, ''));
			await expect(page.getByText('Seite 001').first()).toBeVisible();
		});

	test('says what to do if the server is gone for good', async () => {
		account.line.cut();
		await moveAway('Nur in diesem Browser');
		await expect(dialog()).toContainText(
			'Gibt es ihn nicht mehr, erstelle ein Backup, melde dich vom Server ab, richte einen neuen Tresor ein und spiel das Backup ein.'
		);
		expect(await place()).toBe('server');
	});

	test('is done with a backup if the server is gone for good', async () => {
		const [folder, tag, entry] = [1, 2, 3].map(() => randomId());
		const more = [
			{ type: 'folder', name: 'Betrieb', parentId: null, createdAt: 1 },
			{ type: 'tag', name: 'Doku', color: 'red', parentId: null },
			{
				...{ type: 'bookmark', title: 'Wiki', createdAt: 1 },
				...{ url: 'https://wiki.example/', note: 'Raum 4' },
				...{ parentId: folder, tags: [tag] },
			},
		].map((content) => ({ createdAt: 1, ...content })) as ItemContent[];
		await account.add(more, [folder, tag, entry]);
		await page.evaluate(() =>
			chrome.runtime
				.sendMessage({ type: 'startSync', force: true })
				.catch(() => {})
		);
		await expect.poll(() => entriesIn('local', 'srv:wl1:')).toBe(6);
		account.line.cut();
		const asked = account.line.paths.length;

		await button('Import und Export').click();
		await button('Backup erstellen').click();
		await field('Passwort für das Backup').fill('staple battery');
		await field('Wiederholen').fill('staple battery');
		const [download] = await Promise.all([
			page.waitForEvent('download'),
			inDialog('Backup speichern').click(),
		]);
		// eslint-disable-next-line security/detect-non-literal-fs-filename -- the path of the download
		const buffer = await readFile(await download.path());
		await openSettings();
		await button('Abmelden').click();
		await inDialog('Abmelden').click();
		await inDialog('Trotzdem abmelden').click();
		await createVault(page);
		await button('Import und Export').click();
		await page.locator('input[type=file]').setInputFiles({
			...{ name: 'backup.json', mimeType: 'application/json', buffer },
		});
		await field('Passwort des Backups').fill('staple battery');
		await field('Passwort des Backups').press('Enter');
		await expect(page.getByText('Backup eingespielt')).toBeVisible();

		const restored = await contents(page);
		expect(restored).toHaveLength(6);
		expect(restored).toEqual(expect.arrayContaining(more));
		expect(await place()).toBe('local');
		expect(account.line.paths).toHaveLength(asked);
	});

	test('changes nothing if the browser cloud is too small', async () => {
		await account.add([
			{
				type: 'note',
				title: 'Lang',
				content: 'x'.repeat(20_000),
				parentId: null,
				createdAt: 1,
			},
		] as ItemContent[]);
		await moveAway('Browsercloud');
		await expect(
			dialog()
				.getByText(/höchstens 8 KB/)
				.last()
		).toBeVisible();
		await expect(
			dialog().getByText(/Am bisherigen Ort ist noch alles vorhanden/)
		).toBeVisible();
		expect(await place()).toBe('server');
		expect(await entriesIn('sync')).toBe(0);
		expect(await onServer()).toEqual({ entries: 4 });
	});

	test('tells what is still there, and brings both together again', async () => {
		account.line.losesAnswer = /\/keys\/me$/;
		await moveAway('Nur in diesem Browser');
		await expect(
			page.getByText('Der Umzug ist noch nicht abgeschlossen')
		).toBeVisible();
		expect(await place()).toBe('local');
		expect(await entriesIn('local')).toBe(3);
		account.line.losesAnswer = undefined;

		// Another device goes on there
		await account.add([
			{
				type: 'note',
				title: 'Neu',
				content: 'a',
				parentId: null,
				createdAt: 1,
			},
		] as ItemContent[]);
		await button('Auf dem Server aufräumen').click();
		await inDialog('Auf dem Server löschen').click();
		await expect(
			dialog().getByText('Ein anderes Gerät hat dort etwas geändert')
		).toBeVisible();
		expect(await onServer()).toEqual({ entries: 4 });
		await inDialog('Schließen').click();

		// And here one is changed
		await page.goto(page.url().replace(/#.*/, ''));
		await page.locator('button[data-row]').first().click();
		await button('Bearbeiten').click();
		await page.getByLabel('Titel', { exact: true }).fill('Hier geändert');
		await button('Speichern').click();
		await expect(
			page.getByRole('heading', { name: 'Hier geändert' })
		).toBeVisible();
		await openSettings();
		await button('Umziehen').click();
		await field('Ziel').selectOption('WireLock-Server');
		await expect(dialog().getByText(/Angemeldet als/)).toBeVisible();
		await inDialog('Umziehen').click();
		await expect(
			page.getByRole('heading', { name: /^Zwei Fassungen von/ })
		).toBeVisible();
		expect(await place()).toBe('local');
		await dialog()
			.getByRole('radio', { name: 'Hier geändert' })
			.check({ force: true });
		await inDialog('Auswahl übernehmen').click();
		await moved();
		expect(await place()).toBe('server');
		expect(await onServer()).toEqual({ entries: 4 });
		await page.goto(page.url().replace(/#.*/, ''));
		await expect(page.getByText('Hier geändert').first()).toBeVisible();
		await expect(
			page.getByText('Neu', { exact: true }).last()
		).toBeVisible();
	});
});
