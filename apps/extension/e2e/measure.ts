// Measures how long the full page needs with many entries, and how long it stalls. Not
// part of the normal run. Restart the database before it, and start it with:
//
//   docker compose --profile e2e run --rm wirelock_e2e sh -c 'cd /workspace &&
//     npm run build -w @wirelock/extension && cd apps/extension &&
//     MEASURE=1 npx playwright test --project=measure'
//
// `-g "5000 local"` runs only one of them. Times in ms, the median of `RUNS`:
//   shown       until the user sees the result
//   total       until the page has nothing left to do
//   decrypting  anything is being decrypted
//   reading     else, a read of the storage is under way
//   drawing     style and layout, as the browser counts them
//   sorting     the rest: sorting out, Vue, waiting for locks and for the server
//   stall       the longest single task of the page
import { expect, test, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	importUserKey,
	openVault,
	randomId,
	sealItem,
	type ItemContent,
	type VaultRecord,
} from '@wirelock/core';
import {
	PASSWORD,
	createVault,
	launchExtension,
	openApp,
	openPopup,
} from './helpers';
import { ServerAccount, ServerOrg } from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

// One after the other
test.describe.configure({ mode: 'default' });

const RUNS = 3;
// Records in one message to the browser
const PORTION = 5000;

interface Seen {
	begin(): void;
	// Once nothing has happened for a second
	end(): Promise<{
		shown: number;
		total: number;
		reading: number;
		decrypting: number;
		stall: number;
	}>;
}
type Observed = typeof globalThis & { seen: Seen };

// Runs in the page, before its own scripts
function observe() {
	// The empty page before it
	if (typeof chrome === 'undefined' || !chrome.storage) return;
	// No test can answer the question for all sites
	chrome.permissions.contains = () => Promise.resolve(true);
	let start = 0;
	let last = 0;
	const stalls: number[] = [];
	const spans = {
		reading: { open: 0, since: 0, sum: 0 },
		decrypting: { open: 0, since: 0, sum: 0 },
	};
	const { reading, decrypting } = spans;
	const count = () => {
		const now = performance.now();
		const span = decrypting.open ? decrypting : reading;
		if (span.open) span.sum += now - Math.max(span.since, last);
		last = now;
	};
	// Where the time since the last call belongs is known before `open` changes
	const during = async <T>(span: typeof reading, task: Promise<T>) => {
		count();
		span.open++;
		try {
			return await task;
		} finally {
			count();
			span.open--;
		}
	};
	const { local } = chrome.storage;
	const get = local.get.bind(local);
	local.get = ((keys: null) =>
		during(reading, get(keys))) as unknown as typeof local.get;
	const { subtle } = crypto;
	const decrypt = subtle.decrypt.bind(subtle);
	subtle.decrypt = (...args) => during(decrypting, decrypt(...args));
	let busyUntil = 0;
	new PerformanceObserver((list) => {
		for (const { startTime, duration } of list.getEntries()) {
			if (startTime + duration < start) continue;
			stalls.push(duration);
			busyUntil = Math.max(busyUntil, startTime + duration);
		}
	}).observe({ entryTypes: ['longtask'] });
	const seen: Seen = {
		begin() {
			start = last = performance.now();
			stalls.length = reading.sum = decrypting.sum = 0;
		},
		async end() {
			const shown = performance.now() - start;
			const lastWork = () => Math.max(last, busyUntil);
			while (
				reading.open ||
				decrypting.open ||
				performance.now() - lastWork() < 1000
			)
				await new Promise((done) => setTimeout(done, 100));
			return {
				shown,
				total: lastWork() - start,
				reading: reading.sum,
				decrypting: decrypting.sum,
				stall: Math.max(0, ...stalls),
			};
		},
	};
	(globalThis as Observed).seen = seen;
}

