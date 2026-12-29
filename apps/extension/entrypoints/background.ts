import { contextMenu as de } from '@@/locales/de.json';
import { contextMenu as en } from '@@/locales/en.json';
import { dropBookmarks } from '@@/utils/browserBookmarks';
import { dropResults } from '@@/utils/linkCheck';
import { language, resolveLanguage } from '@@/utils/preferences';
import {
	END_PASSKEY_WAY,
	OPEN_PASSKEY_TAB,
	TAKE_PASSKEY_WAY,
	TAKE_QUICK_SAVE,
	canSave,
	contextMenuItem,
	withoutWaiting,
	type PasskeyWay,
	type Waiting,
} from '@@/utils/quickSave';
import { report } from '@@/utils/report';
import { SESSION_ALARM, SESSION_KEY, onSessionAlarm } from '@@/utils/session';
import { startSyncing } from '@@/utils/syncRunner';
import { TRASH_ALARM, purgeExpired } from '@@/utils/trash';
import { startRenewing } from '@@/utils/wirecloud';

// An alarm which is there keeps its time: the background starts often
async function setTrashAlarm(): Promise<void> {
	if (await browser.alarms.get(TRASH_ALARM)) return;
	await browser.alarms.create(TRASH_ALARM, {
		delayInMinutes: 1,
		periodInMinutes: 720,
	});
}

const MENU = 'save';
const MENU_CHOOSE = 'save-choose';
const MENU_TABS = 'save-tabs';

// The browser stores the titles: they never name a folder or vault
async function buildMenu(): Promise<void> {
	const shown = await contextMenuItem.getValue();
	const locale = resolveLanguage(
		await language.getValue(),
		navigator.language
	);
	const text = locale === 'de' ? de : en;
	await browser.contextMenus.removeAll();
	if (!shown) return;
	for (const item of [
		{ id: MENU, title: text.save },
		{ id: 'save-default', title: text.defaultFolder, parentId: MENU },
		{ id: MENU_CHOOSE, title: text.otherFolder, parentId: MENU },
		{ id: 'save-line', type: 'separator' as const, parentId: MENU },
		{ id: MENU_TABS, title: text.allTabs, parentId: MENU },
	])
		browser.contextMenus.create({ ...item, contexts: ['page', 'link'] });
}

// One after the other: two at once would create the same items twice
let building = Promise.resolve();
const rebuildMenu = () =>
	void (building = building.then(buildMenu).catch(report));

const EXPIRES_MS = 60_000;
// The timer clears the memory; the clock also counts while the computer sleeps
const isFresh = ({ at }: { at: number }) => Date.now() - at <= EXPIRES_MS;
// Until the popup asks for it; in memory only. `isUnlocked`: a passkey has just opened
// WireLock for it, so it goes when the user locks.
let pending: { waiting: Waiting; at: number; isUnlocked: boolean } | undefined;

function takePending(): Waiting | null {
	const taken = pending;
	pending = undefined;
	return taken && isFresh(taken) ? taken.waiting : null;
}

// Until the tab opened for the passkey asks for it; in memory only. The tab keeps what
// waits during its prompt, and the 60 seconds start anew when it hands that back.
let passkeyTab:
	| { id: Promise<number | undefined>; way: PasskeyWay; at: number }
	| undefined;

async function createPasskeyTab(windowId: number): Promise<number | undefined> {
	const url = browser.runtime.getURL('/app.html#passkey');
	const beside = async () => {
		const [from] = await browser.tabs.query({ active: true, windowId });
		// Closing the tab leads back to its opener
		const openerTabId = from?.id;
		return browser.tabs.create({ url, windowId, openerTabId });
	};
	// That window may be closed, or a private one
	const tab = await beside().catch(() => browser.tabs.create({ url }));
	await browser.windows.update(tab.windowId, { focused: true }).catch(report);
	return tab.id;
}

async function openPasskeyTab(way: PasskeyWay): Promise<void> {
	const id = createPasskeyTab(way.windowId);
	const opened = { id, way, at: Date.now() };
	passkeyTab = opened;
	setTimeout(() => (opened.way = withoutWaiting(way)), EXPIRES_MS);
	try {
		await id;
	} catch (error) {
		if (passkeyTab === opened) passkeyTab = undefined;
		throw error;
	}
}

