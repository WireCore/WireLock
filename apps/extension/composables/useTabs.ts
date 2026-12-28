import { randomId } from '@wirelock/core';
import type { Bookmark, Folder } from '../types/items';
import { readable, shortUrl } from '../utils/items';
import { canSave } from '../utils/quickSave';
import { urlKey } from '../utils/url';
import { useItems } from './useItems';

export interface OpenTab {
	id: number;
	title: string;
	url: string;
	// In any open vault
	isSaved: boolean;
}

// What can be saved of this window, or of the one with the id: each address once,
// in the order of the tabs
async function readTabs(windowId?: number): Promise<OpenTab[]> {
	const known = new Set(
		readable(useItems().items.value).flatMap((i) =>
			i.type === 'bookmark' ? urlKey(i.url) : []
		)
	);
	const tabs = await browser.tabs.query(
		windowId === undefined ? { currentWindow: true } : { windowId }
	);
	const found = new Map<string, OpenTab>();
	for (const { id, url, title } of tabs) {
		// No extension can open pages of Firefox again
		if (!canSave(url) || url.startsWith('about:')) continue;
		const key = urlKey(url);
		if (!found.has(key))
			found.set(key, {
				id: id!,
				title: title?.trim() || shortUrl(url),
				url,
				isSaved: known.has(key),
			});
	}
	return [...found.values()];
}

// Into a new folder at the top of the vault: all in one write or nothing. Returns how
// many bookmarks that made.
async function saveTabs(
	tabs: OpenTab[],
	name: string,
	vaultId: string
): Promise<number> {
	const now = Date.now();
	const folder: Folder = {
		...{ id: randomId(), vaultId, parentId: null },
		...{ type: 'folder', name: name.trim(), createdAt: now },
	};
	const bookmarks = tabs.map(({ title, url }, i): Bookmark => ({
		...{ id: randomId(), vaultId, parentId: folder.id },
		...{ type: 'bookmark', title, url },
		// The lists sort by it
		createdAt: now - tabs.length + i,
	}));
	await useItems().addAll([folder, ...bookmarks], []);
	return bookmarks.length;
}

export const useTabs = () => ({ readTabs, saveTabs });
