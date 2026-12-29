import {
	expect,
	test,
	type BrowserContext,
	type Locator,
	type Page,
} from '@playwright/test';
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	parseBackup,
	randomId,
	sealBackup,
	type BackupContent,
	type BackupItem,
} from '@wirelock/core';
import {
	PASSWORD,
	contents,
	createVault,
	launchExtension,
	openApp,
	openPopup,
	seed,
	vaultIds,
} from './helpers';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let page: Page;
let foreign: string[];

test.beforeEach(async () => {
	foreign = [];
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const extension = await launchExtension(userDataDir);
	context = extension.context;
	extensionId = extension.extensionId;
	context.on('request', (request) => {
		if (/^(https?|wss?):/.test(request.url())) foreign.push(request.url());
	});
	page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1440, height: 900 });
});

test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
	// Neither the file nor its icons load anything
	expect(foreign).toEqual([]);
});

const button = (name: string | RegExp, root: Page | Locator = page) =>
	root.getByRole('button', { name, exact: true });
const heading = (name: string | RegExp, root: Page | Locator = page) =>
	root.getByRole('heading', { name, exact: true });
const text = (value: string, root: Page | Locator = page) =>
	root.getByText(value, { exact: true });
const dialog = () => page.getByRole('dialog');
const alert = () => page.getByRole('alert');
const box = (name: string | RegExp) => dialog().getByRole('checkbox', { name });
const toast = (value: string) =>
	page.getByRole('status').filter({ hasText: value });
const rows = () =>
	page.getByRole('region', { name: 'Liste' }).locator('li button[data-row]');
// A number of the preview, by the text below it
const figure = (label: string) =>
	page
		.getByRole('region', { name: /^Vorschau/ })
		.locator('dl > div')
		.filter({ hasText: label })
		.locator('dd');

const bookmark = (id: string, url: string, more: object = {}) => ({
	id,
	type: 'bookmark',
	title: `Seite ${id}`,
	url,
	parentId: null,
	createdAt: 1,
	...more,
});

const openTransfer = () => button('Import und Export').click();
const choose = (name: string, content: string | Buffer) =>
	page.locator('input[type="file"]').setInputFiles({
		name,
		mimeType: name.endsWith('.html')
			? 'text/html'
			: name.endsWith('.json')
				? 'application/json'
				: 'text/csv',
		buffer: Buffer.from(content),
	});
const fixture = (name: string) =>
	// eslint-disable-next-line security/detect-non-literal-fs-filename -- a file of the tests
	readFile(
		resolve(import.meta.dirname, `../test/fixtures/${name}-bookmarks.html`)
	);
const file = (n: number) =>
	`<DL><p>${Array.from(
		{ length: n },
		(_, i) => `<DT><A HREF="https://${i}.example/">Nummer ${i}</A>`
	).join('\n')}</DL>`;

// A real drop: files made by a script are no files of the disk to the browser.
// `size`: of a file without content
async function drop(name: string, content: string, size = 0) {
	const path = join(userDataDir, name);
	// eslint-disable-next-line security/detect-non-literal-fs-filename -- a file of the tests
	await writeFile(path, content);
	// eslint-disable-next-line security/detect-non-literal-fs-filename -- a file of the tests
	if (size) await truncate(path, size);
	const area = text('HTML-Datei oder WireLock-Backup hierher ziehen');
	await area.scrollIntoViewIfNeeded();
	const { x, y } = (await area.boundingBox())!;
	const session = await context.newCDPSession(page);
	for (const type of ['dragEnter', 'dragOver', 'drop'] as const)
		await session.send('Input.dispatchDragEvent', {
			type,
			x: x + 1,
			y: y + 1,
			data: { items: [], files: [path], dragOperationsMask: 1 },
		});
	await session.detach();
}

const stored = () =>
	page.evaluate(async () => JSON.stringify(await chrome.storage.local.get()));

