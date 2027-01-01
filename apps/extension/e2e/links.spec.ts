// The check of the links. Its pages are a local fake which every `*.example` leads to; the
// question of the browser is answered as in `server-setup.spec.ts`.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	PASSWORD,
	alertOf,
	createVault,
	launchExtension,
	openApp,
	openPopup,
	readRecoveryKey,
	seed,
	startSetup,
} from './helpers';
import { LOGIN_PASSWORD, Line, signIn } from './server';

// The page's extension API, only used inside `evaluate`.
declare const chrome: typeof import('wxt/browser').browser;

let userDataDir: string;
let context: BrowserContext;
let extensionId: string;
let page: Page;
let pages: Server;
// What has arrived there, and each connection, also one which asks for nothing
let asked: string[];
let connections: number;
let headersSeen: IncomingHttpHeaders[];
// Attempts at https, which it does not speak
let secure: number;
// Then `sometimes` does not answer
let isDown: boolean;

const button = (name: string) =>
	page.getByRole('button', { name, exact: true });
const field = (label: string) => page.getByLabel(label, { exact: true });
const text = (value: string | RegExp) => page.getByText(value);
const allow = () => page.getByRole('switch', { name: 'Prüfung erlauben' });
const toggle = () => allow().click({ force: true });
const count = (name: string) =>
	page.getByRole('heading', { name, exact: true });
const stored = () =>
	page.evaluate(
		async () =>
			(await chrome.storage.local.get<{ links?: object }>('links')).links
	);

// The permissions as the browsers have shown them to behave, see `turnOff`: only the
// question is left out, and `answers` is what the user says. An `await` before `request`
// goes unnoticed here, as `isActive` lasts for seconds: only the unit test guards that.
type Kind = 'chromium' | 'firefox';
const fakePermissions = (kind: Kind) =>
	context.addInitScript((kind) => {
		if (location.protocol !== 'chrome-extension:') return;
		const ALL = ['http://*/*', 'https://*/*'];
		const { permissions } = chrome;
		type Origins = { origins: string[] };
		const read = () =>
			new Set(
				JSON.parse(localStorage.getItem('fake') ?? '[]') as string[]
			);
		const write = (now: Set<string>) =>
			(localStorage.fake = JSON.stringify([...now]));
		const isIn = (origin: string, now: Set<string>) =>
			now.has(origin) || now.has(`${origin.split(':')[0]}://*/*`);
		const state = Object.assign(window, {
			answers: true,
			prompts: [] as string[][],
			removed: [] as (() => void)[],
		});
		permissions.contains = (({ origins }: Origins) =>
			Promise.resolve(origins.every((i) => isIn(i, read())))) as never;
		permissions.request = (({ origins }: Origins) => {
			const now = read();
			if (!navigator.userActivation.isActive)
				return Promise.reject(new Error('no click'));
			const isNew = !origins.every((i) => isIn(i, now));
			if (isNew) state.prompts.push(origins);
			if (isNew && !state.answers) return Promise.resolve(false);
			if (isNew || kind === 'chromium')
				write(new Set([...now, ...origins]));
			return Promise.resolve(true);
		}) as never;
		permissions.remove = (({ origins }: Origins) => {
			const all = origins.join() === ALL.join();
			write(
				new Set(
					all && kind === 'chromium'
						? []
						: [...read()].filter((i) => !origins.includes(i))
				)
			);
			for (const call of state.removed) call();
			return Promise.resolve(true);
		}) as never;
		permissions.onRemoved.addListener = (call: () => void) =>
			state.removed.push(call);
	}, kind);
const answers = (value: boolean) =>
	page.evaluate((answers) => void Object.assign(window, { answers }), value);
const prompts = () =>
	page.evaluate(() => (window as unknown as { prompts: string[][] }).prompts);

async function launch(
	kind: Kind = 'chromium',
	locale: 'de-DE' | 'en-US' = 'de-DE'
) {
	const { port } = pages.address() as AddressInfo;
	({ context, extensionId } = await launchExtension(
		userDataDir,
		locale,
		true,
		port
	));
	await fakePermissions(kind);
	page = await openApp(context, extensionId);
	await page.setViewportSize({ width: 1280, height: 900 });
}

const bookmark = (id: string, url: string) => ({
	...{ id, type: 'bookmark', title: `Seite ${id}`, url },
	...{ parentId: null, createdAt: 1 },
});
async function openLinks(urls: Record<string, string>) {
	await launch();
	await createVault(page);
	await seed(
		page,
		Object.entries(urls).map(([id, url]) => bookmark(id, url))
	);
	await button('Links prüfen').click();
	await expect(text('Die Prüfung ist aus.')).toBeVisible();
}

