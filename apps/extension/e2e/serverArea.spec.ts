import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	createVault,
	launchExtension,
	openApp,
	openPopup,
	seed,
} from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

const LINK = 'wl1:item:link';

// Nothing in the interface leads there yet, and nothing is sent: only what the
// browser does with the copy, which the unit tests replace
test('works on the copy of a server and queues what changes', async () => {
	const userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const { context, extensionId } = await launchExtension(userDataDir);
	try {
		const page = await openApp(context, extensionId);
		await page.setViewportSize({ width: 1440, height: 900 });
		await createVault(page);
		await seed(page, [
			{
				id: 'link',
				type: 'bookmark',
				title: 'Synced',
				url: 'https://example.com/',
				parentId: null,
				createdAt: 1,
			},
		]);
		// As after a move there which is finished
		await page.evaluate(async () => {
			const all = Object.entries(await chrome.storage.local.get(null));
			const records = all.filter(([key]) => key.startsWith('wl1:'));
			await chrome.storage.local.set({
				...Object.fromEntries(
					records.flatMap(([key, record]) => [
						[`srv:${key}`, record],
						[`srv:rev:${key}`, 3],
					])
				),
				savingMethod: 'server',
			});
			await chrome.storage.local.remove(records.map(([key]) => key));
		});
		await page.reload();
		const popup = await openPopup(context, extensionId);
		const stored = () =>
			page.evaluate(async (key) => {
				const all = await chrome.storage.local.get<
					Record<string, object | null>
				>([`srv:${key}`, 'srv:pending']);
				const [record, pending] = [`srv:${key}`, 'srv:pending'].map(
					(name) => Object.entries(all).find(([k]) => k === name)?.[1]
				);
				return { record, pending };
			}, LINK);
		const synced = (await stored()).record;
		const row = page.locator('[data-row="link"]');
		// Nobody is signed in
		await popup
			.getByRole('button', { name: 'Ohne Abgleich weiter' })
			.click();
		await expect(popup.getByText('Synced', { exact: true })).toBeVisible();

		// To the trash, in both windows
		await row.click();
		await page
			.getByRole('complementary')
			.getByRole('button', { name: 'Löschen', exact: true })
			.click();
		await expect(popup.getByText('Synced', { exact: true })).toHaveCount(0);
		const pending = { [LINK]: { revision: 3, base: synced } };
		expect(await stored()).toMatchObject({
			record: { t: expect.any(Number) },
			pending,
		});

		// For good: the browser keeps the key without a value
		await page.goto(`chrome-extension://${extensionId}/app.html#trash`);
		await page
			.getByRole('button', { name: 'Synced endgültig löschen' })
			.click();
		await page
			.getByRole('alertdialog')
			.or(page.getByRole('dialog'))
			.getByRole('button', { name: 'Endgültig löschen', exact: true })
			.click();
		await expect(page.getByText('Der Papierkorb ist leer.')).toBeVisible();
		expect(await stored()).toEqual({ record: null, pending });
	} finally {
		await context.close();
		await rm(userDataDir, { recursive: true, force: true });
	}
});
