import {
	chromium,
	expect,
	type BrowserContext,
	type Page,
	type Worker,
} from '@playwright/test';
import { resolve } from 'node:path';

const extensionPath = resolve(import.meta.dirname, '../.output/chrome-mv3');

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

export const PASSWORD = 'correct horse battery';

// Starts the built extension in the browser profile `userDataDir`, which keeps
// the vault across a restart.
export async function launchExtension(
	userDataDir: string,
	locale: 'de-DE' | 'en-US' = 'de-DE'
): Promise<{ context: BrowserContext; extensionId: string; worker: Worker }> {
	const context = await chromium.launchPersistentContext(userDataDir, {
		// The new headless mode; the old one cannot load extensions.
		channel: 'chromium',
		locale,
		args: [
			`--disable-extensions-except=${extensionPath}`,
			`--load-extension=${extensionPath}`,
			`--lang=${locale}`,
			// No network: bookmarks would otherwise fetch their favicons.
			'--host-resolver-rules=MAP * ~NOTFOUND',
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

// The setup of the German full page up to the recovery key
export async function setUpVault(
	page: Page,
	method: 'local' | 'browsercloud' = 'local'
): Promise<string> {
	const location =
		method === 'local' ? 'Nur in diesem Browser' : 'Browsercloud';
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

// Writes entries as another page would, with the key of the session
export async function seed(
	page: Page,
	items: { id: string; [key: string]: unknown }[]
) {
	await page.evaluate(async (list) => {
		const session = await chrome.storage.session.get('session:vaultKey');
		const bytes = (b64: string) =>
			Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
		const key = await crypto.subtle.importKey(
			'raw',
			bytes(session['session:vaultKey'] as string),
			'AES-GCM',
			false,
			['encrypt']
		);
		const data: Record<string, unknown> = {};
		for (const item of list) {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const sealed = new Uint8Array(
				await crypto.subtle.encrypt(
					{ name: 'AES-GCM', iv },
					key,
					new TextEncoder().encode(JSON.stringify(item))
				)
			);
			data[`item:${item.id}`] = btoa(
				String.fromCharCode(...iv, ...sealed)
			);
		}
		await chrome.storage.local.set({
			...data,
			'items:index': list.map((i) => i.id),
		});
	}, items);
}
