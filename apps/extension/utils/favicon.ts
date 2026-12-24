// The website icon which Chrome has cached; Firefox has no such cache and so
// no permission for it
export function faviconUrl(pageUrl: string): string | null {
	const permissions: string[] =
		browser.runtime.getManifest().permissions ?? [];
	if (!permissions.includes('favicon') || !/^https?:\/\//i.test(pageUrl))
		return null;
	const query = `pageUrl=${encodeURIComponent(pageUrl)}&size=32`;
	// Not one of the pages which WXT knows
	return browser.runtime.getURL(`/_favicon/?${query}` as '/popup.html');
}
