// Only the last one in front: the popup closes as soon as another tab is active
export async function openTabs(urls: string[]): Promise<void> {
	for (const [i, url] of urls.entries())
		await browser.tabs.create({ url, active: i === urls.length - 1 });
}