// Bookmarks, a tenth of them notes, in a hundred folders
const contentOf = (i: number): ItemContent => {
	const base = { parentId: idOf(i % 100), createdAt: i };
	if (i < 100)
		return { ...base, parentId: null, type: 'folder', name: `Folder ${i}` };
	if (i % 10 === 0)
		return { ...base, type: 'note', content: `Note ${i}\n`.repeat(20) };
	return {
		...base,
		type: 'bookmark',
		title: `Bookmark ${i} with a title of the usual length`,
		url: `http://site-${i}.example/some/path/to/a/page?id=${i}`,
	};
};
// Others for each test, as the server knows each only once
let ids: string[];
const idOf = (i: number) => ids.at(i)!;
const contentsOf = (size: number) =>
	Array.from(
		{ length: size },
		(_, i) => [idOf(i), contentOf(i)] as [string, ItemContent]
	);
test.beforeEach(() => {
	ids = Array.from({ length: 50_000 }, () => randomId());
});

// `prefix`: of the records of the copy of a server
async function vaultOf(page: Page, prefix: string) {
	// The session is stored only after the page is open
	await expect
		.poll(() =>
			page.evaluate(async () =>
				Object.keys(await chrome.storage.session.get(null))
			)
		)
		.toContain('session:accountId');
	const [session, local] = await page.evaluate(() =>
		Promise.all([
			chrome.storage.session.get<Record<string, string>>(null),
			chrome.storage.local.get<Record<string, unknown>>(null),
		])
	);
	const stored = new Map(Object.entries(local));
	const account = stored.get(
		`${prefix}wl1:account:${session['session:accountId']}`
	) as { publicKey: string };
	const userKey = await importUserKey(
		session['session:userKey'],
		account.publicKey
	);
	const name = `${prefix}wl1:vault:`;
	const [key, record] = [...stored].find(([k]) => k.startsWith(name))!;
	const id = key.slice(name.length);
	const vault = await openVault(id, record as VaultRecord, userKey);
	return { id, key: vault.key };
}

// As another page writes them, already known to the server
async function write(
	page: Page,
	prefix: string,
	vault: Awaited<ReturnType<typeof vaultOf>>,
	contents: [id: string, content: ItemContent][]
) {
	for (let at = 0; at < contents.length; at += PORTION) {
		const records = await Promise.all(
			contents
				.slice(at, at + PORTION)
				.map(async ([id, content]) => [
					[
						`${prefix}wl1:item:${id}`,
						await sealItem(vault.id, vault.key, id, content),
					],
					...(prefix ? [[`srv:rev:wl1:item:${id}`, 1]] : []),
				])
		);
		await page.evaluate(
			(data) => chrome.storage.local.set(data),
			Object.fromEntries(records.flat()) as Record<string, unknown>
		);
	}
}

type Times = Awaited<ReturnType<Seen['end']>> & {
	drawing: number;
	sorting: number;
};

// What the page does from `action` until it is quiet
async function once(page: Page, action: () => Promise<void>): Promise<Times> {
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Performance.enable');
	const drawn = async () => {
		const { metrics } = await cdp.send('Performance.getMetrics');
		return metrics
			.filter(({ name }) =>
				['LayoutDuration', 'RecalcStyleDuration'].includes(name)
			)
			.reduce((sum, { value }) => sum + value * 1000, 0);
	};
	const before = await drawn();
	await page.evaluate(() => (globalThis as Observed).seen.begin());
	await action();
	const times = await page.evaluate(() =>
		(globalThis as Observed).seen.end()
	);
	const drawing = (await drawn()) - before;
	const { total, reading, decrypting } = times;
	const sorting = total - reading - decrypting - drawing;
	return { ...times, drawing, sorting };
}
function medianOf(all: Times[]): Times {
	const median = (name: keyof Times) =>
		// eslint-disable-next-line security/detect-object-injection -- a constant name
		all.map((times) => Math.round(times[name])).sort((a, b) => a - b)[
			RUNS >> 1
		];
	return {
		shown: median('shown'),
		total: median('total'),
		reading: median('reading'),
		decrypting: median('decrypting'),
		sorting: median('sorting'),
		drawing: median('drawing'),
		stall: median('stall'),
	};
}
async function measure(
	page: Page,
	action: (run: number) => Promise<void>
): Promise<Times> {
	const all: Times[] = [];
	for (let run = 0; run < RUNS; run++)
		all.push(await once(page, () => action(run)));
	return medianOf(all);
}

