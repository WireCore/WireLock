<script lang="ts" setup>
	import {
		computed,
		nextTick,
		onMounted,
		onUnmounted,
		provide,
		ref,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		ArrowLeft,
		Bookmark as BookmarkIcon,
		ChevronRight,
		Copy,
		Ellipsis,
		ExternalLink,
		Eye,
		FilePlus,
		FolderPlus,
		Import,
		Info,
		Lock,
		Settings,
		SlidersHorizontal,
		Trash2,
	} from '@lucide/vue';
	import {
		Alert,
		Button,
		Chip,
		ChipGroup,
		IconButton,
		Menu,
		SearchField,
		Toaster,
	} from '@wirecore/wirelayer-vue';
	import ActiveTags from '@@/components/ActiveTags.vue';
	import EntryRow from '@@/components/EntryRow.vue';
	import NothingFound from '@@/components/NothingFound.vue';
	import FolderDialog from '@@/components/FolderDialog.vue';
	import DeleteDialog from '@@/components/DeleteDialog.vue';
	import OpenDialog from '@@/components/OpenDialog.vue';
	import MoveDialog from '@@/components/page/MoveDialog.vue';
	import EntryView from '@@/components/popup/EntryView.vue';
	import ExistsView from '@@/components/popup/ExistsView.vue';
	import NoteView from '@@/components/popup/NoteView.vue';
	import SaveView from '@@/components/popup/SaveView.vue';
	import TabsView from '@@/components/popup/TabsView.vue';
	import TagFilterView from '@@/components/popup/TagFilterView.vue';
	import SignedOutView from '@@/components/popup/SignedOutView.vue';
	import SyncBanner from '@@/components/SyncBanner.vue';
	import TagFormView from '@@/components/popup/TagFormView.vue';
	import TrashView from '@@/components/popup/TrashView.vue';
	import { useItems } from '@@/composables/useItems';
	import { useDragMove } from '@@/composables/useDragMove';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { useRowLimit } from '@@/composables/useRowLimit';
	import { useAnnounced, useSearch } from '@@/composables/useSearch';
	import { copyText } from '@@/utils/clipboard';
	import { vFocus } from '@@/utils/focus';
	import { vNoSpellcheck } from '@@/utils/spellcheck';
	import { openPage } from '@@/utils/pages';
	import {
		canSave,
		defaultPlace,
		defaultPlaceItem,
		isOtherPlace,
		sourceWindow,
		type DefaultPlace,
		type Waiting,
	} from '@@/utils/quickSave';
	import { findSame } from '@@/utils/url';
	import { ASK_FROM, openLinks } from '@@/utils/links';
	import {
		notify,
		notifyMoved,
		notifyTrashed,
		toast,
		toaster,
	} from '@@/utils/toast';
	import { trashRoots } from '@@/utils/trash';
	import {
		readable,
		childrenOf,
		domainOf,
		folderLabel,
		labelsOf,
		folderPath,
		folderUrls,
		groupByParent,
		placeIn,
		previewOf,
		shortUrl,
		unreadableOf,
		urlsOfFolders,
		vaultLabel,
	} from '@@/utils/items';
	import type {
		Bookmark,
		Folder,
		Item,
		ReadableItem,
		Note,
		Place,
		SavingMethod,
		Tag,
		Unreadable,
	} from '@@/types/items';

	const props = defineProps<{
		savingMethod: SavingMethod;
		quickSave: Waiting | null;
	}>();
	const emit = defineEmits<{ lock: [] }>();

	const { t } = useI18n();
	const {
		items: stored,
		trash,
		tags,
		vaults,
		writable,
		mayIn,
		load,
		restore,
	} = useItems();
	const trashed = computed(() => trashRoots(trash.value).length);
	const items = computed(() => readable(stored.value));
	const { query, tagKeys, choices, searching, results, clear } = useSearch(
		items,
		tags
	);

	interface Page {
		title: string;
		url: string;
	}
	type View =
		| { name: 'list' }
		| { name: 'entry'; item: Bookmark | Unreadable; editing: boolean }
		| { name: 'note'; item?: Note }
		| { name: 'save'; page: Page; now: boolean }
		// `same`: the entries with its address, the newest first
		| { name: 'exists'; page: Page; now: boolean; same: Bookmark[] }
		| { name: 'tabs'; vaultId: string; isOther: boolean }
		| { name: 'trash' }
		| { name: 'filter' };
	const view = ref<View>({ name: 'list' });
	const showList = () => (view.value = { name: 'list' });

	// Over the form which asked for it, and which keeps its input
	const newTag = ref<{
		vaultId: string;
		name: string;
		done: (tag?: Tag) => void;
	}>();
	provide(
		'createTag',
		(vaultId: string, name: string) =>
			new Promise<Tag | undefined>(
				(done) => (newTag.value = { vaultId, name, done })
			)
	);
	function closeNewTag(tag?: Tag) {
		newTag.value?.done(tag);
		newTag.value = undefined;
	}

	// The open folders, root first. A folder which is gone is skipped, so the
	// nearest one above it shows.
	const trail = ref<string[]>([]);
	const folder = computed(() =>
		[...trail.value]
			.reverse()
			.map((id) => items.value.find((i) => i.id === id))
			.find((i): i is Folder => i?.type === 'folder')
	);
	const folderId = computed(() => folder.value?.id ?? null);
	const path = computed(() => folderPath(items.value, folderId.value));
	const show = (id: string | null) =>
		(trail.value = folderPath(items.value, id).map((f) => f.id));
	function goUp() {
		left = folderId.value ?? '';
		show(path.value.at(-2)?.id ?? null);
	}

	// The vault chosen from several, else all; one which is gone is none
	const vaultId = ref<string | null>(null);
	const vault = computed(() =>
		vaults.value.length > 1
			? vaults.value.find((v) => v.id === vaultId.value)
			: undefined
	);
	const inVault = <T extends Item>(list: T[]) =>
		vault.value ? list.filter((i) => i.vaultId === vault.value!.id) : list;

	// What does not open has no folder: it shows at the top
	const rows = computed((): Item[] =>
		searching.value
			? results.value
			: folderId.value
				? childrenOf(items.value, folderId.value)
				: [
						...childrenOf(inVault(items.value), null),
						...inVault(unreadableOf(stored.value)),
					]
	);
	const { limit, more, reach } = useRowLimit([
		query,
		tagKeys,
		vaultId,
		folderId,
	]);
	const counted = useAnnounced(query, () =>
		searching.value
			? t('search.count', { n: rows.value.length }, rows.value.length)
			: ''
	);
	// The rows name the vault only where they are of several
	const rowVault = (item: Item) =>
		folderId.value || vault.value
			? ''
			: vaultLabel(vaults.value, item.vaultId);
	// Results of the search name their place
	const subOf = (item: Item) => {
		if (searching.value && item.type !== 'unreadable')
			return placeName(item);
		if (item.type === 'bookmark') return domainOf(item.url);
		return item.type === 'note' ? previewOf(item) : undefined;
	};
	const links = computed(() =>
		folderId.value ? folderUrls(items.value, folderId.value) : []
	);
	// Once per change: per row it would walk all entries again for each one
	const folderLabels = computed(() => labelsOf(items.value));
	const inside = computed(() => groupByParent(items.value));
	const urlsOf = computed(() => urlsOfFolders(items.value));
	const placeName = ({ vaultId, parentId }: Place) =>
		[
			vaultLabel(vaults.value, vaultId),
			folderLabels.value.get(parentId ?? '') || t('entry.noFolder'),
		]
			.filter(Boolean)
			.join(' / ');
	// Where a new entry or folder goes
	const newPlace = computed(() =>
		placeIn(writable.value, folder.value, vault.value)
	);
	const storedPlace = ref<DefaultPlace | null>(null);
	const usualPlace = computed(() =>
		defaultPlace(writable.value, items.value, storedPlace.value)
	);
	// Where a page goes: what is open in the list, else the default folder
	const pagePlace = computed(() =>
		folder.value || vault.value ? newPlace.value : usualPlace.value
	);

	const isDefaultGone = computed(
		() =>
			!folder.value &&
			!vault.value &&
			isOtherPlace(pagePlace.value, storedPlace.value)
	);

	// Instead of the list, until the user signs in or goes on without
	const { notice, isWithoutLogin } = useSyncNotice();
	const isSignedOut = computed(
		() =>
			notice.value === 'signedOut' &&
			!isWithoutLogin.value &&
			!folder.value
	);

	const loaded = ref(false);
	const failed = ref(false);
	// The page in front of the popup, if it can be saved
	const current = ref<Page>();

	async function start() {
		failed.value = false;
		try {
			storedPlace.value = await defaultPlaceItem.getValue();
			await load();
			loaded.value = true;
		} catch {
			failed.value = true;
		}
	}

	// Any later read of the entries which succeeds, also one of a form
	watch(vaults, () => {
		loaded.value = true;
		failed.value = false;
	});

	async function findCurrentPage() {
		const windowId = sourceWindow();
		const [tab] = await browser.tabs.query({
			active: true,
			...(windowId === undefined
				? { currentWindow: true }
				: { windowId }),
		});
		const url = tab?.url;
		if (canSave(url)) current.value = { title: tab.title ?? url, url };
	}

	onMounted(() => {
		void start();
		void findCurrentPage().catch(() => {});
	});
	// Moved: the view and its input stay, the entries are read from the new area
	watch(() => props.savingMethod, start);
	// The toasts name entries and folders; none may follow after locking
	let gone = false;
	onUnmounted(() => {
		gone = true;
		// Not `dismiss`: without its Toaster a toast would stay in the store,
		// and with it the entry of its action
		toaster.remove();
	});

	// What was opened or saved; on the way back the focus returns to its row
	let left = '';
	// Its place among the results, for the case that it is not one any more
	let leftAt = 0;
	const root = useTemplateRef<HTMLElement>('root');
	watch([() => view.value.name, folderId], async ([name], [, before]) => {
		if (name !== 'list') return;
		// Into a folder: its back button takes the focus
		if (folderId.value && folderId.value !== before && !left) return;
		const id = left;
		left = '';
		await nextTick();
		await focusRow(id);
	});

	// `now`: at once, without the form
	function savePage(page: Page, now = false) {
		// A new entry has no place among the results yet
		leftAt = -1;
		view.value = { name: 'save', page, now };
	}
	// One which is saved already asks first
	function askSave(page: Page, now = false) {
		const same = findSame(items.value, page.url);
		if (same.length === 0) return savePage(page, now);
		view.value = { name: 'exists', page, now, same };
	}
	// Once: neither the page nor `loaded` changes back while this is open
	watch(
		() => loaded.value && props.quickSave,
		(waiting) => {
			if (!waiting) return;
			if ('tabs' in waiting) askTabs();
			// Never at once to where nobody has asked for
			else askSave(waiting, !waiting.choose && !isDefaultGone.value);
		}
	);
	function newNote() {
		leftAt = -1;
		view.value = { name: 'note' };
	}

	const rowOf = (id: string) =>
		root.value?.querySelector<HTMLElement>(
			`[data-row="${CSS.escape(id)}"]`
		);
	// Rendered first, should it lie beyond the limit
	async function reveal(id: string) {
		reach(rows.value.findIndex((i) => i.id === id));
		await nextTick();
		return rowOf(id);
	}
	async function focusRow(id: string) {
		let row = id ? await reveal(id) : undefined;
		// Not a result any more: the one which took its place
		if (!row && id && searching.value && leftAt >= 0) {
			const at = Math.min(leftAt, results.value.length - 1);
			row = await reveal(results.value.at(at)?.id ?? '');
		}
		(row || root.value?.querySelector('h1'))?.focus();
	}
	// Its button may be gone with the last step: on to the first new row
	async function showMore() {
		const list = view.value.name === 'filter' ? results : rows;
		const first = list.value[limit.value]?.id ?? '';
		more();
		await nextTick();
		rowOf(first)?.focus();
	}
	const focusHeading = () => root.value?.querySelector('h1')?.focus();
	// The search field, where there is none the heading
	async function clearSearch() {
		clear();
		await focusSearch();
	}
	async function focusSearch() {
		await nextTick();
		const field = root.value?.querySelector<HTMLElement>(
			'[role="search"] input'
		);
		if (field) field.focus();
		else focusHeading();
	}

	function showTrash() {
		left = 'trash';
		view.value = { name: 'trash' };
	}

	// The place as it is now: the form keeps the vault with which it began
	function askTabs() {
		view.value = {
			name: 'tabs',
			vaultId: usualPlace.value.vaultId,
			isOther: isOtherPlace(usualPlace.value, storedPlace.value),
		};
	}
	function showTabs() {
		left = 'tabs';
		askTabs();
	}
	async function tabsSaved(n: number) {
		showList();
		// After the watcher which closes toasts
		await nextTick();
		if (gone) return;
		notify({
			title: t('tabs.saved', { n }, n),
			type: 'success',
			duration: 8000,
		});
	}

	function showFilter() {
		left = 'filter';
		view.value = { name: 'filter' };
	}

	function showItem(item: Item, editing = false) {
		left = item.type === 'folder' ? '' : item.id;
		leftAt = results.value.findIndex((i) => i.id === item.id);
		if (item.type === 'folder') show(item.id);
		else if (item.type === 'note') view.value = { name: 'note', item };
		else view.value = { name: 'entry', item, editing };
	}

	// As stored now; another window may have changed or deleted it
	const latest = <T extends Item>(item: T) =>
		(items.value.find((i) => i.id === item.id) as T | undefined) ?? item;

	// The entry view also shows an entry which no longer opens; an open form
	// keeps what it has
	const entry = computed(() => {
		const shown = view.value;
		if (shown.name !== 'entry') return undefined;
		const now =
			!shown.editing && stored.value.find((i) => i.id === shown.item.id);
		return (now || latest(shown.item)) as Bookmark | Unreadable;
	});

	// Also when editing ends: the entry may be gone by then
	const editing = () => view.value.name === 'entry' && view.value.editing;
	watch([stored, editing], () => {
		const shown = view.value;
		if (shown.name !== 'entry' || shown.editing) return;
		const now = stored.value.find((i) => i.id === shown.item.id);
		if (!now) showList();
		// Read again, what did not open may be a note or a folder
		else if (now.type === 'note' || now.type === 'folder') {
			showList();
			showItem(now);
		} else shown.item = now;
	});

	// Whether the open note has changed input, also as it was when its deletion
	// was asked for
	const noteDirty = ref(false);
	let dirtyBefore = false;

	// A toast would cover the fields of the view which opens
	watch(
		() => view.value.name,
		() => {
			toast.dismiss();
			noteDirty.value = false;
		}
	);

	async function saved(item: ReadableItem) {
		const shown = view.value;
		const isNew =
			shown.name === 'save' || (shown.name === 'note' && !shown.item);
		const before =
			shown.name === 'entry' || shown.name === 'note'
				? shown.item
				: undefined;
		// Without the old one here, nothing moves: it is a copy
		const isMoved =
			!!before &&
			before.id !== item.id &&
			items.value.some((i) => i.id === before.id);
		await load().catch(() => {});
		const stored = latest(item);
		// What the user has opened meanwhile stays, with its input
		if (view.value === shown) {
			const at = rows.value.findIndex((i) => i.id === stored.id);
			// A new one beyond the limit is only in the toast: every save would
			// otherwise render the whole list
			left = isNew && at >= limit.value ? '' : stored.id;
			if (shown.name === 'entry')
				view.value = {
					name: 'entry',
					item: stored as Bookmark,
					editing: false,
				};
			else showList();
		}
		// After the watcher which closes toasts
		await nextTick();
		if (gone) return;
		if (isMoved) return notifyMoved(t);
		notify({
			title: t('entry.saved'),
			description: placeName(stored),
			type: 'success',
			// With an action it would stay until closed
			duration: 8000,
			action: {
				label: t('entry.change'),
				onClick: () => showItem(latest(stored), true),
			},
		});
	}

	const open = (urls: string[]) => void openLinks(urls, 'tab', t);
	const pick = (item: Item) =>
		item.type === 'bookmark' ? open([item.url]) : showItem(item);
	const copyLink = (url: string) =>
		copyText(url, t('entry.linkCopied'), t('entry.copyFailed'));

	const confirmOpen = ref(false);

	const folderDialog = ref(false);
	const editedFolder = ref<Folder>();
	function editFolder(target?: Folder) {
		editedFolder.value = target;
		folderDialog.value = true;
	}
	const isReadOnly = computed(() => {
		const id = folder.value?.vaultId ?? vault.value?.id;
		return !!id && !mayIn(id);
	});
	const folderActions = computed(() => [
		{ value: 'create', label: t('folder.createSub') },
		{ value: 'rename', label: t('folder.rename') },
		{ value: 'delete', label: t('folder.delete'), danger: true },
	]);
	function folderAction(value: string) {
		if (value === 'create') editFolder();
		else if (value === 'rename') editFolder(folder.value);
		else askDelete(folder.value!);
	}

	const deleteDialog = ref(false);
	const deleting = ref<Item>();
	function askDelete(item: Item) {
		dirtyBefore = noteDirty.value;
		deleting.value = item;
		deleteDialog.value = true;
	}
	async function deleted(id: string, title?: string) {
		await load().catch(() => {});
		// Only the view of the deleted entry closes, and no form which was
		// opened or typed into while it was deleted
		const now = view.value;
		if (
			(now.name === 'entry' && now.item.id === id && !now.editing) ||
			(now.name === 'note' &&
				now.item?.id === id &&
				(dirtyBefore || !noteDirty.value))
		) {
			// Among results, on to the next one
			left = searching.value ? id : '';
			showList();
		}
		// After the watcher which closes toasts
		await nextTick();
		if (title !== undefined && !gone)
			notifyTrashed(t, title, () => void undo(id));
	}
	async function undo(id: string) {
		try {
			await restore(id);
			await load();
			await nextTick();
			await focusRow(id);
		} catch {
			if (!gone) notify({ title: t('settings.failed'), type: 'error' });
		}
	}

	const moveDialog = ref(false);
	const moving = ref<ReadableItem>();
	const movingTo = ref<Place>();
	const drag = useDragMove(items, (item, to) => {
		moving.value = item;
		movingTo.value = to;
		moveDialog.value = true;
	});
	async function moved() {
		await load().catch(() => {});
		if (!gone) notifyMoved(t);
	}
