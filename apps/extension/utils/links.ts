import { notify } from './toast';
import { normalizeUrl } from './items';

// From this many links on, opening them all asks first
export const ASK_FROM = 11;

export type OpenIn = 'tab' | 'window' | 'private';

// Only the last one comes to the front, and only if all others did open: the
// popup closes with it, together with a message about the missing ones
async function openTabs(urls: (string | null)[]): Promise<number> {
	let opened = 0;
	for (const [i, url] of urls.entries()) {
		if (!url) continue;
		const active = i === urls.length - 1 && opened === i;
		try {
			await browser.tabs.create({ url, active });
			opened++;
		} catch {
			// Refused by the browser; the others still open
		}
	}
	return opened;
}

async function openWindow(
	urls: string[],
	incognito: boolean,
	focused: boolean
): Promise<number> {
	if (urls.length === 0) return 0;
	try {
		// One call: the popup may close with the new window
		await browser.windows.create({
			url: urls,
			incognito,
			...(!focused && { focused }),
		});
		return urls.length;
	} catch {
		// One address refuses the whole window: add them one by one
		let windowId: number | undefined;
		let opened = 0;
		for (const url of urls) {
			try {
				if (windowId === undefined)
					windowId = (
						await browser.windows.create({
							url,
							incognito,
							focused: false,
						})
					)?.id;
				else await browser.tabs.create({ windowId, url });
				opened++;
			} catch {
				// Refused by the browser
			}
		}
		return opened;
	}
}

// The one way to open saved addresses: none which would run script, also not
// from old entries
export async function openLinks(
	urls: string[],
	where: OpenIn,
	t: (key: string) => string
): Promise<void> {
	const allowed = urls.map(normalizeUrl);
	const some = allowed.filter((url): url is string => url !== null);
	const opened =
		where === 'tab'
			? await openTabs(allowed)
			: await openWindow(
					some,
					where === 'private',
					some.length === urls.length
				);
	if (opened < urls.length)
		notify({
			title: t(opened ? 'openMenu.skipped' : 'openMenu.failed'),
			type: 'error',
		});
}
