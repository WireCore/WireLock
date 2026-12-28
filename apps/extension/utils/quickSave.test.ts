import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import background from '../entrypoints/background';
import type { ReadableItem } from '../types/items';
import { folder } from '../test/pages';
import { language } from './preferences';
import {
	canSave,
	contextMenuItem,
	defaultPlace,
	isOtherPlace,
	takeQuickSave,
} from './quickSave';

const PAGE = { title: 'Worker threads', url: 'https://nodejs.org/api' };
const LINK = 'https://example.com/linked';

type Click = (info: object, tab?: object) => void;
type Command = (command: string, tab?: object) => void;

let menu: {
	id: string;
	title?: string;
	parentId?: string;
	contexts: string[];
}[];
let click: Click;
let command: Command;
const openPopup = vi.fn();
const createWindow = vi.fn();

// Starts the background, with what the fake browser lacks
async function start() {
	menu = [];
	vi.spyOn(fakeBrowser.contextMenus, 'create').mockImplementation(((
		item: (typeof menu)[number]
	) => {
		if (menu.some((i) => i.id === item.id)) throw new Error('duplicate');
		menu.push(item);
	}) as never);
	vi.spyOn(fakeBrowser.contextMenus, 'removeAll').mockImplementation(
		async () => void (menu = [])
	);
	vi.spyOn(
		fakeBrowser.contextMenus.onClicked,
		'addListener'
	).mockImplementation(((listener: Click) => (click = listener)) as never);
	vi.spyOn(fakeBrowser.commands.onCommand, 'addListener').mockImplementation(
		((listener: Command) => (command = listener)) as never
	);
	vi.spyOn(fakeBrowser.action, 'openPopup').mockImplementation(openPopup);
	vi.spyOn(fakeBrowser.windows, 'create').mockImplementation(createWindow);
	vi.spyOn(fakeBrowser.runtime, 'getURL').mockImplementation(
		(path: string) => `chrome-extension://id${path}`
	);
	background.main();
	await fakeBrowser.runtime.onInstalled.trigger({
		reason: 'install',
	} as never);
}

// The answer of the background to a message, as the browser passes it on
async function ask(
	sender: object = { id: fakeBrowser.runtime.id },
	message: object = { type: 'takeQuickSave' }
) {
	const answer = vi.fn();
	await (
		fakeBrowser.runtime.onMessage as unknown as {
			trigger: (...args: unknown[]) => Promise<unknown>;
		}
	).trigger(message, sender, answer);
	return answer.mock.calls.map(([value]) => value as unknown);
}

