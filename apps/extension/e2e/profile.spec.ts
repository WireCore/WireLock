import {
	expect,
	test,
	type BrowserContext,
	type Locator,
	type Page,
} from '@playwright/test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVault, launchExtension, openApp, startSetup } from './helpers';
import { Line } from './server';

const CONTROL = 'MARKcontrol';

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;

test.beforeEach(async () => {
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	({ context, extensionId } = await launchExtension(
		userDataDir,
		'de-DE',
		true
	));
});
test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
});

// Which of the texts lie readable anywhere in the browser profile
async function onDisk(texts: string[]): Promise<string[]> {
	const found = new Set<string>();
	// eslint-disable-next-line security/detect-non-literal-fs-filename -- the directory of the test
	const entries = await readdir(userDataDir, {
		recursive: true,
		withFileTypes: true,
	});
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		// eslint-disable-next-line security/detect-non-literal-fs-filename -- in the directory of the test
		const data = await readFile(join(entry.parentPath, entry.name));
		for (const text of texts)
			// As bytes: with an encoding Node looks for UTF-16 only at even places
			if (
				data.includes(text) ||
				data.includes(Buffer.from(text, 'utf16le'))
			)
				found.add(text);
	}
	return [...found].sort();
}

const field = (root: Page | Locator, label: string) =>
	root.getByLabel(label, { exact: true });
const button = (page: Page, name: string) =>
	page.getByRole('button', { name, exact: true });

// Closes the browser once it has stored the fields of the page, and looks which of the
// texts it has kept. It stores them together, some time after the last change: a field of
// the test, filled last, which it does keep, shows that it has.
async function keptOf(page: Page, texts: string[]): Promise<string[]> {
	// Not from elsewhere: the profile holds the code of the extension too. Again if a
	// file goes away while it is read, here and below
	await expect(async () =>
		expect(await onDisk([CONTROL])).toEqual([])
	).toPass({ timeout: 15_000 });
	// Not typed: an open dialog would take the focus, and the text with it
	await page.evaluate((text) => {
		const control = document.createElement('textarea');
		document.body.append(control);
		control.value = text;
	}, CONTROL);
	await expect(async () =>
		expect(await onDisk([CONTROL])).toContain(CONTROL)
	).toPass({ timeout: 15_000 });
	await context.close();
	const kept = await onDisk([CONTROL, ...texts]);
	expect(kept).toContain(CONTROL);
	return kept.filter((text) => text !== CONTROL);
}

test('the browser keeps nothing of a typed bookmark', async () => {
	const page = await openApp(context, extensionId);
	await createVault(page);
	await button(page, 'Neu').click();
	const form = page.getByRole('dialog').locator('form');
	await field(form, 'Titel').fill('MARKtitle');
	await field(form, 'Adresse').fill('MARKaddress');
	await field(form, 'Notiz').fill('MARKcomment');
	await field(form, 'Tags').fill('MARKtagdone');
	await field(form, 'Tags').press('Enter');
	// A tag can be changed in its place
	await form.getByText('MARKtagdone').dblclick();
	await page.keyboard.type('MARKtagchanged');
	await field(form, 'Tags').fill('MARKtagopen');

	const typed = ['title', 'address', 'comment'].concat(
		...['tagdone', 'tagchanged', 'tagopen']
	);
	expect(
		await keptOf(
			page,
			typed.map((name) => `MARK${name}`)
		)
	).toEqual([]);
});

test('the browser keeps nothing of a typed note', async () => {
	const page = await openApp(context, extensionId);
	await createVault(page);
	await button(page, 'Neu').click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Art des Eintrags').getByText('Notiz').click();
	await field(dialog.locator('form'), 'Notiz').fill('MARKnote');
	expect(await keptOf(page, ['MARKnote'])).toEqual([]);
});

test('the browser keeps nothing of a search', async () => {
	const page = await openApp(context, extensionId);
	await createVault(page);
	await page.locator('[data-search]').click();
	await page.getByRole('dialog').getByRole('combobox').fill('MARKsearch');
	expect(await keptOf(page, ['MARKsearch'])).toEqual([]);
});

test('the browser keeps no login password, also while it is shown', async () => {
	const line = await Line.open();
	const page = await openApp(context, extensionId);
	await startSetup(page);
	await page
		.getByRole('radio', { name: 'Eigener Server' })
		.check({ force: true });
	await button(page, 'Weiter').click();
	await field(page, 'Server-Adresse').fill(line.origin);
	await button(page, 'Weiter').click();

	const password = field(page, 'Login-Passwort');
	await password.fill('MARKlogin');
	// What the password manager of the browser goes by
	await expect(password).toHaveAttribute('autocomplete', 'current-password');
	const toggle = page.locator('[data-part="visibility-trigger"]');
	await toggle.click();
	await expect(password).toHaveAttribute('type', 'text');
	await expect(password).toHaveAttribute('autocomplete', 'off');
	await toggle.click();
	await expect(password).toHaveAttribute('autocomplete', 'current-password');
	await toggle.click();
	expect(await keptOf(page, ['MARKlogin'])).toEqual([]);
	line.close();
});

for (const isShown of [false, true])
	test(`the browser keeps no master password, ${isShown ? 'shown' : 'hidden'}`, async () => {
		const page = await openApp(context, extensionId);
		await startSetup(page);
		await page
			.getByRole('radio', { name: 'Nur in diesem Browser' })
			.check({ force: true });
		await button(page, 'Weiter').click();
		const secret = field(page, 'Master-Passwort');
		await secret.fill('MARKmaster');
		await field(page, 'Wiederholen').fill('MARKrepeat');
		if (isShown)
			for (let n = 0; n < 2; n++)
				await button(page, 'Passwort anzeigen').first().click();
		await expect(secret).toHaveCSS(
			'-webkit-text-security',
			isShown ? 'none' : 'disc'
		);
		expect(await keptOf(page, ['MARKmaster', 'MARKrepeat'])).toEqual([]);
	});
