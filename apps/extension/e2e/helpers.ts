import {
	chromium,
	type BrowserContext,
	type Page,
	type Worker,
} from '@playwright/test';
import { resolve } from 'node:path';

const extensionPath = resolve(import.meta.dirname, '../.output/chrome-mv3');

// Starts the built extension in the browser profile `userDataDir`, which keeps
// the vault across a restart.
export async function launchExtension(
	userDataDir: string
): Promise<{ context: BrowserContext; extensionId: string; worker: Worker }> {
	const context = await chromium.launchPersistentContext(userDataDir, {
		// The new headless mode; the old one cannot load extensions.
		channel: 'chromium',
		args: [
			`--disable-extensions-except=${extensionPath}`,
			`--load-extension=${extensionPath}`,
			// No network: bookmarks would otherwise fetch their favicons.
			'--host-resolver-rules=MAP * ~NOTFOUND',
		],
	});
	const worker =
		context.serviceWorkers()[0] ??
		(await context.waitForEvent('serviceworker'));
	const extensionId = new URL(worker.url()).host;
	return { context, extensionId, worker };
}

export async function openPopup(
	context: BrowserContext,
	extensionId: string
): Promise<Page> {
	const popup = await context.newPage();
	await popup.goto(`chrome-extension://${extensionId}/popup.html`);
	return popup;
}