beforeEach(() => {
	fakeBrowser.reset();
	openPopup.mockReset().mockResolvedValue(undefined);
	createWindow.mockReset().mockResolvedValue({});
	vi.stubGlobal('navigator', { language: 'de-DE', locks: navigator.locks });
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('the context menu', () => {
	// Without the line between them
	const titles = () => menu.flatMap((i) => i.title ?? []);
	const GERMAN = [
		'In WireLock speichern',
		'Standardordner',
		'Anderer Ordner',
		'Alle Tabs speichern',
	];

	it('offers the default folder, another one and all tabs, on pages and links', async () => {
		await start();
		await vi.waitFor(() => expect(titles()).toEqual(GERMAN));
		const [parent, ...children] = menu;
		for (const child of children) expect(child.parentId).toBe(parent.id);
		for (const item of menu)
			expect(item.contexts).toEqual(['page', 'link']);
	});

	it('follows the setting', async () => {
		await contextMenuItem.setValue(false);
		await start();
		await new Promise((done) => setTimeout(done));
		expect(menu).toEqual([]);
		await contextMenuItem.setValue(true);
		await vi.waitFor(() => expect(titles()).toEqual(GERMAN));
		await contextMenuItem.setValue(false);
		await vi.waitFor(() => expect(menu).toEqual([]));
	});

	it('follows the language, also when it changes twice at once', async () => {
		await start();
		await Promise.all([language.setValue('de'), language.setValue('en')]);
		await vi.waitFor(() =>
			expect(titles()).toEqual([
				'Save to WireLock',
				'Default folder',
				'Another folder',
				'Save all tabs',
			])
		);
	});

	it('is there again after the browser starts', async () => {
		await start();
		await vi.waitFor(() => expect(menu).toHaveLength(5));
		menu = [];
		await fakeBrowser.runtime.onStartup.trigger();
		await vi.waitFor(() => expect(titles()).toEqual(GERMAN));
	});
});

describe('a quick save', () => {
	const choose = (item: number, info: object = {}, tab: object = PAGE) =>
		click({ menuItemId: menu[item].id, ...info }, tab);

	beforeEach(async () => {
		await start();
		await vi.waitFor(() => expect(menu).toHaveLength(5));
	});

	it('hands the page over once and opens the popup', async () => {
		choose(1);
		expect(openPopup).toHaveBeenCalledOnce();
		expect(await ask()).toEqual([{ ...PAGE, choose: false }]);
		expect(await ask()).toEqual([null]);
	});

	it('knows when another folder was asked for', async () => {
		choose(2);
		expect(await ask()).toEqual([{ ...PAGE, choose: true }]);
	});

	it('hands over that all tabs of the window are wanted, once', async () => {
		choose(4, {}, { url: 'chrome://newtab/', windowId: 7 });
		expect(openPopup).toHaveBeenCalledOnce();
		expect(await ask()).toEqual([{ tabs: true }]);
		expect(await ask()).toEqual([null]);
	});

	it('takes a link with its text, else its address', async () => {
		choose(1, { linkUrl: LINK, linkText: 'Linked' });
		expect(await ask()).toEqual([
			{ title: 'Linked', url: LINK, choose: false },
		]);
		choose(1, { linkUrl: LINK });
		expect(await ask()).toEqual([
			{ title: LINK, url: LINK, choose: false },
		]);
	});

	it('works by shortcut without the context menu', async () => {
		await contextMenuItem.setValue(false);
		await vi.waitFor(() => expect(menu).toEqual([]));
		command('other', PAGE);
		expect(openPopup).not.toHaveBeenCalled();
		command('save-page', PAGE);
		expect(openPopup).toHaveBeenCalledOnce();
		expect(await ask()).toEqual([{ ...PAGE, choose: false }]);
	});

	it('answers only the extension, and only its question', async () => {
		choose(1);
		expect(await ask({ id: 'another-extension' })).toEqual([]);
		expect(await ask({})).toEqual([]);
		expect(await ask(undefined, { type: 'other' })).toEqual([]);
		expect(await ask()).toEqual([{ ...PAGE, choose: false }]);
	});

	it('expires after 60 seconds', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		choose(1);
		vi.advanceTimersByTime(60_001);
		expect(await ask()).toEqual([null]);
	});

	it('only opens the popup for what cannot be saved', async () => {
		choose(1);
		choose(1, {}, { title: 'New tab', url: 'chrome://newtab/' });
		expect(openPopup).toHaveBeenCalledTimes(2);
		// Nor is the page before it still there
		expect(await ask()).toEqual([null]);
	});

	it('opens a small window where the browser refuses the popup', async () => {
		openPopup.mockRejectedValue(new Error('no window'));
		choose(1);
		await vi.waitFor(() =>
			expect(createWindow).toHaveBeenCalledWith({
				type: 'popup',
				url: 'chrome-extension://id/popup.html',
				width: 380,
				height: 640,
			})
		);
		expect(await ask()).toEqual([{ ...PAGE, choose: false }]);
	});

	it.each([
		['a page', 1, PAGE.url],
		['all tabs', 4, PAGE.url],
		['nothing', 1, 'chrome://newtab/'],
	])(
		'tells that window which one it was called from, also with %s',
		async (_, item, url) => {
			openPopup.mockRejectedValue(new Error('no window'));
			choose(item, {}, { url, windowId: 7 });
			await vi.waitFor(() =>
				expect(createWindow).toHaveBeenCalledWith(
					expect.objectContaining({
						url: 'chrome-extension://id/popup.html?window=7',
					})
				)
			);
		}
	);

	it('leaves no trace in the storage, the menu or the console', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		openPopup.mockRejectedValue(new Error('no window'));
		createWindow.mockRejectedValue(new Error('no window'));
		choose(1);
		await vi.waitFor(() => expect(log).toHaveBeenCalled());
		const { local, session, sync } = fakeBrowser.storage;
		const kept = JSON.stringify([
			await Promise.all([local, session, sync].map((a) => a.get(null))),
			menu,
			log.mock.calls.map(String),
			createWindow.mock.calls,
		]);
		expect(kept).not.toContain('nodejs.org');
		expect(kept).not.toContain(PAGE.title);
		// It was not shown, so it must not come up later
		expect(await ask()).toEqual([null]);
	});
});

