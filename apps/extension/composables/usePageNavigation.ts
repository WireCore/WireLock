import { nextTick, onUnmounted, shallowRef, type Ref } from 'vue';
import type { Kind, ReadableItem } from '../types/items';
import type { askBookmarks } from '../utils/browserBookmarks';
import { folderPath } from '../utils/items';
import { hashSection, type Section, type usePageView } from './usePageView';

// From one view of the full page to another. `leave` closes the entry which is
// shown and then goes on, unless the user keeps changed input.
export function usePageNavigation(
	items: Ref<ReadableItem[]>,
	view: ReturnType<typeof usePageView>,
	leave: (next: () => void) => void,
	signIn: () => void
) {
	const { section, kind, vaultId, trail, clear, setView } = view;

	function show(next: () => void, to: Section = null, push = true) {
		leave(() => {
			if (to) clear();
			setView(to, push);
			asked.value = undefined;
			next();
		});
	}
	const showKind = (value: Kind) =>
		show(() => {
			kind.value = value;
			vaultId.value = null;
			trail.value = [];
		});
	const showVault = (id: string) =>
		show(() => {
			clear();
			kind.value = 'all';
			vaultId.value = id;
			trail.value = [];
		});
	// Under a folder lies "all": that shows when it and its parents are gone
	const showFolder = (id: string) =>
		show(() => {
			clear();
			kind.value = 'all';
			vaultId.value = null;
			trail.value = folderPath(items.value, id).map((f) => f.id);
		});
	// The bookmarks of the browser, if it was asked on the way there
	const asked = shallowRef<ReturnType<typeof askBookmarks>>();
	const showTransfer = (nodes?: ReturnType<typeof askBookmarks>) =>
		show(() => {
			asked.value = nodes;
		}, 'transfer');
	// Back, forward, or the popup opening a section in this page
	function followHash() {
		// Over the section which shows
		const asksToSignIn = location.hash === '#signin';
		if (asksToSignIn)
			history.replaceState(
				null,
				'',
				section.value ? `#${section.value}` : location.pathname
			);
		if (asksToSignIn) return signIn();
		const wanted = hashSection();
		if (wanted === section.value) return;
		// Until the change is allowed, the address says what shows. Keeping the
		// input after "back" can so leave an extra history entry.
		history.replaceState(
			null,
			'',
			section.value ? `#${section.value}` : location.pathname
		);
		// Nobody clicked here: without this the focus stays where it was before. An open
		// dialog keeps it.
		const focusHeading = async () => {
			await nextTick();
			if (document.querySelector('[role="dialog"], [role="alertdialog"]'))
				return;
			document.querySelector<HTMLElement>('main h1')?.focus();
		};
		show(() => void focusHeading(), wanted, false);
	}
	window.addEventListener('hashchange', followHash);
	if (location.hash === '#signin') followHash();
	onUnmounted(() => window.removeEventListener('hashchange', followHash));

	return { show, showKind, showVault, showFolder, asked, showTransfer };
}