</script>

<template>
	<TagFormView
		v-if="newTag"
		:vault-id="newTag.vaultId"
		:name="newTag.name"
		@back="closeNewTag()"
		@saved="closeNewTag"
	/>
	<div v-show="!newTag" ref="root" class="flex h-full min-h-0 flex-col">
		<EntryView
			v-if="view.name === 'entry'"
			v-model:editing="view.editing"
			:item="entry!"
			:folder="placeName(entry!)"
			@back="showList"
			@open="open([(entry as Bookmark).url])"
			@delete="askDelete(entry!)"
			@saved="saved"
		/>

		<NoteView
			v-else-if="view.name === 'note'"
			v-model:dirty="noteDirty"
			:item="view.item && latest(view.item)"
			:place="newPlace"
			@back="showList"
			@delete="askDelete(latest(view.item!))"
			@saved="saved"
		/>

		<SaveView
			v-else-if="view.name === 'save'"
			:preset="view.page"
			:place="pagePlace"
			:submit-now="view.now"
			:is-missing="isDefaultGone"
			@back="showList"
			@saved="saved"
		/>

		<ExistsView
			v-else-if="view.name === 'exists'"
			:item="latest(view.same[0])"
			:count="view.same.length"
			:folder="placeName(latest(view.same[0]))"
			@back="showList"
			@edit="showItem(latest(view.same[0]), true)"
			@save="savePage(view.page, view.now)"
		/>

		<TabsView
			v-else-if="view.name === 'tabs'"
			:vault-id="view.vaultId"
			:is-other="view.isOther"
			@back="showList"
			@saved="tabsSaved"
		/>

		<TrashView v-else-if="view.name === 'trash'" @back="showList" />

		<TagFilterView
			v-else-if="view.name === 'filter'"
			v-model="tagKeys"
			:choices="choices"
			:results="results"
			:limit="limit"
			:drag="drag"
			:place-name="placeName"
			@more="showMore"
			@clear="clearSearch"
			@back="showList"
			@pick="pick"
			@copy="copyLink"
		/>

		<template v-else>
			<header
				v-if="folder"
				class="border-line flex h-[52px] shrink-0 items-center gap-2 border-b px-2.5"
			>
				<IconButton
					:key="folder.id"
					v-focus
					:icon="ArrowLeft"
					:label="t('common.back')"
					variant="text"
					size="sm"
					:class="{
						'bg-line': drag.isOver(path.at(-2)?.id ?? null),
					}"
					v-bind="drag.target(path.at(-2)?.id ?? null)"
					@click="goUp"
				/>
				<div class="flex min-w-0 flex-1 flex-col">
					<h1
						tabindex="-1"
						class="truncate text-[15px] font-semibold focus:outline-none"
					>
						{{ folder.name }}
					</h1>
					<span
						v-if="path.length > 1"
						class="text-muted truncate text-xs"
					>
						{{ folderLabel(items, path.at(-2)!.id) }}
					</span>
				</div>
				<Menu
					v-if="!isReadOnly"
					:items="folderActions"
					@select="folderAction"
				>
					<IconButton
						:icon="Ellipsis"
						:label="t('folder.edit')"
						variant="text"
						size="sm"
					/>
				</Menu>
			</header>
			<header
				v-else
				class="border-line flex h-[52px] shrink-0 items-center gap-2 border-b pr-2.5 pl-3.5"
			>
				<img src="/icon/128.png" alt="" class="size-[26px]" />
				<h1
					tabindex="-1"
					class="flex-1 text-[15px] font-bold focus:outline-none"
				>
					{{ t('appName') }}
				</h1>
				<IconButton
					:icon="FilePlus"
					:label="t('popup.newNote')"
					variant="text"
					size="sm"
					@click="newNote"
				/>
				<IconButton
					:icon="Lock"
					:label="t('common.lock')"
					variant="text"
					size="sm"
					@click="emit('lock')"
				/>
				<IconButton
					:icon="Settings"
					:label="t('popup.settings')"
					variant="text"
					size="sm"
					@click="openPage('settings')"
				/>
			</header>

			<SyncBanner
				popup
				@settings="openPage('settings')"
				@conflicts="openPage('conflicts')"
				@keys="openPage('keys')"
				@page="openPage()"
				@lock="emit('lock')"
			/>
			<SignedOutView v-if="isSignedOut" />
			<template v-else>
				<div
					v-if="!folder && !searching && current && stored.length > 0"
					class="border-line bg-bg-2 flex shrink-0 items-center gap-2.5 border-b py-3 pr-2.5 pl-3.5"
				>
					<div class="flex min-w-0 flex-1 flex-col">
						<span class="truncate font-semibold">
							{{ current.title }}
						</span>
						<span class="text-muted truncate text-xs">
							{{ shortUrl(current.url) }}
						</span>
					</div>
					<Button
						size="sm"
						:leading-icon="BookmarkIcon"
						@click="askSave(current)"
					>
						{{ t('popup.savePage') }}
					</Button>
				</div>

				<div
					v-if="!folder && (stored.length > 0 || choices.length > 0)"
					class="flex shrink-0 items-center gap-1.5 px-2.5 pt-2.5 pb-1"
				>
					<SearchField
						v-if="stored.length > 0"
						v-model="query"
						v-no-spellcheck
						autocomplete="off"
						:label="t('search.label')"
						:placeholder="t('search.placeholder')"
						:clear-label="t('search.empty')"
						class="min-w-0 flex-1"
					/>
					<IconButton
						v-if="choices.length > 0"
						:icon="SlidersHorizontal"
						:label="t('search.filterTitle')"
						variant="outline"
						size="sm"
						class="ml-auto shrink-0"
						data-row="filter"
						@click="showFilter"
					/>
				</div>
				<div
					v-if="!folder && (vaults.length > 1 || searching)"
					class="flex shrink-0 items-center gap-1.5 px-2.5 py-1.5"
				>
					<ChipGroup
						v-if="!searching && vaults.length > 1"
						:model-value="[vault?.id ?? 'all']"
						:multiple="false"
						:label="t('vault.vault')"
						class="max-h-[88px] min-w-0 flex-1 overflow-y-auto"
						@update:model-value="vaultId = $event[0] ?? vaultId"
					>
						<Chip value="all">{{ t('vault.all') }}</Chip>
						<Chip
							v-for="{ id, name } in vaults"
							:key="id"
							:value="id"
							:class="{ 'bg-line': drag.isOver(null, id) }"
							v-bind="drag.target(null, id)"
						>
							<span class="max-w-40 truncate">{{ name }}</span>
						</Chip>
					</ChipGroup>
					<span v-if="searching" class="text-muted px-1 text-xs">
						{{ t('search.count', { n: rows.length }, rows.length) }}
					</span>
				</div>
				<ActiveTags
					v-if="!folder"
					v-model="tagKeys"
					:choices="choices"
					class="shrink-0 px-3.5 pb-1.5"
					@cleared="focusSearch"
					@emptied="focusHeading"
				/>
				<main
					class="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 py-1"
				>
					<Alert v-if="failed" status="danger" class="m-2">
						{{ t('start.error') }}
						<Button variant="link" @click="start">
							{{ t('start.retry') }}
						</Button>
					</Alert>

					<div
						v-else-if="loaded && !folder && stored.length === 0"
						class="flex flex-1 flex-col justify-center gap-5 px-6 text-center"
					>
						<div class="flex flex-col gap-1.5">
							<h2 class="text-lg font-semibold tracking-tight">
								{{ t('popup.emptyTitle') }}
							</h2>
							<p v-if="current" class="text-muted text-pretty">
								{{ t('popup.emptyText') }}
							</p>
						</div>
						<div class="flex flex-col gap-2">
							<Button
								v-if="current"
								:leading-icon="BookmarkIcon"
								@click="askSave(current)"
							>
								{{ t('popup.saveThisPage') }}
							</Button>
							<Button
								variant="outline"
								:leading-icon="Import"
								@click="openPage('transfer')"
							>
								{{ t('page.fromBrowser') }}
							</Button>
							<Button
								variant="outline"
								:leading-icon="FolderPlus"
								@click="editFolder()"
							>
								{{ t('folder.new') }}
							</Button>
						</div>
					</div>

					<NothingFound
						v-else-if="loaded && searching && rows.length === 0"
						@clear="clearSearch"
					/>

					<template v-else-if="loaded">
						<p
							v-if="isReadOnly && !searching"
							class="text-muted flex items-center gap-1.5 px-1.5 py-1 text-xs"
						>
							<Eye class="size-3.5 shrink-0" aria-hidden="true" />
							{{ t('rights.readOnly') }}
						</p>
						<p
							v-if="rows.length === 0"
							class="text-muted px-4 py-12 text-center"
						>
							{{
								t(
									folder
										? 'popup.emptyFolder'
										: 'page.emptyList'
								)
							}}
						</p>
						<ul>
							<EntryRow
								v-for="item in rows.slice(0, limit)"
								:key="item.id"
								:item="item"
								:urls-of="
									item.type === 'folder' ? urlsOf : undefined
								"
								:drag="drag"
								:sub="subOf(item)"
								@pick="pick(item)"
							>
								<template
									v-if="
										item.type === 'folder' ||
										(!searching && rowVault(item))
									"
									#end
								>
									<span
										v-if="!searching && rowVault(item)"
										class="text-muted max-w-[40%] truncate text-xs"
									>
										{{ rowVault(item) }}
									</span>
									<template v-if="item.type === 'folder'">
										<span
											class="text-muted font-mono text-[11px]"
										>
											{{
												inside.get(item.id)?.length ?? 0
											}}
										</span>
										<ChevronRight
											class="text-muted mr-2 size-3.5"
											aria-hidden="true"
										/>
									</template>
								</template>
								<template
									v-if="item.type === 'bookmark'"
									#actions
								>
									<IconButton
										:icon="Copy"
										:label="
											t('entry.copyLinkOf', {
												title: item.title,
											})
										"
										variant="text"
										size="sm"
										@click="copyLink(item.url)"
									/>
									<IconButton
										:icon="Info"
										:label="
											t('entry.details', {
												title: item.title,
											})
										"
										variant="text"
										size="sm"
										@click="showItem(item)"
									/>
								</template>
							</EntryRow>
						</ul>
						<Button
							v-if="rows.length > limit"
							variant="soft"
							size="sm"
							class="mt-1 shrink-0 self-start"
							@click="showMore"
						>
							{{ t('search.more', { n: rows.length - limit }) }}
						</Button>
						<Button
							v-if="!folder && !searching && !isReadOnly"
							variant="text"
							size="sm"
							class="mt-1 self-start"
							:leading-icon="FolderPlus"
							@click="editFolder()"
						>
							{{ t('folder.new') }}
						</Button>
					</template>

					<button
						v-if="
							loaded &&
							!folder &&
							!searching &&
							(stored.length > 0 || trash.length > 0)
						"
						type="button"
						data-row="trash"
						class="border-line focus-visible:outline-fg mt-auto flex h-11 shrink-0 cursor-pointer items-center gap-2.5 border-t px-1.5 text-left font-medium focus-visible:outline-2"
						@click="showTrash"
					>
						<Trash2 class="size-4" aria-hidden="true" />
						<span class="flex-1">{{ t('trash.title') }}</span>
						<span class="text-muted font-mono text-[11px]">
							{{ trashed }}
						</span>
						<ChevronRight
							class="text-muted size-3.5"
							aria-hidden="true"
						/>
					</button>
				</main>

				<footer class="border-line flex shrink-0 gap-2 border-t p-2.5">
					<Button
						v-if="links.length > 0"
						variant="soft"
						class="flex-1"
						:leading-icon="ExternalLink"
						@click="
							links.length < ASK_FROM
								? open(links)
								: (confirmOpen = true)
						"
					>
						{{
							t(
								'popup.openAll',
								{ n: links.length },
								links.length
							)
						}}
					</Button>
					<template v-else>
						<Button
							v-if="loaded"
							variant="soft"
							size="sm"
							class="flex-1"
							:leading-icon="Copy"
							data-row="tabs"
							@click="showTabs"
						>
							{{ t('tabs.title') }}
						</Button>
						<Button
							variant="text"
							size="sm"
							class="flex-1"
							:leading-icon="ExternalLink"
							@click="openPage()"
						>
							{{ t('page.open') }}
						</Button>
					</template>
				</footer>
			</template>
		</template>

		<FolderDialog
			v-model:open="folderDialog"
			:folder="editedFolder"
			:place="newPlace"
			@moved="moved"
		/>
		<DeleteDialog
			v-if="deleting"
			:key="deleting.id"
			v-model:open="deleteDialog"
			:item="deleting"
			@deleted="deleted"
			@open-trash="showTrash"
		/>
		<MoveDialog
			v-if="moving && moveDialog"
			v-model:open="moveDialog"
			:item="moving"
			:to="movingTo"
			@moved="moved"
		/>
		<OpenDialog
			v-model:open="confirmOpen"
			:count="links.length"
			@confirm="open(links)"
		/>
		<!-- Outside the views: it must exist before the count changes -->
		<p role="status" class="sr-only">{{ counted }}</p>
		<Toaster :toaster="toaster" :close-label="t('common.close')" />
	</div>
</template>
