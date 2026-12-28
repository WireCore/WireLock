import { contextMenu as de } from '@@/locales/de.json';
import { contextMenu as en } from '@@/locales/en.json';
import { dropBookmarks } from '@@/utils/browserBookmarks';
import { language, resolveLanguage } from '@@/utils/preferences';
import {
	TAKE_QUICK_SAVE,
	canSave,
	contextMenuItem,
	type Waiting,
} from '@@/utils/quickSave';
import { report } from '@@/utils/report';
import { SESSION_ALARM, onSessionAlarm } from '@@/utils/session';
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
// Until the popup asks for it; in memory only
let pending: { waiting: Waiting; at: number } | undefined;

function takePending(): Waiting | null {
	const taken = pending;
	pending = undefined;
	return taken && Date.now() - taken.at <= EXPIRES_MS ? taken.waiting : null;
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

// `windowId`: where the user was
async function handOver(waiting?: Waiting, windowId?: number): Promise<void> {
	pending = waiting && { waiting, at: Date.now() };
	try {
		// Before anything else is awaited: Firefox wants the user's click
		await browser.action.openPopup();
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
	browser.runtime.onMessage.addListener(
		(message: { type?: string }, sender, sendResponse) => {
			if (
				sender.id === browser.runtime.id &&
				message.type === TAKE_QUICK_SAVE
			)
				sendResponse(takePending());
		}
	);
});
