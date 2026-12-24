export type PageView = 'entries' | 'settings' | 'recover' | 'new'; // app.html#<view>

// Focuses an open app tab, else opens a new one; closes the popup
export async function openPage(view?: PageView): Promise<void> {
	const page = browser.runtime.getURL('/app.html');
	const url = view ? `${page}#${view}` : page;
	const tab = (await browser.tabs.query({})).find((t) =>
		t.url?.startsWith(page)
	);
	if (tab?.id === undefined) await browser.tabs.create({ url });
	else {
		await browser.tabs.update(tab.id, {
			active: true,
			...(view && { url }),
		});
		await browser.windows.update(tab.windowId, { focused: true });
	}
	if (location.pathname === '/popup.html') window.close();
}