async function takePasskeyWay(tabId?: number): Promise<PasskeyWay | null> {
	const taken = passkeyTab;
	const id = await taken?.id;
	if (!taken || taken !== passkeyTab || id !== tabId) return null;
	passkeyTab = undefined;
	return isFresh(taken) ? taken.way : withoutWaiting(taken.way);
}

async function endPasskeyWay(tabId: number, way: PasskeyWay): Promise<void> {
	// First: a popup closes when the tab below it changes
	await browser.tabs.remove(tabId).catch(report);
	await handOver(way.waiting, way.windowId, true);
}

const quickSave = (
	title: string | undefined,
	url: string | undefined,
	choose: boolean,
	windowId?: number
) =>
	handOver(
		canSave(url) ? { title: title || url, url, choose } : undefined,
		windowId
	);

// `windowId`: where the user was. `isUnlocked`: they may be elsewhere now.
async function handOver(
	waiting?: Waiting,
	windowId?: number,
	isUnlocked = false
): Promise<void> {
	const handed = waiting && { waiting, at: Date.now(), isUnlocked };
	pending = handed;
	setTimeout(() => {
		if (pending === handed) pending = undefined;
	}, EXPIRES_MS);
	try {
		// Before anything else is awaited: Firefox wants the user's click
		await browser.action.openPopup(isUnlocked ? { windowId } : undefined);
	} catch {
		try {
			await browser.windows.create({
				type: 'popup',
				url:
					browser.runtime.getURL('/popup.html') +
					(windowId === undefined ? '' : `?window=${windowId}`),
				width: 380,
				height: 640,
			});
		} catch (error) {
			// Must not come up in a popup which is opened later
			pending = undefined;
			throw error;
		}
	}
}

export default defineBackground(() => {
	startSyncing();
	startRenewing();
	browser.alarms.onAlarm.addListener((alarm) => {
		// Session expired: lock the vault
		if (alarm.name === SESSION_ALARM) void onSessionAlarm();
		if (alarm.name === TRASH_ALARM) void purgeExpired().catch(report);
	});
	const start = () => void setTrashAlarm().catch(report);
	start();
	void dropBookmarks().catch(report);
	// Firefox forgets alarms when it quits, and only this wakes the background
	browser.runtime.onStartup.addListener(start);

	browser.runtime.onInstalled.addListener(rebuildMenu);
	browser.runtime.onStartup.addListener(rebuildMenu);
	contextMenuItem.watch(rebuildMenu);
	language.watch(rebuildMenu);
	browser.contextMenus.onClicked.addListener((info, tab) => {
		// Only Firefox knows the text of a link
		const { linkText } = info as { linkText?: string };
		const choose = info.menuItemId === MENU_CHOOSE;
		void (
			info.menuItemId === MENU_TABS
				? handOver({ tabs: true }, tab?.windowId)
				: info.linkUrl
					? quickSave(linkText, info.linkUrl, choose, tab?.windowId)
					: quickSave(tab?.title, tab?.url, choose, tab?.windowId)
		).catch(report);
	});
	browser.commands.onCommand.addListener((command, tab) => {
		if (command === 'save-page')
			void quickSave(tab?.title, tab?.url, false, tab?.windowId).catch(
				report
			);
	});
	browser.storage.onChanged.addListener((changes, area) => {
		void dropResults(changes).catch(report);
		if (area !== 'session') return;
		// eslint-disable-next-line security/detect-object-injection -- a constant key
		const session = changes[SESSION_KEY];
		if (!session || session.newValue != null) return;
		passkeyTab = undefined;
		if (pending?.isUnlocked) pending = undefined;
	});
	browser.runtime.onMessage.addListener(
		(
			message: { type?: string; way?: PasskeyWay },
			sender,
			sendResponse
		) => {
			if (sender.id !== browser.runtime.id) return;
			const { type, way } = message;
			const tabId = sender.tab?.id;
			if (type === TAKE_QUICK_SAVE) sendResponse(takePending());
			if (type === END_PASSKEY_WAY && way && tabId !== undefined)
				void endPasskeyWay(tabId, way).catch(report);
			// For these two the answer comes later
			if (type === OPEN_PASSKEY_TAB && way) {
				openPasskeyTab(way).then(
					() => sendResponse(true),
					(error: unknown) => {
						report(error);
						sendResponse(false);
					}
				);
				return true;
			}
			if (type !== TAKE_PASSKEY_WAY) return;
			takePasskeyWay(tabId).then(sendResponse, () => sendResponse(null));
			return true;
		}
	);
});
