// Focuses an open app tab, else opens a new one; closes the popup.
// `view`: app.html#<view>
export async function openPage(
	view?:
		| 'settings'
		| 'trash'
		| 'transfer'
		| 'setup'
		| 'recover'
		| 'help'
		| 'signin'
		| 'conflicts'
		| 'keys'
): Promise<void> {
	const page = browser.runtime.getURL('/app.html');
	const url = view ? `${page}#${view}` : page;
	const tab = (await browser.tabs.query({})).find((t) =>
		t.url?.startsWith(page)
	);
	// False if there is no tab, or it closed meanwhile
	const focused =
		tab?.id !== undefined &&
		(await browser.tabs
			.update(tab.id, { active: true, ...(view && { url }) })
			.then(() => browser.windows.update(tab.windowId, { focused: true }))
			.then(
				() => true,
				() => false
			));
	if (!focused) await browser.tabs.create({ url });
	if (location.pathname === '/popup.html') window.close();
}