function show(title: string, results: Record<string, Times>) {
	/* eslint-disable no-console -- the result */
	console.log(title);
	console.table(results);
	/* eslint-enable no-console */
}
const slow = { timeout: 5 * 60_000 };
const firstRow = (page: Page) =>
	expect(page.locator('li button[data-row]').first()).toBeVisible(slow);

for (const size of [5000, 50_000])
	for (const method of ['local', 'server'] as const)
		test(`${size} ${method}`, async () => {
			test.setTimeout(30 * 60_000);
			const userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
			// Every bookmark leads there
			const pages = createServer((_, answer) => answer.end());
			await new Promise<void>((done) =>
				pages.listen(0, '127.0.0.1', done)
			);
			const { context, extensionId } = await launchExtension(
				...([userDataDir, 'de-DE', true] as const),
				(pages.address() as AddressInfo).port
			);
			let page = await openApp(context, extensionId);
			let account: ServerAccount | undefined;
			if (method === 'server') {
				account = await ServerAccount.create();
				await account.connect(page);
			} else await createVault(page);
			const prefix = method === 'server' ? 'srv:' : '';
			const vault = await vaultOf(page, prefix);
			// No page of the extension is open, which would open them all with each portion
			await page.goto(`chrome-extension://${extensionId}/manifest.json`);
			await write(page, prefix, vault, contentsOf(size));

			await context.addInitScript(observe);
			await page.close();
			page = await openApp(context, extensionId);
			await page.setViewportSize({ width: 1440, height: 900 });
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true });
			const row = (title: string) =>
				page
					.getByRole('region', { name: 'Liste' })
					.getByText(title, { exact: true });
			await firstRow(page);

			const results: Record<string, Times> = {};
			const lock = async () => {
				await button('Sperren').click(slow);
				await page.getByLabel('Master-Passwort').fill(PASSWORD);
			};
			results['unlocking from the click'] = await measure(
				page,
				async () => {
					await lock();
					await page.evaluate(() =>
						(globalThis as Observed).seen.begin()
					);
					await button('Entsperren').click();
					await firstRow(page);
				}
			);
			// Without the derivation of the key from the password: from the moment the
			// lock screen is gone
			results.unlocking = await measure(page, async () => {
				await lock();
				await page.evaluate(() => {
					const form = document.querySelector('form')!;
					new MutationObserver((_, observer) => {
						if (form.isConnected) return;
						observer.disconnect();
						(globalThis as Observed).seen.begin();
					}).observe(document, { childList: true, subtree: true });
				});
				await button('Entsperren').click();
				await firstRow(page);
			});
			results.saving = await measure(page, async (run) => {
				const dialog = page.getByRole('dialog');
				await button('Neu').click();
				await dialog.getByLabel('Titel').fill(`Saved ${run}`);
				await dialog.getByLabel('Adresse').fill('example.com');
				await page.evaluate(() =>
					(globalThis as Observed).seen.begin()
				);
				await dialog.getByRole('button', { name: 'Speichern' }).click();
				await expect(dialog).toBeHidden(slow);
			});
			results['other page'] = await measure(page, async (run) => {
				const title = `Changed elsewhere ${run}`;
				const content = {
					...contentOf(101),
					title,
				} as ItemContent;
				await write(page, prefix, vault, [[idOf(101), content]]);
				await expect(row(title)).toBeVisible(slow);
			});
			await button('Links prüfen').click();
			// All steps of a run: the page asks faster than any network could
			results.links = await measure(page, async () => {
				await page
					.getByRole('button', { name: /^(Jetzt|Erneut) prüfen$/ })
					.click();
				await expect(button('Stopp')).toBeVisible();
				await expect(button('Stopp')).toBeHidden({
					timeout: 10 * 60_000,
				});
			});
			await page.close();

			const popup = await openPopup(context, extensionId);
			await popup.setViewportSize({ width: 380, height: 600 });
			results['popup opening'] = await measure(popup, async () => {
				await popup.reload();
				await firstRow(popup);
			});
			results['popup saving'] = await measure(popup, async (run) => {
				await popup.getByRole('button', { name: 'Neue Notiz' }).click();
				await popup.getByLabel('Notiz').fill(`Popup ${run}`);
				await popup.evaluate(() =>
					(globalThis as Observed).seen.begin()
				);
				await popup
					.getByRole('button', { name: 'Speichern', exact: true })
					.click();
				await firstRow(popup);
			});
			show(`${size} entries, ${method}`, results);
			account?.line.close();
			await context.close();
			pages.close();
			await rm(userDataDir, { recursive: true, force: true });
		});

