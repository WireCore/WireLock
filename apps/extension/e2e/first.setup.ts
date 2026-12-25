// Only possible while the server is empty, so before all other tests. By
// keyboard only.
import { expect, test, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PASSWORD, launchExtension, openApp, readRecoveryKey } from './helpers';
import { ADMIN, LOGIN_PASSWORD, Line } from './server';

const focused = (page: Page, role: 'textbox' | 'button', name: string) =>
	expect(page.getByRole(role, { name, exact: true })).toBeFocused();
// Moves on until the element has the focus
async function tabTo(
	page: Page,
	role: 'radio' | 'button' | 'checkbox',
	name: string
) {
	const target = page.getByRole(role, { name });
	for (let i = 0; i < 12; i++) {
		if (await target.evaluate((el) => el === document.activeElement))
			return;
		await page.keyboard.press('Tab');
	}
	throw new Error(`Not reached: ${name}`);
}

test('makes the first account of a server, by keyboard', async () => {
	const line = await Line.open();
	const userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const { context, extensionId } = await launchExtension(
		userDataDir,
		'de-DE',
		true
	);
	try {
		const page = await openApp(context, extensionId);
		const { keyboard } = page;
		await expect(page.getByRole('radio')).toHaveCount(3);
		await tabTo(page, 'radio', 'Nur in diesem Browser');
		await keyboard.press('ArrowDown');
		await keyboard.press('ArrowDown');
		await expect(
			page.getByRole('radio', { name: 'WireLock-Server' })
		).toBeChecked();
		await tabTo(page, 'button', 'Weiter');
		await keyboard.press('Enter');

		await focused(page, 'textbox', 'Server-Adresse');
		await keyboard.type(line.origin);
		await keyboard.press('Enter');

		await expect(
			page.getByRole('heading', { name: 'Du bist die erste Person hier' })
		).toBeVisible();
		await focused(page, 'textbox', 'E-Mail');
		await keyboard.type(ADMIN);
		await keyboard.press('Tab');
		await keyboard.type(LOGIN_PASSWORD);
		await keyboard.press('Tab');
		// Past the button which shows the password
		await keyboard.press('Tab');
		await keyboard.type(LOGIN_PASSWORD);
		await keyboard.press('Enter');

		const master = page.getByLabel('Master-Passwort', { exact: true });
		await expect(master).toBeFocused();
		await keyboard.type(PASSWORD);
		await keyboard.press('Tab');
		await keyboard.press('Tab');
		await keyboard.type(PASSWORD);
		await keyboard.press('Enter');

		await readRecoveryKey(page);
		await tabTo(page, 'checkbox', 'Ich habe den Key');
		await keyboard.press('Space');
		await tabTo(page, 'button', 'WireLock öffnen');
		await keyboard.press('Enter');
		await expect(
			page.getByRole('button', { name: 'Sperren' })
		).toBeVisible();
	} finally {
		await context.close();
		await rm(userDataDir, { recursive: true, force: true });
		line.close();
	}
});