test.beforeEach(async () => {
	userDataDir = await mkdtemp(join(tmpdir(), 'wirelock-'));
	asked = [];
	connections = 0;
	headersSeen = [];
	secure = 0;
	isDown = false;
	pages = createServer(({ method, headers, url }, answer) => {
		const host = headers.host!.split('.')[0];
		asked.push(`${method} ${host}${url}`);
		headersSeen.push(headers);
		answer.setHeader('set-cookie', 'id=visitor; Max-Age=9999');
		if (host === 'sometimes' && isDown) return answer.destroy();
		if (host === 'moved')
			return answer
				.writeHead(302, { location: 'http://gone.example/there' })
				.end();
		if (host === 'gone') return answer.writeHead(404).end('gone');
		if (host === 'refuses') return answer.writeHead(403).end();
		if (host === 'silent') return answer.destroy();
		if (host === 'loop')
			return answer.writeHead(302, { location: `${url}x` }).end();
		if (host === 'waits') return;
		if (host === 'slow') return void setTimeout(() => answer.end(), 10_500);
		if (host === 'endless' && method === 'HEAD')
			return answer.writeHead(405).end();
		if (host === 'endless') {
			answer.writeHead(200);
			const more = setInterval(() => answer.write('x'.repeat(1000)), 5);
			answer.on('close', () => {
				clearInterval(more);
				asked.push('endless closed');
			});
			return;
		}
		answer.end();
	});
	pages.on('connection', () => connections++);
	pages.on('clientError', (error: NodeJS.ErrnoException, socket) => {
		if (error.code?.startsWith('HPE_')) secure++;
		socket.destroy();
	});
	await new Promise<void>((done) => pages.listen(0, '127.0.0.1', done));
});
test.afterEach(async () => {
	await context.close();
	await rm(userDataDir, { recursive: true, force: true });
	pages.closeAllConnections();
	pages.close();
});

test('sends nothing with the switch off', async () => {
	const requests: string[] = [];
	await openLinks({ a: 'http://a.example/', gone: 'http://gone.example/' });
	context.on('request', (request) => {
		if (!request.url().startsWith('chrome-extension:'))
			requests.push(request.url());
	});
	await page.reload();
	await expect(allow()).not.toBeChecked();
	await expect(button('Jetzt prüfen')).toHaveCount(0);

	// Refused: it stays off
	await answers(false);
	await toggle();
	await expect(alertOf(page)).toContainText('Ohne diese Freigabe');
	await expect(allow()).not.toBeChecked();
	expect(await prompts()).toEqual([['http://*/*', 'https://*/*']]);

	// On, but not started
	await answers(true);
	await toggle();
	await expect(button('Jetzt prüfen')).toBeVisible();
	await expect(alertOf(page)).toHaveCount(0);
	await toggle();
	await expect(text('Die Prüfung ist aus.')).toBeVisible();
	await page.waitForTimeout(500);
	expect(requests).toEqual([]);
	expect(asked).toEqual([]);
	expect(connections).toBe(0);
});

test('lists what does not answer, by keyboard', async () => {
	await openLinks({
		a: 'http://a.example/',
		again: 'http://a.example/#part',
		gone: 'http://gone.example/',
		silent: 'http://silent.example/',
		refuses: 'http://refuses.example/',
		loop: 'http://loop.example/',
		endless: 'http://endless.example/',
		home: 'http://192.168.0.1/reboot',
		local: 'http://localhost:1/',
	});
	await allow().focus();
	await page.keyboard.press('Space');
	await expect(allow()).toBeChecked();
	await button('Jetzt prüfen').focus();
	await page.keyboard.press('Enter');
	await expect(count('3 von 7 antworten nicht')).toBeVisible();
	await expect(button('Erneut prüfen')).toBeFocused();
	await expect(
		page.getByRole('status').filter({ hasText: '3 von 7' })
	).toHaveCount(1);
	const row = (name: string) =>
		page.getByRole('listitem').filter({ hasText: `Seite ${name}` });
	await expect(row('gone')).toContainText('404 nicht gefunden');
	await expect(row('silent')).toContainText('keine Antwort');
	await expect(row('loop')).toContainText('keine Antwort');
	await expect(text('2 Lesezeichen prüft WireLock nicht')).toBeVisible();
	await expect(
		text('Die übrigen 4 Lesezeichen sind erreichbar.')
	).toBeVisible();
	// Once for both. The second one, if any, is the question at the end whether the
	// connection is still there.
	expect(asked.filter((i) => i === 'HEAD a/').length).toBeLessThanOrEqual(2);
	expect(asked).not.toContain('GET a/');
	// Its body was not waited for
	await expect.poll(() => asked).toContain('endless closed');
	const results = JSON.stringify(await stored());
	expect(results).toContain('"state":"gone","status":404');
	expect(results).not.toMatch(/example|Seite/);

	// Into the trash and back
	await button('Löschen: Seite silent').click();
	await expect(count('2 von 6 antworten nicht')).toBeVisible();
	await expect(row('silent')).toHaveCount(0);

	// A new address has no result
	await button('Adresse ändern: Seite gone').click();
	await field('Adresse').fill('http://b.example/');
	await button('Speichern').click();
	await expect(button('Bearbeiten')).toBeVisible();
	await button('Links prüfen').click();
	await expect(count('1 von 5 antwortet nicht')).toBeVisible();
	await expect(text('1 Lesezeichen ist noch nicht geprüft')).toBeVisible();
	await button('Erneut prüfen').click();
	await expect(count('1 von 6 antwortet nicht')).toBeVisible();
	expect(asked).toContain('HEAD b/');
});

