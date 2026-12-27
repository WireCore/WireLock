// Saving from the context menu or by shortcut: the background hands the page to
// the popup. It is in memory only, never in a storage area or an address.
import { storage } from 'wxt/utils/storage';
import type { Place, ReadableItem, Vault } from '../types/items';
import { normalizeUrl } from './items';

export interface QuickSave {
	title: string;
	url: string;
	// Asks for the folder instead of taking the default one
	choose: boolean;
}

export const TAKE_QUICK_SAVE = 'takeQuickSave';

export const contextMenuItem = storage.defineItem<boolean>(
	'local:contextMenu',
	{ fallback: true }
);
// Per device, only ids
export const defaultPlaceItem = storage.defineItem<Place>('local:defaultPlace');

const NEW_TAB = /^((chrome|edge):\/\/newtab|about:(newtab|blank|home))/;

export const canSave = (url?: string): url is string =>
	!!url &&
	normalizeUrl(url) !== null &&
	!NEW_TAB.test(url) &&
	// The full page, or the popup in a window of its own
	!url.startsWith(browser.runtime.getURL('/'));

// The background gives it away once
export async function takeQuickSave(): Promise<QuickSave | null> {
	try {
		const answer: QuickSave | undefined = await browser.runtime.sendMessage(
			{ type: TAKE_QUICK_SAVE }
		);
		return answer ?? null;
	} catch {
		return null;
	}
}

// Where `stored` puts a new entry: into its folder, also if that is in another
// vault now. Without the folder if it is gone, in the first private vault if the
// vault is, or if nothing may be written there any more: `isOtherPlace`
export function defaultPlace(
	vaults: Vault[],
	items: ReadableItem[],
	stored: Place | null
): Place {
	const folder = items.find(
		(i) =>
			i.id === stored?.parentId &&
			i.type === 'folder' &&
			vaults.some((v) => v.id === i.vaultId)
	);
	if (folder) return { vaultId: folder.vaultId, parentId: folder.id };
	const vault =
		vaults.find((v) => v.id === stored?.vaultId) ??
		vaults.find((v) => !v.shared);
	return { vaultId: vault?.id ?? '', parentId: null };
}

// Whether `place`, from `defaultPlace`, is not where the user wanted it
export const isOtherPlace = (place: Place, stored: Place | null): boolean =>
	!!stored?.vaultId &&
	place.parentId === null &&
	place.vaultId !== stored.vaultId;