test('imports an HTML file after a preview', async () => {
	await createVault(page);
	await seed(page, [bookmark('a', 'http://www.example.com')]);
	await openTransfer();
	await expect(heading('Import und Export')).toBeVisible();
	await expect(page).toHaveURL(/#transfer$/);
	await expect(button('Datei auswählen')).toBeVisible();
	await expect(
		text('HTML-Datei oder WireLock-Backup hierher ziehen')
	).toBeVisible();
	const before = await stored();

	await choose('lesezeichen.html', await fixture('chrome'));
	await expect(heading('Vorschau: lesezeichen.html')).toBeFocused();
	await expect(text('5 gefunden')).toBeVisible();
	await expect(figure('neu')).toHaveText('3');
	await expect(figure('schon gespeichert, werden übersprungen')).toHaveText(
		'1'
	);
	await expect(figure('nicht übernehmbar')).toHaveText('1');
	await expect(figure('Ordner')).toHaveText('3');
	expect(await stored()).toBe(before);

	await button('3 Einträge importieren').click();
	await expect(heading('Alle Einträge')).toBeFocused();
	await expect(toast('3 Einträge importiert')).toBeVisible();
	await expect(rows()).toHaveCount(4);
	await expect(page).not.toHaveURL(/#/);

	// The file and its preview are gone, and nothing is imported twice
	await openTransfer();
	await expect(heading(/^Vorschau/)).toHaveCount(0);
	await choose('lesezeichen.html', await fixture('chrome'));
	await expect(figure('neu')).toHaveText('0');
	await expect(button('0 Einträge importieren')).toBeDisabled();
});

test('takes over notes, tags and dates of Firefox', async () => {
	await createVault(page);
	await openTransfer();
	await choose('firefox.html', await fixture('firefox'));
	await expect(text('4 gefunden')).toBeVisible();
	await expect(figure('nicht übernehmbar')).toHaveText('1');
	await button('3 Einträge importieren').click();
	await expect(rows()).toHaveCount(3);
	const all = await contents(page);
	const tags = all.filter((i) => i.type === 'tag');
	expect(tags.map((tag) => tag.name).sort()).toEqual(['Doku', 'Web Crypto']);
	expect(all).toContainEqual(
		expect.objectContaining({
			title: 'Menü',
			note: 'Erste Zeile\nzweite <Zeile>',
			createdAt: 1_700_000_100_000,
			tags: [expect.any(String), expect.any(String)],
		})
	);
});

test('reads what the browser repairs in a broken or deep file', async () => {
	await createVault(page);
	await openTransfer();
	// No tag is closed
	await choose(
		'broken.html',
		`<DL><p>
	<DT><H3>Offen
	<DL><p>
		<DT><A HREF="https://1.example/">Eins
		<DT><A HREF="https://2.example/">Zwei
		<DD>Notiz
		<DT><A HREF="https://3.example/">Drei
`
	);
	await expect(text('3 gefunden')).toBeVisible();
	await expect(figure('Ordner')).toHaveText('1');

	// Browsers nest elements only so deep
	const levels = 500;
	await choose(
		'deep.html',
		`<DL><p>${Array.from(
			{ length: levels },
			(_, i) =>
				`<DT><H3>Ebene ${i}</H3><DL><p><DT><A HREF="https://${i}.example/">${i}</A>`
		).join(
			''
		)}${'</DL><p>'.repeat(levels)}<DT><A HREF="https://last.example/">Oben</A></DL>`
	);
	await expect(text('501 gefunden')).toBeVisible();
	await expect(figure('Ordner')).toHaveText('500');
	await button('501 Einträge importieren').click();
	await expect(toast('501 Einträge importiert')).toBeVisible();
	const all = await contents(page);
	expect(
		all.find((i) => i.type === 'bookmark' && i.title === 'Oben')
	).toMatchObject({ parentId: null });
});

test('refuses files which are none of bookmarks', async () => {
	await createVault(page);
	await openTransfer();
	await choose('page.html', '<p><a href="https://example.com">x</a></p>');
	await expect(alert()).toContainText('keine Lesezeichen');
	await choose('data.csv', 'a,b');
	await expect(alert()).toContainText(
		'weder eine HTML-Datei noch ein WireLock-Backup'
	);
	await expect(heading(/^Vorschau/)).toHaveCount(0);

	// Before reading it
	await page.evaluate(() => {
		Blob.prototype.text = () => {
			throw new Error('read');
		};
	});
	await drop('big.html', '', 50 * 1024 * 1024 + 1);
	await expect(alert()).toContainText('größer als 50 MB');
});

test('takes a dropped file, and a new one instead of the last', async () => {
	await createVault(page);
	await openTransfer();
	await drop('one.html', file(2));
	await expect(heading('Vorschau: one.html')).toBeVisible();
	await expect(button('2 Einträge importieren')).toBeVisible();
	await drop('two.html', file(1));
	await expect(heading('Vorschau: two.html')).toBeVisible();
	await expect(button('1 Eintrag importieren')).toBeVisible();
});

test('imports into the chosen vault, and nothing twice', async () => {
	await createVault(page);
	const [first] = await vaultIds(page);
	await button('Neuer Tresor').click();
	await dialog().getByLabel('Name', { exact: true }).fill('Arbeit');
	await button('Tresor anlegen', dialog()).click();
	await expect(dialog()).toBeHidden();
	await openTransfer();
	await choose('two.html', file(2));
	await page.getByLabel('In Tresor').selectOption({ label: 'Arbeit' });

	// Another window saves one of them right before the click, too late for the
	// preview
	const key = 'wl1:item:meanwhile';
	const submit = button('2 Einträge importieren');
	await seed(page, [bookmark('meanwhile', 'https://1.example/')], first);
	await expect(button('1 Eintrag importieren')).toBeVisible();
	const record = await page.evaluate(async (key) => {
		const record =
			await chrome.storage.local.get<Record<string, object>>(key);
		await chrome.storage.local.remove(key);
		return record;
	}, key);
	await expect(submit).toBeVisible();
	await submit.evaluate((el, record) => {
		void chrome.storage.local.set(record);
		(el as HTMLButtonElement).click();
	}, record);

	await expect(toast('1 Eintrag importiert')).toBeVisible();
	await expect(rows()).toHaveCount(2);
	const vault = page.locator('[data-vault]').filter({ hasText: 'Arbeit' });
	await expect(vault).toContainText('1');
});

test('keeps the preview when there is no room', async () => {
	await createVault(page, 'browsercloud');
	await openTransfer();
	await choose('many.html', file(400));
	const before = await page.evaluate(async () =>
		JSON.stringify(await chrome.storage.sync.get())
	);
	await button('400 Einträge importieren').click();
	await expect(alert()).toContainText('Kein Platz mehr in der Browsercloud');
	await expect(button('400 Einträge importieren')).toBeEnabled();
	expect(
		await page.evaluate(async () =>
			JSON.stringify(await chrome.storage.sync.get())
		)
	).toBe(before);
});

test('says when this device has no room', async () => {
	await createVault(page);
	await openTransfer();
	await choose('two.html', file(2));
	await page.evaluate(() => {
		chrome.storage.local.set = () =>
			Promise.reject(new Error('Resource::kQuotaBytes quota exceeded'));
	});
	await button('2 Einträge importieren').click();
	await expect(alert()).toContainText(
		'Kein Platz mehr im Speicher dieses Browsers'
	);
	await expect(button('2 Einträge importieren')).toBeEnabled();
});

// Every write waits until `letWrite`
const holdWrites = () =>
	page.evaluate(() => {
		const set = chrome.storage.local.set.bind(chrome.storage.local);
		const slow = window as unknown as { go: () => void; writes: number };
		slow.writes = 0;
		const wait = new Promise<void>((done) => (slow.go = done));
		chrome.storage.local.set = async (data: object) => {
			slow.writes++;
			await wait;
			await set(data);
		};
	});
const letWrite = () =>
	page.evaluate(() => (window as unknown as { go: () => void }).go());

test('writes once, however often the button is pressed', async () => {
	await createVault(page);
	await openTransfer();
	await choose('two.html', file(2));
	await holdWrites();
	const submit = button('2 Einträge importieren');
	await submit.click();
	await expect(submit).toHaveAttribute('aria-busy', 'true');
	await submit.click({ force: true });
	await expect(button('Aus diesem Browser übernehmen')).toBeDisabled();
	await expect(button('Datei auswählen')).toBeDisabled();
	// Nor does another view take over meanwhile
	await button('Einstellungen').click();
	await expect(heading('Import und Export')).toBeVisible();
	await letWrite();
	await expect(toast('2 Einträge importiert')).toBeVisible();
	await expect(rows()).toHaveCount(2);
	expect(
		await page.evaluate(
			() => (window as unknown as { writes: number }).writes
		)
	).toBe(1);
});

test('blocks search, tags and the address while it writes', async () => {
	await createVault(page);
	await seed(page, [
		{
			id: 't',
			type: 'tag',
			name: 'Arbeit',
			color: 'red',
			parentId: null,
			createdAt: 1,
		},
		bookmark('a', 'https://a.example/', { tags: ['t'] }),
	]);
	await openTransfer();
	await choose('two.html', file(2));
	await holdWrites();
	await button('2 Einträge importieren').click();
	const search = page.getByRole('searchbox', { name: 'Suchen' });
	const tag = page
		.getByRole('group', { name: 'Nach Tags filtern, mehrere möglich' })
		.getByRole('button', { name: 'Arbeit' });
	await search.click({ force: true });
	await page.keyboard.type('Seite');
	await tag.click({ force: true });
	await page.evaluate(() => (location.hash = '#settings'));
	await expect(heading('Import und Export')).toBeVisible();
	await expect(search).toBeDisabled();
	await expect(search).toHaveValue('');
	await expect(tag).toBeDisabled();
	await expect(page).toHaveURL(/#transfer$/);

	await letWrite();
	await expect(toast('2 Einträge importiert')).toBeVisible();
	await expect(rows()).toHaveCount(3);
	await expect(heading('Alle Einträge')).toBeFocused();
	await expect(search).toBeEnabled();
	await expect(tag).toBeEnabled();
	await button('Einstellungen').click();
	await expect(heading('Einstellungen')).toBeVisible();
});

test('works again after locking while it writes', async () => {
	await createVault(page);
	await openTransfer();
	await choose('two.html', file(2));
	await holdWrites();
	await button('2 Einträge importieren').click();
	await button('Sperren').click();
	await expect(heading('WireLock ist gesperrt')).toBeVisible();
	await letWrite();
	await page.getByLabel('Master-Passwort', { exact: true }).fill(PASSWORD);
	await button('Entsperren').click();
	await expect(heading('Import und Export')).toBeVisible();
	await expect(page.getByRole('searchbox', { name: 'Suchen' })).toBeEnabled();
	await button('Einstellungen').click();
	await expect(heading('Einstellungen')).toBeVisible();
	await button(/^Alle Einträge/).click();
	await expect(rows()).toHaveCount(2);
});

// Playwright cannot answer the question of the browser
const TREE = [
	{
		id: '0',
		title: '',
		children: [
			{
				id: '1',
				title: 'Lesezeichenleiste',
				children: [
					{ id: '2', title: 'Lose', url: 'https://loose.example/' },
					{
						id: '3',
						title: 'Arbeit',
						dateAdded: 1_600_000_000_000,
						children: [
							{
								id: '4',
								title: 'Wiki',
								url: 'https://wiki.example/',
								dateAdded: 1_600_000_000_123,
							},
							{
								id: '5',
								title: 'Tief',
								children: [
									{
										id: '6',
										title: 'Unten',
										url: 'https://deep.example/',
									},
								],
							},
						],
					},
					{
						id: '7',
						title: 'Lesen',
						children: [
							{
								id: '8',
								title: 'Blog',
								url: 'https://blog.example/',
							},
						],
					},
					{ id: '9', type: 'separator', title: '', url: 'data:' },
					{ id: '10', title: 'Neueste', url: 'place:sort=8' },
				],
			},
			{
				id: '11',
				title: 'Weitere Lesezeichen',
				children: [
					{ id: '12', title: 'Da', url: 'https://known.example/' },
				],
			},
			{ id: '13', title: 'Mobile Lesezeichen', children: [] },
		],
	},
];

// `log`: what the page asked of the browser, in order
async function fakeBookmarks(granted = true, broken = false) {
	await page.evaluate(
		([tree, granted, broken]) => {
			const log: string[] = [];
			Object.assign(window, { log });
			const bookmarks = {
				getTree: async () => {
					log.push('getTree');
					if (broken) throw new Error('broken');
					return tree;
				},
			};
			Object.assign(chrome.permissions, {
				request: async ({ permissions }: { permissions: string[] }) => {
					log.push(`request ${permissions.join()}`);
					if (granted)
						for (const api of [
							chrome,
							Reflect.get(window, 'browser'),
						])
							if (api)
								Object.defineProperty(api, 'bookmarks', {
									value: bookmarks,
									configurable: true,
								});
					return granted;
				},
				remove: async ({ permissions }: { permissions: string[] }) => {
					log.push(`remove ${permissions.join()}`);
					return true;
				},
			});
		},
		[TREE, granted, broken] as const
	);
}
const log = () =>
	page.evaluate(() => (window as unknown as { log: string[] }).log);
const USED = ['request bookmarks', 'getTree', 'remove bookmarks'];

test('imports chosen folders of the browser', async () => {
	await createVault(page);
	await seed(page, [bookmark('a', 'https://known.example')]);
	await openTransfer();
	await fakeBookmarks();
	// The browser asks only during the click itself
	expect(
		await button('Aus diesem Browser übernehmen').evaluate((el) => {
			(el as HTMLButtonElement).click();
			return (window as unknown as { log: string[] }).log.length;
		})
	).toBe(1);

	await expect(heading('Was soll übernommen werden?')).toBeVisible();
	await expect.poll(log).toEqual(USED);
	const bar = box(/^Lesezeichenleiste/);
	await expect(dialog().getByRole('checkbox')).toHaveCount(4);
	await expect(box('Lesezeichenleiste 4')).toBeChecked();
	await expect(box('Arbeit 2')).toBeChecked();
	await expect(box('Lesen 1')).toBeChecked();
	await expect(box('Weitere Lesezeichen 1')).toBeChecked();
	await expect(button('4 übernehmen')).toBeEnabled();
	await expect(dialog()).toContainText(
		'1 davon ist schon gespeichert und wird übersprungen. Die Lesezeichen im Browser bleiben, wie sie sind.'
	);

	// By keyboard: one folder off, all off, all on
	await box('Arbeit 2').press('Space');
	await expect(box('Arbeit 2')).not.toBeChecked();
	await expect(bar).toBeChecked({ indeterminate: true });
	await expect(button('2 übernehmen')).toBeEnabled();
	await bar.press('Space');
	await expect(bar).toBeChecked();
	await expect(box('Arbeit 2')).toBeChecked();
	await bar.press('Space');
	await expect(box('Arbeit 2')).not.toBeChecked();
	await expect(box('Lesen 1')).not.toBeChecked();
	await expect(button('0 übernehmen')).toBeDisabled();

	await box('Arbeit 2').press('Space');
	await button('2 übernehmen').press('Enter');
	await expect(dialog()).toHaveCount(0);
	await expect(toast('2 Einträge importiert')).toBeVisible();
	await expect(heading('Alle Einträge')).toBeFocused();
	const all = await contents(page);
	const names = all.flatMap((i) => (i.type === 'folder' ? [i.name] : []));
	expect(names.sort()).toEqual(['Arbeit', 'Lesezeichenleiste', 'Tief']);
	expect(all).toContainEqual(
		expect.objectContaining({
			title: 'Wiki',
			createdAt: 1_600_000_000_123,
		})
	);
	expect(await log()).toEqual(USED);
});

test('gives the permission back whatever happens', async () => {
	await createVault(page);
	await openTransfer();
	const take = button('Aus diesem Browser übernehmen');
	const before = await stored();

	for (const close of ['Abbrechen', 'Schließen']) {
		await fakeBookmarks();
		await take.click();
		await button(close, dialog()).click();
		await expect(dialog()).toHaveCount(0);
		await expect(take).toBeFocused();
		expect(await log()).toEqual(USED);
	}

	await fakeBookmarks(true, true);
	await take.click();
	await expect(alert()).toContainText('ließen sich nicht lesen');
	expect(await log()).toEqual(USED);

	await fakeBookmarks(false);
	await take.click();
	await expect(alert()).toContainText('Ohne deine Erlaubnis');
	await expect(dialog()).toHaveCount(0);
	expect(await log()).toEqual(['request bookmarks']);
	expect(await stored()).toBe(before);

	await fakeBookmarks();
	await take.click();
	await expect(dialog()).toBeVisible();
	await page.evaluate(() => chrome.storage.session.clear());
	await expect(heading('WireLock ist gesperrt')).toBeVisible();
	await expect(dialog()).toHaveCount(0);
	expect(await log()).toEqual(USED);
});

test('gives the permission back when locked during the question', async () => {
	await createVault(page);
	await openTransfer();
	await fakeBookmarks();
	await page.evaluate(() => {
		const request = chrome.permissions.request.bind(chrome.permissions);
		const wait = new Promise<void>((done) =>
			Object.assign(window, { answer: done })
		);
		chrome.permissions.request = async (
			what: Parameters<typeof request>[0]
		) => {
			await wait;
			return request(what);
		};
	});
	await button('Aus diesem Browser übernehmen').click();
	await page.evaluate(() => chrome.storage.session.clear());
	await expect(heading('WireLock ist gesperrt')).toBeVisible();
	await page.evaluate(() =>
		(window as unknown as { answer: () => void }).answer()
	);
	await expect
		.poll(async () => (await log()).at(-1))
		.toBe('remove bookmarks');
	await expect(dialog()).toHaveCount(0);
});

test('gives the permission back when the way to the import is not taken', async () => {
	await createVault(page);
	await seed(page, [bookmark('a', 'https://a.example/')]);
	await rows().click();
	await button('Bearbeiten').click();
	await page.getByLabel('Titel', { exact: true }).fill('Geändert');
	// Another window deletes it: the list is empty beside the open input
	await page.evaluate(() => chrome.storage.local.remove('wl1:item:a'));
	await fakeBookmarks();
	await button('Aus dem Browser holen').click();
	await button('Weiter bearbeiten').click();
	await expect(heading('Import und Export')).toHaveCount(0);
	await expect(page.getByLabel('Titel', { exact: true })).toHaveValue(
		'Geändert'
	);
	await expect
		.poll(async () => (await log()).at(-1))
		.toBe('remove bookmarks');
});

test('drops the preview when locked or left', async () => {
	await createVault(page);
	await openTransfer();
	await choose('two.html', file(2));
	await expect(heading('Vorschau: two.html')).toBeVisible();
	await button('Einstellungen').click();
	await openTransfer();
	await expect(heading(/^Vorschau/)).toHaveCount(0);
	await choose('two.html', file(2));
	await expect(heading('Vorschau: two.html')).toBeVisible();
	await button('Sperren').click();
	await page.getByLabel('Master-Passwort', { exact: true }).fill(PASSWORD);
	await button('Entsperren').click();
	await expect(heading('Import und Export')).toBeVisible();
	await expect(heading(/^Vorschau/)).toHaveCount(0);
});

test('offers the bookmarks of the browser in an empty vault', async () => {
	await createVault(page);
	await expect(
		text(
			'Hol deine Lesezeichen aus dem Browser oder leg den ersten Eintrag selbst an.'
		)
	).toBeVisible();
	const popup = await openPopup(context, extensionId);
	await button('Aus dem Browser holen', popup).click();
	await expect(heading('Import und Export')).toBeVisible();

	await button(/^Alle Einträge/).click();
	await fakeBookmarks();
	await button('Aus dem Browser holen').click();
	await expect(heading('Was soll übernommen werden?')).toBeVisible();
	await button('5 übernehmen').click();
	await expect(rows()).toHaveCount(5);
	// Coming back later does not ask again
	await openTransfer();
	await expect(heading('Import und Export')).toBeVisible();
	await expect(dialog()).toHaveCount(0);
});

test('exports bookmarks unencrypted after the password', async () => {
	await createVault(page);
	const messages: string[] = [];
	page.on('console', (message) => messages.push(message.text()));
	await seed(page, [
		{
			id: 't',
			type: 'tag',
			name: 'Berlin, Mitte',
			color: 'red',
			parentId: null,
			createdAt: 1,
		},
		{
			id: 'f',
			type: 'folder',
			name: 'Ordner',
			parentId: null,
			createdAt: 1,
		},
		bookmark('a', 'https://a.example/', {
			title: 'Müller & <Co>',
			parentId: 'f',
			note: 'Eins\nzwei',
			tags: ['t'],
			createdAt: 1_600_000_000_000,
		}),
		bookmark('s', 'javascript:alert(1)', { title: 'Skript' }),
		{
			id: 'n',
			type: 'note',
			content: 'Eigene Notiz',
			parentId: null,
			createdAt: 1,
		},
	]);
	// One in the trash and one which does not open
	await seed(page, [
		bookmark('gone', 'https://trash.example/'),
		bookmark('broken', 'https://broken.example/'),
	]);
	await page.evaluate(async () => {
		type Stored = Record<string, object>;
		const keys = ['wl1:item:gone', 'wl1:item:broken'];
		const all = await chrome.storage.local.get<Stored>(keys);
		const [gone, broken] = keys.map(
			(key) => Object.entries(all).find(([k]) => k === key)![1]
		);
		await chrome.storage.local.set({
			'wl1:item:gone': { ...gone, t: Date.now() },
			'wl1:item:broken': { ...broken, d: 'broken' },
		});
	});
	await openTransfer();
	await page.evaluate(() => {
		const urls: string[] = [];
		Object.assign(window, { urls });
		const create = URL.createObjectURL.bind(URL);
		const revoke = URL.revokeObjectURL.bind(URL);
		URL.createObjectURL = (blob: Blob) => {
			const url = create(blob);
			urls.push(url);
			return url;
		};
		URL.revokeObjectURL = (url: string) => {
			urls.splice(urls.indexOf(url), 1);
			revoke(url);
		};
	});
	const urls = () =>
		page.evaluate(() => (window as unknown as { urls: string[] }).urls);

	await button('Unverschlüsselt exportieren').click();
	await expect(heading('Unverschlüsselt exportieren?')).toBeVisible();
	await expect(dialog()).toContainText('Die Datei ist nicht geschützt');
	await expect(dialog()).toContainText(
		'1 Notiz fehlt in dieser Datei. Sie steht nur im verschlüsselten Backup.'
	);
	await expect(dialog()).toContainText(
		'1 unlesbarer Eintrag fehlt in dieser Datei.'
	);
	await expect(dialog()).toContainText(
		'1 Lesezeichen fehlt in dieser Datei, weil WireLock seine Adresse nicht öffnet.'
	);
	const password = dialog().getByLabel('Zur Bestätigung: Master-Passwort');
	await expect(password).toBeFocused();
	await expect(button('HTML-Datei speichern')).toBeDisabled();
	await password.fill('wrong password');
	await password.press('Enter');
	await expect(dialog()).toContainText('Das Master-Passwort stimmt nicht.');
	expect(await urls()).toEqual([]);
	const before = await stored();

	const [download] = await Promise.all([
		page.waitForEvent('download'),
		password.fill(PASSWORD).then(() => password.press('Enter')),
	]);
	expect(download.suggestedFilename()).toMatch(
		/^wirelock-lesezeichen-\d{4}-\d\d-\d\d\.html$/
	);
	// eslint-disable-next-line security/detect-non-literal-fs-filename -- the path of the download
	const html = await readFile(await download.path(), 'utf8');
	expect(html).toContain('<H3 ADD_DATE="0">Ordner</H3>');
	expect(html).toContain('Müller &amp; &lt;Co&gt;</A>\n<DD>Eins\nzwei');
	expect(html).toContain('TAGS="Berlin Mitte"');
	for (const missing of [
		'Eigene Notiz',
		'trash.example',
		'broken.example',
		'Skript',
	])
		expect(html).not.toContain(missing);
	await expect(dialog()).toHaveCount(0);
	await expect(button('Unverschlüsselt exportieren')).toBeFocused();
	await expect.poll(urls).toEqual([]);
	expect(await stored()).toBe(before);
	expect(messages.join()).not.toContain('Müller');

	// Our own file adds nothing here
	await choose('again.html', html);
	await expect(text('1 gefunden')).toBeVisible();
	await expect(figure('neu')).toHaveText('0');
	await expect(figure('Ordner')).toHaveText('0');
});

test('builds no file when locked during the password check', async () => {
	await createVault(page);
	await seed(page, [bookmark('a', 'https://a.example/')]);
	await openTransfer();
	// The password is derived; opening the account with it waits
	await page.evaluate(() => {
		const state = Object.assign(window, {
			built: 0,
			checking: false,
			go: () => {},
		});
		URL.createObjectURL = () => {
			state.built++;
			return '';
		};
		const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
		const wait = new Promise<void>((done) => (state.go = done));
		crypto.subtle.decrypt = async (...args) => {
			state.checking = true;
			await wait;
			return decrypt(...args);
		};
	});
	await button('Unverschlüsselt exportieren').click();
	await dialog()
		.getByLabel('Zur Bestätigung: Master-Passwort')
		.fill(PASSWORD);
	await button('HTML-Datei speichern').click();
	await page.waitForFunction(
		() => (window as unknown as { checking: boolean }).checking
	);
	await page.evaluate(() => chrome.storage.session.clear());
	await expect(heading('WireLock ist gesperrt')).toBeVisible();
	// The check holds this lock until its end; what follows it needs no other
	await page.evaluate(() => {
		(window as unknown as { go: () => void }).go();
		return navigator.locks.request(
			'wirelock-vault',
			() => new Promise((done) => setTimeout(done))
		);
	});
	expect(
		await page.evaluate(
			() => (window as unknown as { built: number }).built
		)
	).toBe(0);
});

test('builds no file when locked and unlocked during the password check', async () => {
	await createVault(page);
	await seed(page, [bookmark('a', 'https://a.example/')]);
	await openTransfer();
	await button('Unverschlüsselt exportieren').click();
	await dialog()
		.getByLabel('Zur Bestätigung: Master-Passwort')
		.fill(PASSWORD);
	// The password is right; reading the entries for the file waits
	await page.evaluate(() => {
		const state = Object.assign(window, {
			built: 0,
			reading: false,
			go: () => {},
		});
		URL.createObjectURL = () => {
			state.built++;
			return '';
		};
		const { local } = chrome.storage;
		const get = local.get.bind(local);
		const wait = new Promise<void>((done) => (state.go = done));
		local.get = (async (keys: null) => {
			const data = await get(keys);
			if (keys === null && !state.reading) {
				state.reading = true;
				await wait;
			}
			return data;
		}) as typeof local.get;
	});
	await button('HTML-Datei speichern').click();
	await page.waitForFunction(
		() => (window as unknown as { reading: boolean }).reading
	);
	await page.evaluate(() => chrome.storage.session.clear());
	await expect(heading('WireLock ist gesperrt')).toBeVisible();
	await page.getByLabel('Master-Passwort', { exact: true }).fill(PASSWORD);
	await button('Entsperren').click();
	await expect(heading('Import und Export')).toBeVisible();
	await letWrite();
	await page.waitForTimeout(500);
	expect(
		await page.evaluate(
			() => (window as unknown as { built: number }).built
		)
	).toBe(0);
});

const BACKUP_PASSWORD = 'staple battery';
const restoring = () => heading('Backup einspielen');
const backupPassword = () =>
	dialog().getByLabel('Passwort des Backups', { exact: true });
const note = (id: string, more: object = {}, t?: number) =>
	({
		id,
		content: {
			type: 'note',
			content: `Notiz ${id}`,
			parentId: null,
			createdAt: 1,
			...more,
		},
		t,
	}) as BackupItem;

// A backup made elsewhere, with one vault of the name the setup gives
async function backupOf(
	items: BackupItem[],
	createdAt = Date.UTC(2026, 11, 24, 12)
) {
	const content: BackupContent = {
		vaults: [{ id: randomId(), name: 'Privat', items }],
	};
	return JSON.stringify(
		await sealBackup(BACKUP_PASSWORD, content, createdAt)
	);
}
async function chooseBackup(file: string, name = 'backup.json') {
	await choose(name, file);
	await expect(restoring()).toBeVisible();
}

test('brings everything back from a backup after a reset', async () => {
	await createVault(page);
	const messages: string[] = [];
	page.on('console', (message) => messages.push(message.text()));
	const [F, B, T, N, GONE] = Array.from({ length: 5 }, () => randomId());
	const [first] = await vaultIds(page);
	await button('Neuer Tresor').click();
	await dialog().getByLabel('Name', { exact: true }).fill('Geheimprojekt');
	await button('Tresor anlegen', dialog()).click();
	await expect(dialog()).toBeHidden();
	const second = (await vaultIds(page)).find((id) => id !== first)!;
	await seed(
		page,
		[
			{
				id: T,
				type: 'tag',
				name: 'Doku',
				color: 'red',
				parentId: null,
				createdAt: 1,
			},
			{
				id: F,
				type: 'folder',
				name: 'Server',
				parentId: null,
				createdAt: 1,
			},
			bookmark(B, 'https://wiki.example/', {
				title: 'Wiki',
				parentId: F,
				tags: [T],
			}),
			bookmark(GONE, 'https://gone.example/', { title: 'Gelöschtes' }),
		],
		first
	);
	await seed(
		page,
		[{ id: N, ...note(N, { content: 'Idee' }).content }],
		second
	);
	const trashed = Date.now() - 60_000;
	await page.evaluate(
		async ([key, t]) => {
			const { [key]: record } =
				await chrome.storage.local.get<Record<string, object>>(key);
			await chrome.storage.local.set({ [key]: { ...record, t } });
		},
		[`wl1:item:${GONE}`, trashed] as const
	);
	const before = await contents(page, first);

	await openTransfer();
	await expect(text('Verschlüsseltes Backup')).toBeVisible();
	await button('Backup erstellen').click();
	await expect(heading('Verschlüsseltes Backup erstellen')).toBeVisible();
	await expect(dialog()).toContainText(
		'Ohne dieses Passwort lässt sich das Backup nicht öffnen.'
	);
	await expect(dialog()).not.toContainText('nicht lesen');
	const password = dialog().getByLabel('Passwort für das Backup', {
		exact: true,
	});
	const repeat = dialog().getByLabel('Wiederholen', { exact: true });
	const save = button('Backup speichern');
	await expect(password).toBeFocused();
	await password.fill('1234567');
	await repeat.fill('1234567');
	await expect(save).toBeDisabled();
	await password.fill(BACKUP_PASSWORD);
	await expect(dialog()).toContainText('Die Eingaben unterscheiden sich.');
	await expect(save).toBeDisabled();
	const all = await stored();
	const [download] = await Promise.all([
		page.waitForEvent('download'),
		repeat.fill(BACKUP_PASSWORD).then(() => repeat.press('Enter')),
	]);
	expect(download.suggestedFilename()).toMatch(
		/^wirelock-backup-\d{4}-\d\d-\d\d\.json$/
	);
	await expect(dialog()).toHaveCount(0);
	await expect(button('Backup erstellen')).toBeFocused();
	expect(await stored()).toBe(all);
	// eslint-disable-next-line security/detect-non-literal-fs-filename -- the path of the download
	const file = await readFile(await download.path(), 'utf8');
	parseBackup(file);
	for (const secret of [
		'Wiki',
		'example',
		'Privat',
		'Geheimprojekt',
		'Doku',
		'Server',
		'Idee',
		F,
		first,
		BACKUP_PASSWORD,
	])
		expect(file).not.toContain(secret);

	await button('Einstellungen').click();
	await button('Zurücksetzen').click();
	await page
		.getByLabel('Tippe zur Bestätigung: zurücksetzen')
		.fill('zurücksetzen');
	await button('Endgültig zurücksetzen').click();
	await createVault(page);

	await openTransfer();
	await chooseBackup(file, download.suggestedFilename());
	await expect(dialog()).toContainText(download.suggestedFilename());
	await expect(dialog()).toContainText(
		`erstellt am ${new Intl.DateTimeFormat('de', { dateStyle: 'long' }).format(new Date())}`
	);
	await expect(backupPassword()).toBeFocused();
	await expect(button('Einspielen')).toBeDisabled();
	await backupPassword().fill(BACKUP_PASSWORD);
	await backupPassword().press('Enter');
	await expect(toast('Backup eingespielt')).toContainText('3 hinzugefügt.');
	await expect(heading('Alle Einträge')).toBeFocused();
	await expect(dialog()).toHaveCount(0);
	await expect(rows()).toHaveCount(2);

	const vaults = await vaultIds(page);
	expect(vaults).toContain(second);
	expect(vaults).toHaveLength(2);
	const sort = (items: object[]) =>
		items.map((i) => JSON.stringify(Object.entries(i).sort())).sort();
	const own = vaults.find((id) => id !== second);
	expect(sort(await contents(page, own))).toEqual(sort(before));
	expect(await contents(page, second)).toEqual([
		expect.objectContaining({ content: 'Idee' }),
	]);
	expect(
		await page.evaluate(async (key) => {
			const found =
				await chrome.storage.local.get<Record<string, { t: number }>>(
					key
				);
			return Object.values(found)[0].t;
		}, `wl1:item:${GONE}`)
	).toBe(trashed);
	await expect(
		page
			.getByRole('group', { name: 'Nach Tags filtern, mehrere möglich' })
			.getByRole('button', { name: 'Doku' })
	).toBeVisible();
	await button(/^Papierkorb/).click();
	await expect(page.getByRole('main')).toContainText('Gelöschtes');
	for (const secret of ['Wiki', 'Doku', BACKUP_PASSWORD])
		expect(messages.join()).not.toContain(secret);
});

test('restores nothing with a wrong password or a changed file', async () => {
	await createVault(page);
	await openTransfer();
	const before = await stored();
	const backup = await backupOf([note(randomId())]);
	await chooseBackup(backup);
	await expect(dialog()).toContainText('erstellt am 24. Dezember 2026');
	await backupPassword().fill('wrong password');
	await backupPassword().press('Enter');
	await expect(dialog()).toContainText('Das Passwort stimmt nicht');
	await expect(backupPassword()).toBeFocused();
	await expect(backupPassword()).toHaveValue('wrong password');
	await expect(dialog()).not.toContainText('Notiz');
	await button('Abbrechen', dialog()).click();
	await expect(dialog()).toHaveCount(0);

	const parsed = parseBackup(backup);
	for (const changed of [
		{ ...parsed, createdAt: parsed.createdAt + 1 },
		{ ...parsed, data: parsed.data.slice(0, -5) },
	]) {
		await chooseBackup(JSON.stringify(changed));
		// The last password is gone
		await expect(backupPassword()).toHaveValue('');
		await backupPassword().fill(BACKUP_PASSWORD);
		await button('Einspielen').click();
		await expect(dialog()).toContainText('die Datei wurde verändert');
		await button('Schließen', dialog()).click();
	}
	// The password is right, the content is none
	await chooseBackup(
		JSON.stringify(
			await sealBackup(BACKUP_PASSWORD, { vaults: 5 } as never)
		)
	);
	await backupPassword().fill(BACKUP_PASSWORD);
	await button('Einspielen').click();
	await expect(alert()).toContainText(
		'Der Inhalt des Backups ist beschädigt'
	);
	await button('Schließen', dialog()).click();

	for (const other of [
		'{',
		'{}',
		JSON.stringify({ ...parsed, version: 2 }),
		JSON.stringify({ ...parsed, kdf: { m: 4_194_304, t: 3, p: 1 } }),
	]) {
		await choose('other.json', other);
		await expect(alert()).toContainText('kein WireLock-Backup');
		await expect(dialog()).toHaveCount(0);
		// The message goes with the next file
		await choose('two.html', file(2));
		await expect(heading('Vorschau: two.html')).toBeVisible();
	}
	expect(await stored()).toBe(before);
});

test('asks what happens to duplicates, and says if nothing changes', async () => {
	await createVault(page);
	const [mine, other] = [randomId(), randomId()];
	await seed(page, [
		bookmark(mine, 'https://a.example/', { title: 'Meine' }),
	]);
	await openTransfer();
	const link = (id: string, title: string, url: string) =>
		({
			id,
			content: {
				type: 'bookmark',
				title,
				url,
				parentId: null,
				createdAt: 1,
			},
		}) as BackupItem;
	const file = await backupOf([
		link(mine, 'Gesicherte', 'https://a.example/'),
	]);
	const before = await stored();
	// Also by dropping it, whatever its name is
	await drop('renamed.html', file);
	await expect(restoring()).toBeVisible();
	const select = dialog().getByLabel('Bei doppelten Einträgen');
	await expect(select.locator('option')).toHaveText([
		'Vorhandene behalten',
		'Beide behalten',
		'Durch das Backup ersetzen',
	]);
	await backupPassword().fill(BACKUP_PASSWORD);
	await button('Einspielen').click();
	await expect(
		dialog()
			.getByRole('status')
			.filter({ hasText: 'Dieses Backup ändert hier nichts.' })
	).toBeVisible();
	expect(await stored()).toBe(before);

	await select.selectOption({ label: 'Durch das Backup ersetzen' });
	await button('Einspielen').click();
	await expect(toast('Backup eingespielt')).toContainText('1 ersetzt.');
	await expect(rows()).toHaveText([/Gesicherte/]);

	await openTransfer();
	await chooseBackup(
		await backupOf([
			link(mine, 'Gesicherte', 'https://a.example/'),
			link(other, 'Neue', 'https://b.example/'),
			link(randomId(), 'Böse', 'javascript:alert(1)'),
		])
	);
	await backupPassword().fill(BACKUP_PASSWORD);
	await button('Einspielen').click();
	await expect(
		toast(
			'1 hinzugefügt, 1 behalten. 1 Eintrag wurde ausgelassen, weil er beschädigt oder abgelaufen ist.'
		)
	).toBeVisible();
	await expect(rows()).toHaveCount(2);
});

test('keeps the restore dialog when there is no room', async () => {
	await createVault(page, 'browsercloud');
	await openTransfer();
	const before = await page.evaluate(async () =>
		JSON.stringify(await chrome.storage.sync.get())
	);
	await chooseBackup(
		await backupOf(Array.from({ length: 400 }, () => note(randomId())))
	);
	await backupPassword().fill(BACKUP_PASSWORD);
	await button('Einspielen').click();
	await expect(alert()).toContainText('Kein Platz mehr in der Browsercloud');
	await expect(backupPassword()).toHaveValue(BACKUP_PASSWORD);
	await expect(button('Einspielen')).toBeEnabled();
	expect(
		await page.evaluate(async () =>
			JSON.stringify(await chrome.storage.sync.get())
		)
	).toBe(before);

	await button('Schließen', dialog()).click();
	await expect(page.getByRole('searchbox', { name: 'Suchen' })).toBeEnabled();
});

test('says when this device has no room for a backup', async () => {
	await createVault(page);
	await openTransfer();
	await chooseBackup(await backupOf([note(randomId())]));
	await backupPassword().fill(BACKUP_PASSWORD);
	await page.evaluate(() => {
		chrome.storage.local.set = () =>
			Promise.reject(new Error('Resource::kQuotaBytes quota exceeded'));
	});
	await button('Einspielen').click();
	await expect(alert()).toContainText(
		'Kein Platz mehr im Speicher dieses Browsers'
	);
	await expect(backupPassword()).toHaveValue(BACKUP_PASSWORD);
});

test('restores in one write and blocks everything meanwhile', async () => {
	await createVault(page);
	await openTransfer();
	await chooseBackup(await backupOf([note(randomId()), note(randomId())]));
	await backupPassword().fill(BACKUP_PASSWORD);
	await holdWrites();
	const submit = button('Einspielen');
	await submit.click();
	await expect(submit).toHaveAttribute('aria-busy', 'true');
	await submit.click({ force: true });
	await expect(button('Abbrechen', dialog())).toBeDisabled();
	await expect(button('Schließen', dialog())).toHaveCount(0);
	await expect(dialog().getByRole('combobox')).toBeDisabled();
	await page.keyboard.press('Escape');
	await page.evaluate(() => (location.hash = '#settings'));
	await expect(restoring()).toBeVisible();
	await expect(page).toHaveURL(/#transfer$/);
	await letWrite();
	await expect(toast('Backup eingespielt')).toContainText('2 hinzugefügt.');
	await expect(rows()).toHaveCount(2);
	expect(
		await page.evaluate(
			() => (window as unknown as { writes: number }).writes
		)
	).toBe(1);
	await button('Einstellungen').click();
	await expect(heading('Einstellungen')).toBeVisible();
});

test('drops the backup when locked, also while it opens', async () => {
	await createVault(page);
	await openTransfer();
	const file = await backupOf([note(randomId())]);
	const unlock = async () => {
		await expect(heading('WireLock ist gesperrt')).toBeVisible();
		await expect(dialog()).toHaveCount(0);
		await page
			.getByLabel('Master-Passwort', { exact: true })
			.fill(PASSWORD);
		await button('Entsperren').click();
		await expect(heading('Import und Export')).toBeVisible();
		await expect(dialog()).toHaveCount(0);
	};
	await chooseBackup(file);
	await backupPassword().fill(BACKUP_PASSWORD);
	await page.evaluate(() => chrome.storage.session.clear());
	await unlock();

	await chooseBackup(file);
	await expect(backupPassword()).toHaveValue('');
	await backupPassword().fill(BACKUP_PASSWORD);
	const before = await stored();
	// The first decryption is the one of the file
	await page.evaluate(() => {
		const state = Object.assign(window, { opening: false, go: () => {} });
		const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
		const wait = new Promise<void>((done) => (state.go = done));
		crypto.subtle.decrypt = async (...args) => {
			crypto.subtle.decrypt = decrypt;
			state.opening = true;
			await wait;
			return decrypt(...args);
		};
	});
	await button('Einspielen').click();
	await page.waitForFunction(
		() => (window as unknown as { opening: boolean }).opening
	);
	await page.evaluate(() => chrome.storage.session.clear());
	await unlock();
	await letWrite();
	await page.evaluate(() =>
		navigator.locks.request(
			'wirelock-vault',
			() => new Promise((done) => setTimeout(done))
		)
	);
	expect(await stored()).toBe(before);
	await button('Einstellungen').click();
	await expect(heading('Einstellungen')).toBeVisible();
});

test('says how many entries a backup cannot hold', async () => {
	await createVault(page);
	await seed(page, [bookmark(randomId(), 'https://a.example/')]);
	const [vault] = await vaultIds(page);
	await page.evaluate(
		(v) =>
			chrome.storage.local.set({
				'wl1:item:one': { v, k: 'k', d: 'd' },
				'wl1:item:two': { v, k: 'k', d: 'd', t: Date.now() },
			}),
		vault
	);
	await openTransfer();
	await button('Backup erstellen').click();
	await expect(dialog()).toContainText(
		'2 Einträge lassen sich nicht lesen und fehlen im Backup.'
	);
});

test('stops before saving if more entries turn out unreadable', async () => {
	await createVault(page);
	const id = randomId();
	await seed(page, [bookmark(id, 'https://a.example/')]);
	await openTransfer();
	await button('Backup erstellen').click();
	await dialog()
		.getByLabel('Passwort für das Backup', { exact: true })
		.fill(BACKUP_PASSWORD);
	await dialog()
		.getByLabel('Wiederholen', { exact: true })
		.fill(BACKUP_PASSWORD);
	await page.evaluate(async (key) => {
		const found =
			await chrome.storage.local.get<Record<string, object>>(key);
		await chrome.storage.local.set({
			[key]: { ...Object.values(found)[0], d: 'broken' },
		});
	}, `wl1:item:${id}`);
	let saved = 0;
	page.on('download', () => saved++);
	await button('Backup speichern').click();
	const notice = alert().filter({
		hasText: 'Es wurde noch keine Datei gespeichert.',
	});
	await expect(notice).toBeVisible();
	await expect(dialog()).toContainText(
		'1 Eintrag lässt sich nicht lesen und fehlt im Backup.'
	);
	expect(saved).toBe(0);
	await Promise.all([
		page.waitForEvent('download'),
		button('Backup speichern').click(),
	]);
	await expect(dialog()).toHaveCount(0);
});

test('says when there is not enough memory for a backup', async () => {
	await createVault(page);
	await openTransfer();
	// The derivation cannot start
	await page.evaluate(() => {
		Object.assign(WebAssembly, {
			instantiate: () => Promise.reject(new RangeError('memory')),
		});
	});
	const message = 'Der Arbeitsspeicher reicht gerade nicht';
	await chooseBackup(await backupOf([note(randomId())]));
	await backupPassword().fill(BACKUP_PASSWORD);
	await button('Einspielen').click();
	await expect(alert()).toContainText(message);
	await expect(dialog()).not.toContainText(
		'Das Speichern hat nicht geklappt'
	);
	await expect(backupPassword()).toHaveValue(BACKUP_PASSWORD);
	await button('Abbrechen', dialog()).click();

	await button('Backup erstellen').click();
	await dialog()
		.getByLabel('Passwort für das Backup', { exact: true })
		.fill(BACKUP_PASSWORD);
	await dialog()
		.getByLabel('Wiederholen', { exact: true })
		.fill(BACKUP_PASSWORD);
	await button('Backup speichern').click();
	await expect(alert().filter({ hasText: message })).toBeVisible();
});

const A = 'https://a.example/';
const duplicates = () => button('Doppelte Einträge ansehen');
const group = (title: string) => page.getByRole('region', { name: title });
const choices = (title: string) => group(title).getByRole('radio');
const tag = (id: string, name: string, color = 'red') => ({
	id,
	type: 'tag',
	name,
	color,
	parentId: null,
	createdAt: 1,
});
const NONE_TWICE = 'Keine Adresse ist doppelt gespeichert';
async function openDuplicates() {
	await openTransfer();
	await duplicates().click();
}

test('merges an address which is saved twice, across vaults', async () => {
	await createVault(page);
	const [first] = await vaultIds(page);
	await button('Neuer Tresor').click();
	await dialog().getByLabel('Name', { exact: true }).fill('Arbeit');
	await button('Tresor anlegen', dialog()).click();
	await expect(dialog()).toBeHidden();
	const second = (await vaultIds(page)).find((id) => id !== first)!;
	const day = (n: number) => Date.UTC(2026, 11, n, 12);
	await seed(
		page,
		[
			tag('t', 'Doku'),
			bookmark('a', A, { createdAt: day(3), note: 'Alt', tags: ['t'] }),
			bookmark('b', 'https://b.example/', { createdAt: day(1) }),
			bookmark('b2', 'http://www.b.example', { createdAt: day(2) }),
			bookmark('single', 'https://c.example/'),
		],
		first
	);
	await seed(
		page,
		[
			{ ...bookmark('f', ''), type: 'folder', name: 'Frontend' },
			tag('u', 'Web', 'blue'),
			bookmark('a2', A, {
				title: 'Neuer',
				createdAt: day(22),
				parentId: 'f',
				note: 'Neu',
				tags: ['u'],
			}),
		],
		second
	);

	await openTransfer();
	await expect(text('2 Adressen sind doppelt gespeichert')).toBeVisible();
	await duplicates().focus();
	await page.keyboard.press('Enter');
	await expect(heading('2 Adressen sind doppelt gespeichert')).toBeFocused();
	await expect(page).toHaveURL(/#duplicates$/);
	await expect(page.getByRole('heading', { level: 2 })).toContainText([
		'Seite a',
		'Seite b',
	]);

	// The older one is chosen already
	await expect(choices('Seite a')).toHaveCount(2);
	await expect(choices('Seite a').nth(0)).toBeChecked();
	await expect(choices('Seite a').nth(0)).toHaveAccessibleName(
		'Privat / Ohne Ordner'
	);
	await expect(choices('Seite a').nth(0)).toHaveAccessibleDescription(
		/3\. Dezember 2026, 1 Tag, Notiz$/
	);
	await expect(choices('Seite a').nth(1)).toHaveAccessibleName(
		'Arbeit / Frontend'
	);
	await expect(choices('Seite a').nth(1)).toHaveAccessibleDescription(
		/Neuer.*22\. Dezember 2026, 1 Tag, Notiz$/
	);
	await expect(
		page.getByRole('radiogroup', { name: /Seite a/ })
	).toBeVisible();

	// By keyboard
	await choices('Seite a').nth(0).focus();
	await page.keyboard.press('ArrowDown');
	await expect(choices('Seite a').nth(1)).toBeChecked();
	await page.keyboard.press('Tab');
	await expect(button('Zusammenführen: Seite a')).toBeFocused();
	await page.keyboard.press('Enter');

	await expect(toast('Zusammengeführt')).toContainText('Papierkorb');
	await expect(heading('Seite b')).toBeFocused();
	await expect(heading('1 Adresse ist doppelt gespeichert')).toBeVisible();
	const merged = await contents(page, second);
	expect(merged).toContainEqual(
		expect.objectContaining({
			title: 'Neuer',
			parentId: 'f',
			createdAt: day(22),
			note: 'Neu\n\nAlt',
			tags: ['u', expect.any(String)],
		})
	);
	expect(merged).toContainEqual(
		expect.objectContaining({ type: 'tag', name: 'Doku', color: 'red' })
	);

	await button('Zusammenführen: Seite b').click();
	await expect(heading(NONE_TWICE)).toBeFocused();
	await expect(page.getByRole('radio')).toHaveCount(0);
	await button(/^Papierkorb/).click();
	await expect(page.locator('[data-restore]')).toHaveCount(2);
	await openTransfer();
	await expect(duplicates()).toHaveCount(0);
});

test('keeps both, and asks again about a third one', async () => {
	await createVault(page);
	await seed(page, [bookmark('a', A), bookmark('a2', A, { createdAt: 2 })]);
	await openDuplicates();
	await expect(button('Alle behalten: Seite a')).toHaveCount(0);
	await button('Beide behalten: Seite a').click();
	await expect(toast('Beide Einträge bleiben')).toBeVisible();
	await expect(heading(NONE_TWICE)).toBeFocused();
	await page.reload();
	await expect(heading(NONE_TWICE)).toBeVisible();

	await seed(page, [bookmark('a3', A, { createdAt: 3 })]);
	await expect(heading('1 Adresse ist doppelt gespeichert')).toBeVisible();
	await expect(choices('Seite a')).toHaveCount(3);
	await expect(
		page.getByText('Notizen und Tags aller Einträge')
	).toBeVisible();
	await button('Alle behalten: Seite a').click();
	await expect(toast('Alle Einträge bleiben')).toBeVisible();
	await expect(heading(NONE_TWICE)).toBeFocused();
});

test('leads to the duplicates after an import which has some', async () => {
	await createVault(page);
	await openTransfer();
	await choose('one.html', file(1));
	await button('1 Eintrag importieren').click();
	await expect(toast('1 Eintrag importiert')).toBeVisible();
	await expect(toast('doppelt gespeichert')).toHaveCount(0);

	await openTransfer();
	await choose(
		'twice.html',
		`<DL><p><DT><A HREF="${A}">Eins</A><DT><A HREF="${A}#top">Zwei</A></DL>`
	);
	await button('2 Einträge importieren').click();
	const message = toast('2 Einträge importiert');
	await expect(message).toContainText('1 Adresse ist doppelt gespeichert');
	await message.getByRole('button', { name: 'Ansehen' }).click();
	await expect(heading('1 Adresse ist doppelt gespeichert')).toBeFocused();
	await expect(page).toHaveURL(/#duplicates$/);
});

test('merges nothing if the entries have changed meanwhile', async () => {
	await createVault(page);
	await seed(page, [
		bookmark('a', A),
		bookmark('a2', A, { createdAt: 2 }),
		bookmark('b', 'https://b.example/'),
		bookmark('b2', 'https://b.example/', { createdAt: 5 }),
	]);
	await openDuplicates();
	await expect(heading('2 Adressen sind doppelt gespeichert')).toBeFocused();
	// Another window deletes one right before the click
	await button('Zusammenführen: Seite b').evaluate((el) => {
		void chrome.storage.local.remove('wl1:item:b2');
		(el as HTMLButtonElement).click();
	});
	await expect(toast('Die Einträge haben sich geändert')).toBeVisible();
	await expect(heading('Seite a')).toBeFocused();
	await expect(group('Seite b')).toHaveCount(0);
	expect(await contents(page)).toHaveLength(3);
});

test('blocks the duplicates while they are written', async () => {
	await createVault(page);
	await seed(page, [bookmark('a', A), bookmark('a2', A, { createdAt: 2 })]);
	await openDuplicates();
	await holdWrites();
	const merge = button('Zusammenführen: Seite a');
	await merge.click();
	await expect(merge).toHaveAttribute('aria-busy', 'true');
	await merge.click({ force: true });
	await expect(button('Beide behalten: Seite a')).toBeDisabled();
	await expect(choices('Seite a').nth(1)).toBeDisabled();
	await page.evaluate(() => (location.hash = '#settings'));
	await expect(merge).toBeVisible();
	await letWrite();
	await expect(heading(NONE_TWICE)).toBeFocused();
	expect(
		await page.evaluate(
			() => (window as unknown as { writes: number }).writes
		)
	).toBe(1);
	await button('Einstellungen').click();
	await expect(heading('Einstellungen')).toBeVisible();
});

test('says why duplicates cannot be merged or kept', async () => {
	await createVault(page);
	await seed(page, [
		bookmark('a', A, { note: 'x'.repeat(3_500) }),
		bookmark('a2', A, { createdAt: 2, note: 'y'.repeat(3_500) }),
	]);
	await button('Einstellungen').click();
	await button('Umziehen').click();
	await button('Umziehen', dialog()).click();
	await expect(dialog()).toBeHidden();
	const cloud = () =>
		page.evaluate(async () =>
			JSON.stringify(await chrome.storage.sync.get())
		);
	const before = await cloud();
	await openDuplicates();
	const merge = button('Zusammenführen: Seite a');
	await merge.click();
	await expect(alert()).toContainText('Ein Eintrag würde dabei zu groß');
	await expect(alert()).toContainText('Es wurde nichts geändert.');
	await expect(merge).toBeFocused();
	expect(await cloud()).toBe(before);

	await page.evaluate(async () => {
		const { sync } = chrome.storage;
		for (let i = 0; i < 12; i++)
			await sync.set({ [`fill:${i}`]: 'x'.repeat(7_400) });
		const free = 102_400 - 1_024 - (await sync.getBytesInUse(null));
		for (let left = free; left > 20; left -= 7_000)
			await sync.set({
				[`more:${left}`]: 'x'.repeat(Math.min(left, 7_000) - 16),
			});
	});
	await button('Beide behalten: Seite a').click();
	await expect(alert()).toContainText('Kein Platz mehr in der Browsercloud');
	await expect(merge).toBeEnabled();
});

test('says that nothing changed when saving fails without any input', async () => {
	await createVault(page);
	await seed(page, [bookmark('a', A), bookmark('a2', A, { createdAt: 2 })]);
	await openTransfer();
	await choose('two.html', file(2));
	await page.evaluate(() => {
		chrome.storage.local.set = () => Promise.reject(new Error('failed'));
	});
	const message =
		'Das Speichern hat nicht geklappt. Es wurde nichts geändert. Versuch es noch einmal.';
	await button('2 Einträge importieren').click();
	await expect(alert()).toHaveText(message);
	await openDuplicates();
	await button('Zusammenführen: Seite a').click();
	await expect(alert()).toHaveText(message);
});

test('shows many duplicates in steps', async () => {
	await createVault(page);
	await seed(
		page,
		Array.from({ length: 240 }, (_, i) =>
			bookmark(`${i}`, `https://${i >> 1}.example/`, { createdAt: i + 1 })
		)
	);
	await openDuplicates();
	await expect(
		heading('120 Adressen sind doppelt gespeichert')
	).toBeFocused();
	await expect(page.getByRole('radiogroup')).toHaveCount(100);
	await button('Weitere anzeigen (20)').click();
	await expect(page.getByRole('radiogroup')).toHaveCount(120);
	// The newest are at the top
	await expect(heading('Seite 38')).toBeFocused();
});