test('stops when asked, when switched off and when locked', async () => {
	await openLinks({
		a: 'http://waits.example/1',
		b: 'http://waits.example/2',
	});
	await toggle();
	const isGivenUp = async () => {
		await page.waitForTimeout(300);
		// One per host: the second one was never asked for
		expect(asked.splice(0)).toEqual(['HEAD waits/1']);
		expect(await stored()).toBeUndefined();
	};
	const begin = async () => {
		await button('Jetzt prüfen').click();
		await expect(button('Stopp')).toBeFocused();
		await expect(page.getByRole('progressbar')).toHaveAttribute(
			'aria-valuetext',
			'0 von 2'
		);
		await expect.poll(() => asked.length).toBe(1);
	};
	await begin();
	// A second page leaves it alone
	const other = await openApp(context, extensionId, 'links');
	await other.getByRole('button', { name: 'Jetzt prüfen' }).click();
	await expect(other.getByText('in einem anderen Fenster')).toBeVisible();
	await other.close();
	// It goes on in another view
	await button('Einstellungen').click();
	await button('Links prüfen').click();
	await button('Stopp').click();
	await expect(text('Die Prüfung wurde gestoppt.')).toBeVisible();
	await expect(button('Jetzt prüfen')).toBeFocused();
	await isGivenUp();

	await begin();
	await toggle();
	await expect(text('Die Prüfung ist aus.')).toBeVisible();
	await isGivenUp();

	await toggle();
	await begin();
	await button('Sperren').click();
	await expect(field('Master-Passwort')).toBeVisible();
	await isGivenUp();
});

test('keeps what it has when WireLock locks during a run, and goes on there', async () => {
	await openLinks({
		a: 'http://a.example/',
		b: 'http://b.example/',
		// Its answer ends a step
		slow: 'http://slow.example/',
		waits: 'http://waits.example/',
	});
	await toggle();
	await button('Jetzt prüfen').click();
	const kept = async () => Object.keys((await stored()) ?? {}).sort();
	await expect.poll(kept, { timeout: 14_000 }).toEqual(['a', 'b', 'slow']);
	await expect(button('Stopp')).toBeVisible();
	// As the background does when the time is up
	await page.evaluate(() => chrome.storage.session.remove('session:userKey'));
	await expect(field('Master-Passwort')).toBeVisible();

	await field('Master-Passwort').fill(PASSWORD);
	await button('Entsperren').click();
	await button('Links prüfen').click();
	await expect(
		text('Die Prüfung wurde gestoppt. Gespeicherte Ergebnisse bleiben')
	).toBeVisible();
	await expect(count('Alle 3 antworten')).toBeVisible();
	await expect(text('1 Lesezeichen ist noch nicht geprüft')).toBeVisible();
	expect(await kept()).toEqual(['a', 'b', 'slow']);
	// What it asks first, not what arrives first: `slow` still has an open connection,
	// which can overtake
	const first = context.waitForEvent('request');
	await button('Erneut prüfen').click();
	expect((await first).url()).toBe('http://waits.example/');
	await button('Stopp').click();
});

