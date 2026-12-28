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

// What the background hands to the popup: a page, or that all tabs of a window are to
// be saved. `windowId`: the popup may be in a window of its own.
export type Waiting = QuickSave | { tabs: true; windowId?: number };

export const TAKE_QUICK_SAVE = 'takeQuickSave';

export const contextMenuItem = storage.defineItem<boolean>(
	'local:contextMenu',
	{ fallback: true }
);
// Per device, only ids. `shared`: its vault was one of an organisation when the user
// chose it; missing in what older versions have stored
export type DefaultPlace = Place & { shared?: true };
export const defaultPlaceItem =
	storage.defineItem<DefaultPlace>('local:defaultPlace');

const NEW_TAB = /^((chrome|edge):\/\/newtab|about:(newtab|blank|home))/;

export const canSave = (url?: string): url is string =>
	!!url &&
	normalizeUrl(url) !== null &&
	!NEW_TAB.test(url) &&
	// The full page, or the popup in a window of its own
	!url.startsWith(browser.runtime.getURL('/'));

// The background gives it away once
export async function takeQuickSave(): Promise<Waiting | null> {
	try {
		const answer: Waiting | undefined = await browser.runtime.sendMessage({
			type: TAKE_QUICK_SAVE,
		});
		return answer ?? null;
	} catch {
		return null;
	}
}

// Where `stored` puts a new entry: into its folder, also if that is in another
// private vault now. Without the folder if it is gone, in the first private vault if
// the vault is, or if nothing may be written there any more: `isOtherPlace`. Never
// into a shared vault which was not chosen as that: the ids alone prove nothing.
export function defaultPlace(
	vaults: Vault[],
	items: ReadableItem[],
	stored: DefaultPlace | null
): Place & { isOther?: true } {
	const isChosen = ({ id, shared }: Vault) =>
		id === stored?.vaultId && !!shared === !!stored.shared;
	const vaultOf = (id: string) => vaults.find((v) => v.id === id);
	const folder = items.find(
		(i) =>
			i.id === stored?.parentId &&
			i.type === 'folder' &&
			!!vaultOf(i.vaultId)
	);
	const place = folder && vaultOf(folder.vaultId);
	if (folder && place && (!place.shared || isChosen(place)))
		return { vaultId: place.id, parentId: folder.id };
	const vault = vaults.find(isChosen) ?? vaults.find((v) => !v.shared);
	return {
		...{ vaultId: vault?.id ?? '', parentId: null },
		...(folder && { isOther: true }),
	};
}

// Whether `place`, from `defaultPlace`, is not where the user wanted it
export const isOtherPlace = (
	place: ReturnType<typeof defaultPlace>,
	stored: Place | null
): boolean =>
	!!place.isOther ||
	(!!stored?.vaultId &&
		place.parentId === null &&
		place.vaultId !== stored.vaultId);