// A browser which knows nothing yet
async function newDevice() {
	const userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	const { context, extensionId } = await launchExtension(
		...([userDataDir, 'de-DE', true] as const)
	);
	await context.addInitScript(observe);
	const page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1440, height: 900 });
	const close = async () => {
		await context.close();
		await rm(userDataDir, { recursive: true, force: true });
	};
	return { page, close };
}

const stored = <T>(page: Page, name: string) =>
	page.evaluate(
		async (name) =>
			new Map(Object.entries(await chrome.storage.local.get(name))).get(
				name
			),
		name
	) as Promise<T | undefined>;

for (const size of [5000, 50_000])
	test(`${size} new device`, async () => {
		test.setTimeout(30 * 60_000);
		const ann = await ServerAccount.create();
		const contents = contentsOf(size).map(([, content]) => content);
		await ann.add(contents, ids);
		const all: Times[] = [];
		for (let run = 0; run < RUNS; run++) {
			const { page, close } = await newDevice();
			// With the derivation of the key from the password
			const times = await once(page, async () => {
				await ann.connect(page);
				const syncedAt = async () =>
					(await stored<{ syncedAt?: number }>(page, 'srv:status'))
						?.syncedAt;
				await expect.poll(syncedAt, slow).toBeTruthy();
				const start = await page.evaluate(() => performance.timeOrigin);
				const synced = Math.round((await syncedAt())! - start);
				// eslint-disable-next-line no-console -- the result
				console.log(`Synced after ${synced} ms`);
				await firstRow(page);
			});
			all.push(times);
			await close();
		}
		show(`${size} entries`, { 'new device': medianOf(all) });
		ann.line.close();
	});

// Everything in one vault of an organisation, which only its owner reads
for (const size of [5000, 50_000])
	test(`${size} renewal`, async () => {
		test.setTimeout(30 * 60_000);
		const ann = await ServerAccount.create();
		const org = await ServerOrg.create(ann);
		const { page, close } = await newDevice();
		await ann.connect(page);
		await expect
			.poll(async () => !!(await ann.org(org.id)).orgKey?.own, {
				timeout: 15_000,
			})
			.toBe(true);
		const id = await org.share('Gemeinsam', 'Erste');
		await org.fillVault(id, contentsOf(size - 1));
		const askForSync = () =>
			page.evaluate(
				() =>
					void chrome.runtime.sendMessage({
						type: 'startSync',
						force: true,
					})
			);
		await askForSync();
		await firstRow(page);
		await page.evaluate(() => (globalThis as Observed).seen.end());

		const results: Record<string, Times> = {};
		const name = `srv:wl1:vault:${id}`;
		// Shown: until the device has the new key back from the server
		results.renewal = await measure(page, async (run) => {
			await org.markVault(id);
			const sent = page.waitForResponse(
				(answer) =>
					answer.request().method() === 'POST' &&
					answer.url().endsWith(`${id}/renew`),
				slow
			);
			await page.evaluate(() => (globalThis as Observed).seen.begin());
			await askForSync();
			const start = Date.now();
			expect((await sent).ok()).toBe(true);
			// eslint-disable-next-line no-console -- the result
			console.log(`The server has it after ${Date.now() - start} ms`);
			const version = async () =>
				(await stored<{ version: number }>(page, name))?.version;
			await expect.poll(version, slow).toBe(run + 2);
		});
		results['opening afterwards'] = await measure(page, async () => {
			await page.reload();
			await firstRow(page);
		});
		show(`${size} entries, renewal`, results);
		ann.line.close();
		await close();
	});
