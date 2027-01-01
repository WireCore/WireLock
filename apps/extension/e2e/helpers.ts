import {
	chromium,
	expect,
	type BrowserContext,
	type Page,
	type Worker,
} from '@playwright/test';
import { spawn } from 'node:child_process';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CLOUD_EXTENSION } from './cloud';
import {
	importUserKey,
	openItem,
	openVault,
	sealItem,
	type AccountRecord,
	type ItemContent,
	type ItemRecord,
	type VaultRecord,
} from '@wirelock/core';

const extensionPath = resolve(import.meta.dirname, '../.output/chrome-mv3');

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

export const PASSWORD = 'correct horse battery';

// What another device could have put into the browser cloud
export const OTHER_VAULT = {
	'wl1:account:other': { keyId: 1, publicKey: 'p' },
	'wl1:vault:other': { account: 'other', key: 'k', name: 'n' },
	'wl1:item:other': { v: 'other', k: 'k', d: 'd' },
};

// The built extension as after the browser has asked for the permission for the
// server, or for `all` sites: no test can answer that question
export async function withPermission(
	path: string,
	all = false
): Promise<string> {
	await cp(extensionPath, path, { recursive: true });
	const file = join(path, 'manifest.json');
	/* eslint-disable security/detect-non-literal-fs-filename -- in the directory of the test */
	const manifest = JSON.parse(await readFile(file, 'utf8')) as object;
	await writeFile(
		file,
		JSON.stringify({
			...manifest,
			host_permissions: [all ? 'http://*/*' : 'http://localhost/*'],
		})
	);
	/* eslint-enable security/detect-non-literal-fs-filename */
	return path;
}

// Starts the built extension in the browser profile `userDataDir`, which keeps
// the vault across a restart. `server`: it may reach the one of the tests, with
// `cloud` as the extension whose address the server with WireCloud knows. `pages`: the
// port to which every `*.example` leads, and which it may ask.
export async function launchExtension(
	userDataDir: string,
	locale: 'de-DE' | 'en-US' = 'de-DE',
	server: boolean | 'cloud' = false,
	pages?: number
): Promise<{ context: BrowserContext; extensionId: string; worker: Worker }> {
	const path =
		server === 'cloud'
			? CLOUD_EXTENSION
			: server
				? await withPermission(
						join(userDataDir, 'extension'),
						pages !== undefined
					)
				: extensionPath;
	const context = await chromium.launchPersistentContext(userDataDir, {
		// The new headless mode; the old one cannot load extensions.
		channel: 'chromium',
		locale,
		args: [
			`--disable-extensions-except=${path}`,
			`--load-extension=${path}`,
			`--lang=${locale}`,
			// No network: bookmarks would otherwise fetch their favicons.
			`--host-resolver-rules=${pages === undefined ? '' : `MAP *.example 127.0.0.1:${pages}, `}MAP * ~NOTFOUND${server ? ', EXCLUDE localhost' : ''}${server === 'cloud' ? ', EXCLUDE 127.0.0.1' : ''}`,
		],
	});
	context.on('page', failOnPageError);
	const worker =
		context.serviceWorkers()[0] ??
		(await context.waitForEvent('serviceworker'));
	const extensionId = new URL(worker.url()).host;
	return { context, extensionId, worker };
}

export function failOnPageError(page: Page): void {
	page.on('pageerror', (error) => {
		throw error;
	});
	page.on('console', (message) => {
		if (message.text().includes('Content Security Policy'))
			throw new Error(message.text());
	});
}

export async function openPopup(
	context: BrowserContext,
	extensionId: string
): Promise<Page> {
	const popup = await context.newPage();
	await popup.goto(`chrome-extension://${extensionId}/popup.html`);
	return popup;
}

export async function openApp(
	context: BrowserContext,
	extensionId: string,
	view?: string
): Promise<Page> {
	const page = await context.newPage();
	const hash = view ? `#${view}` : '';
	await page.goto(`chrome-extension://${extensionId}/app.html${hash}`);
	return page;
}

// The first question of the setup
export async function startSetup(
	page: Page,
	path: 'new' | 'existing' = 'new'
): Promise<void> {
	const name = path === 'new' ? 'Neu anfangen' : 'Ich nutze WireLock schon';
	await page.getByRole('radio', { name }).check({ force: true });
	await page.getByRole('button', { name: 'Weiter' }).click();
}

// The setup of the German full page up to the recovery key
export async function setUpVault(
	page: Page,
	method: 'local' | 'browsercloud' = 'local'
): Promise<string> {
	const location =
		method === 'local' ? 'Nur in diesem Browser' : 'Browsercloud';
	await startSetup(page);
	await page.getByRole('radio', { name: location }).check({ force: true });
	await page.getByRole('button', { name: 'Weiter' }).click();
	await page.getByLabel('Master-Passwort', { exact: true }).fill(PASSWORD);
	await page.getByLabel('Wiederholen', { exact: true }).fill(PASSWORD);
	await page.getByRole('button', { name: 'Weiter' }).click();
	return readRecoveryKey(page);
}

export async function readRecoveryKey(page: Page): Promise<string> {
	const groups = page
		.getByRole('group', { name: 'Recovery-Key' })
		.locator('span');
	await expect(groups).toHaveCount(8);
	return (await groups.allInnerTexts()).join('-');
}

