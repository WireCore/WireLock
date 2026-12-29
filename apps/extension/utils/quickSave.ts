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
// be saved
export type Waiting = QuickSave | { tabs: true };

export const TAKE_QUICK_SAVE = 'takeQuickSave';

// Unlocking with a passkey by way of the popup, which the prompt would close: a tab does
// it, then the popup opens again. The tab keeps this only until its prompt has ended.
export interface PasskeyWay {
	// Whose tabs the popup is about
	windowId: number;
	waiting?: Waiting;
	// When the user asked for it: `waiting` goes 60 seconds later
	at?: number;
	// What has waited too long: only what it was, so that the tab can say so
	dropped?: 'page' | 'tabs';
}
export const EXPIRES_MS = 60_000;
// Of what waits. The clock also counts while the computer sleeps, which a timer does not.
export const isFresh = ({ at = 0 }: { at?: number }) =>
	Date.now() - at <= EXPIRES_MS;
export const withoutWaiting = ({
	windowId,
	waiting,
	dropped,
}: PasskeyWay): PasskeyWay => ({
	windowId,
	dropped: waiting ? ('tabs' in waiting ? 'tabs' : 'page') : dropped,
});
export const OPEN_PASSKEY_TAB = 'openPasskeyTab';
export const TAKE_PASSKEY_WAY = 'takePasskeyWay';
export const END_PASSKEY_WAY = 'endPasskeyWay';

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

// The window whose tabs the popup is about, if it is in one of its own: `background.ts`
export function sourceWindow(): number | undefined {
	const id = new URLSearchParams(location.search).get('window');
	return id ? Number(id) : undefined;
}

export async function openPasskeyTab(waiting?: Waiting): Promise<void> {
	const windowId = sourceWindow() ?? (await browser.windows.getCurrent()).id!;
	const way: PasskeyWay = { windowId, waiting, at: Date.now() };
	const isOpen: unknown = await browser.runtime.sendMessage({
		type: OPEN_PASSKEY_TAB,
		way,
	});
	if (!isOpen) throw new Error('No tab for the passkey');
}

// Only for the tab which was opened for it, and once
export const takePasskeyWay = (): Promise<PasskeyWay | null> =>
	browser.runtime.sendMessage({ type: TAKE_PASSKEY_WAY });

// Closes this tab
export async function endPasskeyWay(way: PasskeyWay): Promise<void> {
	await browser.runtime.sendMessage({ type: END_PASSKEY_WAY, way });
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