test('leaves the rows in their place while results arrive', async () => {
	test.setTimeout(60_000);
	await openLinks({
		a: 'http://gone.example/a',
		b: 'http://gone.example/b',
		c: 'http://c.example/',
		d: 'http://gone.example/d',
		// The answer of the first one ends a step, that of the second one the run
		slow1: 'http://slow.example/1',
		slow2: 'http://slow.example/2',
	});
	await page.evaluate(() => {
		const gone = { state: 'gone', status: 404, at: 1 };
		return chrome.storage.local.set({
			links: { b: gone, c: gone, d: gone },
		});
	});
	await toggle();
	const rows = () =>
		page
			.locator('li [data-title]')
			.evaluateAll((titles) =>
				titles.map((title) => title.textContent.trim().slice(-1))
			);
	const last = button('Löschen: Seite d');
	const top = async () => (await last.boundingBox())!.y;
	await expect.poll(rows).toEqual(['b', 'c', 'd']);

	await button('Erneut prüfen').click();
	await expect(button('Stopp')).toBeVisible();
	await last.focus();
	const before = await top();
	await expect.poll(rows, { timeout: 14_000 }).toEqual(['b', 'c', 'd', 'a']);
	await expect(button('Stopp')).toBeVisible();
	await expect(
		page.getByRole('listitem').filter({ hasText: 'Seite c' })
	).toContainText('antwortet wieder');
	await expect(last).toBeFocused();
	expect(await top()).toBe(before);

	// Nor when the run ends
	await expect(count('3 von 6 antworten nicht')).toBeVisible({
		timeout: 14_000,
	});
	expect(await rows()).toEqual(['b', 'c', 'd', 'a']);
	await expect(last).toBeFocused();
	expect(await top()).toBe(before);

	// One whose result goes, as after a change of the entry, comes back at the end
	const setResults = (names: string) =>
		page.evaluate((names) => {
			const gone = { state: 'gone', status: 404, at: 1 };
			return chrome.storage.local.set({
				links: Object.fromEntries([...names].map((id) => [id, gone])),
			});
		}, names);
	await setResults('acd');
	await expect.poll(rows).toEqual(['c', 'd', 'a']);
	await setResults('abcd');
	await expect.poll(rows).toEqual(['c', 'd', 'a', 'b']);

	await button('Einstellungen').click();
	await button('Links prüfen').click();
	await expect.poll(rows).toEqual(['a', 'b', 'c', 'd']);
});

test('says that it is offline instead of a list of dead links', async () => {
	await openLinks({ a: 'http://silent.example/', b: 'http://b.example/' });
	await toggle();
	await context.setOffline(true);
	await button('Jetzt prüfen').click();
	await expect(
		text('Du bist offline. Gespeicherte Ergebnisse bleiben')
	).toBeVisible();
	expect(asked).toEqual([]);
	expect(await stored()).toBeUndefined();
	await context.setOffline(false);
	await button('Jetzt prüfen').click();
	await expect(count('1 von 2 antwortet nicht')).toBeVisible();
});

test('claims no more than it knows about a single bookmark', async () => {
	await openLinks({ a: 'http://sometimes.example/' });
	await toggle();
	isDown = true;
	await button('Jetzt prüfen').click();
	await expect(text('Keine Adresse hat geantwortet.')).toBeVisible();
	expect(await stored()).toBeUndefined();
	isDown = false;
	await button('Jetzt prüfen').click();
	await expect(count('Das geprüfte Lesezeichen antwortet')).toBeVisible();
});

test('tells the pages neither who asks nor from where', async () => {
	await openLinks({
		gone: 'http://gone.example/',
		moved: 'http://moved.example/',
		// The extension of the test has no access there
		closed: 'https://a.example/',
	});
	const visit = await context.newPage();
	await visit.goto('http://gone.example/');
	await visit.goto('http://gone.example/');
	expect(headersSeen.at(-1)!.cookie).toBe('id=visitor');
	await visit.close();
	headersSeen = [];
	asked = [];
	secure = 0;

	await toggle();
	await button('Jetzt prüfen').click();
	await expect(count('3 von 3 antworten nicht')).toBeVisible();
	expect(asked.sort()).toEqual([
		'GET gone/',
		'GET gone/there',
		'GET moved/',
		'HEAD gone/',
		'HEAD gone/there',
		'HEAD moved/',
	]);
	for (const headers of headersSeen) {
		expect(Object.keys(headers)).not.toContain('origin');
		expect(Object.keys(headers)).not.toContain('referer');
		expect(Object.keys(headers)).not.toContain('cookie');
		expect(JSON.stringify(headers)).not.toContain(extensionId);
	}
	// With its origin, if it was asked at all
	expect(secure).toBe(0);
});

test('is off once the access is taken back in the browser', async () => {
	await openLinks({ a: 'http://a.example/' });
	await toggle();
	await expect(allow()).toBeChecked();
	// Without an event: at the next look
	await page.evaluate(() => (localStorage.fake = '[]'));
	await button('Einstellungen').click();
	await button('Links prüfen').click();
	await expect(allow()).not.toBeChecked();
});