it('takeQuickSave has nothing when the background does not answer', async () => {
	expect(await takeQuickSave()).toBeNull();
});

describe('canSave', () => {
	beforeEach(() => {
		vi.spyOn(fakeBrowser.runtime, 'getURL').mockImplementation(
			(path: string) => `chrome-extension://id${path}`
		);
	});

	it.each([
		undefined,
		'',
		'chrome://newtab/',
		'edge://newtab/',
		'about:blank',
		'about:home',
		'about:newtab',
		'javascript:alert(1)',
		'data:text/html,x',
		'chrome-extension://id/app.html#trash',
		'chrome-extension://id/popup.html',
	])('refuses %s', (url) => {
		expect(canSave(url)).toBe(false);
	});

	it.each(['https://example.com/', 'chrome-extension://other/page.html'])(
		'allows %s',
		(url) => {
			expect(canSave(url)).toBe(true);
		}
	);
});

describe('defaultPlace', () => {
	const vaults = ['a', 'b'].map((id) => ({ id, name: id, size: 0 }));
	const items = [{ ...folder('f'), vaultId: 'b' }] as ReadableItem[];

	it.each([
		['nothing chosen', null, { vaultId: 'a', parentId: null }],
		[
			'a folder',
			{ vaultId: 'b', parentId: 'f' },
			{ vaultId: 'b', parentId: 'f' },
		],
		[
			'a folder which is gone',
			{ vaultId: 'b', parentId: 'gone' },
			{ vaultId: 'b', parentId: null },
		],
		[
			'a folder which is in another vault now',
			{ vaultId: 'a', parentId: 'f' },
			{ vaultId: 'b', parentId: 'f' },
		],
		[
			'a folder whose old vault is gone',
			{ vaultId: 'gone', parentId: 'f' },
			{ vaultId: 'b', parentId: 'f' },
		],
		[
			'a vault which is gone with its folder',
			{ vaultId: 'gone', parentId: 'gone' },
			{ vaultId: 'a', parentId: null },
		],
	])('%s', (_, stored, expected) => {
		expect(defaultPlace(vaults, items, stored)).toEqual(expected);
	});

	describe('never leads into a shared vault which was not chosen', () => {
		const team = {
			id: 'team',
			name: 'Team',
			size: 0,
			shared: true as const,
		};
		const own = { id: 'a', name: 'a', size: 0 };
		const inTeam = [{ ...folder('f'), vaultId: 'team' }] as ReadableItem[];

		it.each([
			['its folder is there now', [own, team], { vaultId: 'a' }],
			['its vault is shared now', [own, team], { vaultId: 'team' }],
			[
				'its folder is in another shared one now',
				[own, team, { ...team, id: 'b' }],
				{ vaultId: 'b', shared: true as const },
			],
		])('%s', (_, vaults, chosen) => {
			const stored = { ...chosen, parentId: 'f' };
			const place = defaultPlace(vaults, inTeam, stored);
			expect(place).toMatchObject({ parentId: null });
			expect(place.vaultId).not.toBe('team');
			// The form opens with the notice, and saves nothing at once
			expect(isOtherPlace(place, stored)).toBe(true);
		});

		it('but stays in the one which was', () => {
			const stored = {
				...{ vaultId: 'team', parentId: 'f' },
				shared: true as const,
			};
			const place = defaultPlace([own, team], inTeam, stored);
			expect(place).toEqual({ vaultId: 'team', parentId: 'f' });
			expect(isOtherPlace(place, stored)).toBe(false);
		});
	});
});