export async function createVault(
	page: Page,
	method: 'local' | 'browsercloud' = 'local'
): Promise<void> {
	await setUpVault(page, method);
	await page
		.getByText('Ich habe den Key an einem sicheren Ort abgelegt.')
		.click();
	await page.getByRole('button', { name: 'WireLock öffnen' }).click();
	await expect(page.getByRole('button', { name: 'Sperren' })).toBeVisible();
}

// The ids of the stored vaults
export const vaultIds = (page: Page) =>
	page.evaluate(async () =>
		Object.keys(await chrome.storage.local.get(null))
			.filter((k) => k.startsWith('wl1:vault:'))
			.map((k) => k.slice('wl1:vault:'.length))
	);

// The vault `id`, else the first one, opened with the key of the session
async function openStored(page: Page, id?: string) {
	const [session, local] = await page.evaluate(() =>
		Promise.all([
			chrome.storage.session.get<Record<string, string>>(null),
			chrome.storage.local.get<Record<string, unknown>>(null),
		])
	);
	const stored = new Map(Object.entries(local));
	const { publicKey } = stored.get(
		`wl1:account:${session['session:accountId']}`
	) as AccountRecord;
	const userKey = await importUserKey(session['session:userKey'], publicKey);
	const vaultKey = id
		? `wl1:vault:${id}`
		: [...stored.keys()].find((k) => k.startsWith('wl1:vault:'))!;
	const vaultId = vaultKey.slice('wl1:vault:'.length);
	const { key } = await openVault(
		vaultId,
		stored.get(vaultKey) as VaultRecord,
		userKey
	);
	return { stored, vaultId, key };
}

// Waits until the pass over the keys of organisations for the last sync has ended. Until
// then its report can still replace one which a test writes. Not for a pass which has
// changed something: it syncs again, and just before that this can see an end too early.
export const passEnded = (page: Page) =>
	expect
		.poll(() =>
			page.evaluate(async () => {
				const { held, pending } = await navigator.locks.query();
				const names = [...held!, ...pending!].map(({ name }) => name);
				const { 'srv:orgReport': report, 'srv:status': status } =
					await chrome.storage.local.get<
						Record<string, { at?: number; syncedAt?: number }>
					>(['srv:orgReport', 'srv:status']);
				return (
					!names.includes('wirelock-orgs') &&
					!names.includes('wirelock-sync') &&
					!!report?.at &&
					report.at === status.syncedAt
				);
			})
		)
		.toBe(true);

// What the entries say, as stored
export async function contents(
	page: Page,
	vault?: string
): Promise<ItemContent[]> {
	const { stored, vaultId, key } = await openStored(page, vault);
	return Promise.all(
		[...stored]
			.filter(
				([k, record]) =>
					k.startsWith('wl1:item:') &&
					(record as ItemRecord).v === vaultId
			)
			.map(([k, record]) =>
				openItem(k.slice('wl1:item:'.length), record as ItemRecord, key)
			)
	);
}

// Without the empty live region which TagsInput adds to the page
export const alertOf = (page: Page) =>
	page.locator('[role="alert"]:not([data-live-announcer])');

// One which a live region has around it would be read out twice
export const nestedAlerts = (page: Page) =>
	page.locator('[role="status"] :is([role="alert"], [role="status"])');

// Writes entries as another page would, with the key of the session
export async function seed(
	page: Page,
	items: { id: string; [key: string]: unknown }[],
	vault?: string
) {
	const { vaultId, key } = await openStored(page, vault);
	const records = await Promise.all(
		items.map(async ({ id, ...content }) => [
			`wl1:item:${id}`,
			await sealItem(vaultId, key, id, content as unknown as ItemContent),
		])
	);
	await page.evaluate(
		(data) => chrome.storage.local.set(data),
		Object.fromEntries(records) as Record<string, unknown>
	);
}

// Once the next entry is written, every read waits for the returned function: what
// follows on a save is then under way as long as a test needs
export async function holdReading(page: Page): Promise<() => Promise<void>> {
	await page.evaluate(() => {
		const { local } = chrome.storage;
		const [get, set] = [local.get.bind(local), local.set.bind(local)];
		const held = Promise.withResolvers<void>();
		Object.assign(window, { release: held.resolve });
		local.set = async (data: Record<string, unknown>) => {
			await set(data);
			if (Object.keys(data).some((key) => key.startsWith('wl1:item:')))
				local.get = (async (keys: null) => {
					await held.promise;
					return get(keys);
				}) as unknown as typeof local.get;
		};
	});
	return () =>
		page.evaluate(() =>
			(window as unknown as { release(): void }).release()
		);
}

// `wirelock`, as somebody types it on a server
export function wirelock(args: string[], input = '') {
	const main = resolve(import.meta.dirname, '../../cli/src/main.ts');
	const child = spawn(process.execPath, [main, 'provision', ...args]);
	child.stdin.end(input);
	const said = { text: '' };
	for (const stream of [child.stdout, child.stderr])
		stream.on('data', (data: Buffer) => (said.text += data.toString()));
	const code = new Promise((done) => child.on('close', done));
	return { said, code };
}