for (const kind of ['chromium', 'firefox'] as const)
	test(`leaves the access to the server alone, as in ${kind}`, async () => {
		const line = await Line.open();
		await launch(kind);
		const origin = 'http://localhost/*';
		const granted = () =>
			page.evaluate(
				() => JSON.parse(localStorage.getItem('fake')!) as string[]
			);
		const connect = async () => {
			const email = `${crypto.randomUUID()}@example.com`;
			await signIn(line.origin, 'sign-up', email);
			await startSetup(page);
			await page
				.getByRole('radio', { name: 'Eigener Server' })
				.check({ force: true });
			await button('Weiter').click();
			await field('Server-Adresse').fill(line.origin);
			await button('Weiter').click();
			await field('E-Mail').fill(email);
			await field('Login-Passwort').fill(LOGIN_PASSWORD);
			await button('Anmelden').click();
			await field('Master-Passwort').fill(PASSWORD);
			await field('Wiederholen').fill(PASSWORD);
			await button('Weiter').click();
			await readRecoveryKey(page);
			await text('Ich habe den Key an einem sicheren Ort').click();
			await button('WireLock öffnen').click();
		};
		const syncs = async () => {
			line.paths.length = 0;
			await seedNothing();
			await expect.poll(() => line.paths).toContain('/api/v1/sync');
			await expect(text('Synchron')).toBeVisible();
		};
		// As a page which has just opened asks for it
		const seedNothing = () =>
			page.evaluate(() =>
				chrome.runtime.sendMessage({ type: 'startSync', force: true })
			);

		// Connected before
		await connect();
		await button('Links prüfen').click();
		await toggle();
		await expect(allow()).toBeChecked();
		await toggle();
		await expect(allow()).not.toBeChecked();
		expect(await granted()).toEqual([origin]);
		await expect(alertOf(page)).toHaveCount(0);
		await syncs();

		// Connected while it was on: Firefox has kept only the access to all
		await page.evaluate(
			(all) => (localStorage.fake = JSON.stringify(all)),
			['http://*/*', 'https://*/*']
		);
		await page.reload();
		await expect(allow()).toBeChecked();
		await toggle();
		await expect(allow()).not.toBeChecked();
		expect(await granted()).toEqual([origin]);
		await syncs();

		// Refused then: never in silence
		await toggle();
		await page.evaluate(
			(all) => (localStorage.fake = JSON.stringify(all)),
			['http://*/*', 'https://*/*']
		);
		await answers(false);
		await toggle();
		await expect(alertOf(page)).toContainText('deinen Server nicht mehr');
		await answers(true);
		await button('Zugriff erlauben').click();
		await expect(alertOf(page)).toHaveCount(0);
		await expect(
			page.getByRole('heading', { name: 'Links prüfen', level: 1 })
		).toBeFocused();
		expect(await granted()).toEqual([origin]);

		// Taken back in the browser: the notice names the cause
		await button('Einstellungen').click();
		await page.evaluate(() => (localStorage.fake = '[]'));
		line.cut();
		await seedNothing();
		const notice = page.locator('[data-notice]');
		await expect(notice).toContainText(
			'WireLock darf deinen Server nicht aufrufen',
			{ timeout: 20_000 }
		);
		await expect(text('Abgleich gestört').first()).toBeVisible();
		// The view of the check shows it itself
		await button('Links prüfen').click();
		await expect(button('Zugriff erlauben')).toHaveCount(1);
		await expect(notice).toHaveCount(0);
		await button('Einstellungen').click();
		const popup = await openPopup(context, extensionId);
		await expect(popup.locator('[data-notice]')).toContainText(
			'WireLock darf deinen Server nicht aufrufen'
		);
		await expect(
			popup
				.locator('[data-notice]')
				.getByRole('button', { name: 'Vollseite öffnen' })
		).toBeVisible();
		await popup.close();
		line.mend();
		await button('Zugriff erlauben').click();
		await expect(page.locator('h1')).toBeFocused();
		await expect(notice).toHaveCount(0);
		expect(await granted()).toEqual([origin]);
		await syncs();
		await button('Links prüfen').click();

		// Signed out while it is on: the check goes on
		await toggle();
		await expect(allow()).toBeChecked();
		await button('Einstellungen').click();
		await button('Abmelden').click();
		await page
			.getByRole('dialog')
			.getByRole('button', { name: 'Abmelden' })
			.click();
		await createVault(page);
		await button('Links prüfen').click();
		await expect(allow()).toBeChecked();
		expect((await granted()).sort()).toEqual(['http://*/*', 'https://*/*']);
		line.close();
	});
