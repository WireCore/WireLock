<script lang="ts" setup>
	import {
		computed,
		nextTick,
		onMounted,
		onUnmounted,
		provide,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		EmptyState,
		SearchField,
		Toaster,
	} from '@wirecore/wirelayer-vue';
	import ActiveTags from '@@/components/ActiveTags.vue';
	import DeleteDialog from '@@/components/DeleteDialog.vue';
	import NothingFound from '@@/components/NothingFound.vue';
	import DeleteVaultDialog from '@@/components/page/DeleteVaultDialog.vue';
	import DiscardDialog from '@@/components/page/DiscardDialog.vue';
	import DuplicatesView from '@@/components/page/DuplicatesView.vue';
	import EntryRow from '@@/components/EntryRow.vue';
	import FolderDialog from '@@/components/FolderDialog.vue';
	import OpenDialog from '@@/components/OpenDialog.vue';
	import EntryDetail from '@@/components/page/EntryDetail.vue';
	import FolderActions from '@@/components/page/FolderActions.vue';
	import MoveDialog from '@@/components/page/MoveDialog.vue';
	import NewEntryDialog from '@@/components/page/NewEntryDialog.vue';
	import PageShell from '@@/components/page/PageShell.vue';
	import SettingsView from '@@/components/page/SettingsView.vue';
	import TagsView from '@@/components/page/TagsView.vue';
	import TransferView from '@@/components/page/TransferView.vue';
	import TrashView from '@@/components/page/TrashView.vue';
	import Sidebar from '@@/components/page/Sidebar.vue';
	import VaultActions from '@@/components/page/VaultActions.vue';
	import VaultDialog from '@@/components/page/VaultDialog.vue';
	import { useDragMove } from '@@/composables/useDragMove';
	import { useRowLimit } from '@@/composables/useRowLimit';
	import { useAnnounced, useSearch } from '@@/composables/useSearch';
	import { useItems } from '@@/composables/useItems';
	import { askBookmarks } from '@@/utils/browserBookmarks';
	import { ASK_FROM, openLinks } from '@@/utils/links';
	import { useMedia } from '@@/utils/media';
	import { notify, notifyTrashed, toaster } from '@@/utils/toast';
	import { trashRoots } from '@@/utils/trash';
	import { duplicateGroups } from '@@/utils/url';
	import {
		readable,
		byOrder,
		labelsOf,
		folderPath,
		folderUrls,
		previewOf,
		shortUrl,
		unreadableOf,
		vaultLabel,
	} from '@@/utils/items';
	import type {
		Bookmark,
		Folder,
		Item,
		ReadableItem,
		Kind,
		Note,
		Place,
		SavingMethod,
		Unreadable,
		Vault,
	} from '@@/types/items';

	type Entry = Bookmark | Note;

	const props = defineProps<{ savingMethod: SavingMethod }>();
	const emit = defineEmits<{ lock: [] }>();

	const { t } = useI18n();
	const { items: stored, trash, tags, vaults, load, restore } = useItems();
	const trashed = computed(() => trashRoots(trash.value).length);
	const items = computed(() => readable(stored.value));
	const unreadable = computed(() => unreadableOf(stored.value));
	const drag = useDragMove(items);

	const loaded = ref(false);
	const failed = ref(false);
	async function start() {
		failed.value = false;
		try {
			await load();
			loaded.value = true;
		} catch {
			failed.value = true;
		}
	}
	onMounted(start);
	// Moved: the view and its input stay, the entries are read from the new area
	watch(() => props.savingMethod, start);
	// The toasts name entries and folders; none may follow after locking.
	// Not `dismiss`: without its Toaster a toast would stay in the store.
	let gone = false;
	onUnmounted(() => {
		gone = true;
		toaster.remove();
	});

	// What the list shows. The open folder with its parents, root first: a
	// folder which is gone is skipped, so the nearest one above it shows.
	// app.html#settings, app.html#trash and so on show instead of the list
	const SECTIONS = [
		'settings',
		'trash',
		'tags',
		'transfer',
		'duplicates',
	] as const;
	type Section = (typeof SECTIONS)[number] | null;
	const hashSection = (): Section =>
		SECTIONS.find((name) => location.hash === `#${name}`) ?? null;
	const section = ref(hashSection());
	const kind = ref<Kind>('all');
	const vaultId = ref<string | null>(null);
	const trail = ref<string[]>([]);
	const folder = computed(() =>
		[...trail.value]
			.reverse()
			.map((id) => items.value.find((i) => i.id === id))
			.find((i): i is Folder => i?.type === 'folder')
	);
	// One which is gone leads to "all"
	const vault = computed(() =>
		folder.value
			? undefined
			: vaults.value.find((v) => v.id === vaultId.value)
	);
	const { query, tagKeys, choices, searching, results, clear } = useSearch(
		items,
		tags
	);
	const { limit, more, reach } = useRowLimit([
		query,
		tagKeys,
		kind,
		vaultId,
		() => folder.value?.id,
	]);
	// Every vault and folder is searched: the chosen place gives way
	watch(searching, (on) => {
		if (!on) return;
		vaultId.value = null;
		trail.value = [];
		if (section.value) setView(null);
	});

	// What does not open has no kind and no folder: it shows in "all" and its
	// vault
	const list = computed((): (Entry | Unreadable)[] => {
		if (searching.value)
			return (results.value as Entry[]).filter(
				(i) => kind.value === 'all' || i.type === kind.value
			);
		return placed.value;
	});
	const placed = computed((): (Entry | Unreadable)[] => [
		...items.value
			.filter(
				(i): i is Entry =>
					i.type !== 'folder' &&
					(folder.value
						? i.parentId === folder.value.id
						: vault.value
							? i.vaultId === vault.value.id
							: kind.value === 'all' || i.type === kind.value)
			)
			.sort(byOrder),
		...(!folder.value && kind.value === 'all'
			? unreadable.value.filter(
					(i) => !vault.value || i.vaultId === vault.value.id
				)
			: []),
	]);
	const heading = computed(
		() =>
			// Until the entries are read
			(section.value === 'trash' ? t('trash.title') : undefined) ??
			(section.value === 'tags' ? t('tags.title') : undefined) ??
			(section.value === 'transfer' ? t('transfer.title') : undefined) ??
			(section.value === 'duplicates'
				? t('duplicates.heading')
				: undefined) ??
			(query.value.trim() ? t('search.heading') : undefined) ??
			folder.value?.name ??
			vault.value?.name ??
			t(
				{
					all: 'page.all',
					bookmark: 'page.bookmarks',
					note: 'page.notes',
				}[kind.value]
			)
	);
	const links = computed(() =>
		folder.value ? folderUrls(items.value, folder.value.id) : []
	);
	// Once per change: per row it would walk all entries again for each one
	const folderLabels = computed(() => labelsOf(items.value));
	const folderName = (id: string | null) =>
		folderLabels.value.get(id ?? '') || t('entry.noFolder');
	const vaultName = (id: string) => vaultLabel(vaults.value, id);
	const placeName = (item: Entry | Unreadable) =>
		[
			vaultName(item.vaultId),
			item.type !== 'unreadable' && folderName(item.parentId),
		]
			.filter(Boolean)
			.join(' / ');
	// Where a new entry or folder goes
	const newPlace = computed((): Place => ({
		vaultId:
			folder.value?.vaultId ??
			vault.value?.id ??
			vaults.value[0]?.id ??
			'',
		parentId: folder.value?.id ?? null,
	}));

	// The chosen entry; if it is gone, the first one of the list
	const selectedId = ref<string | null>(null);
	const selected = computed(
		() =>
			stored.value.find(
				(i): i is Entry | Unreadable =>
					i.id === selectedId.value && i.type !== 'folder'
			) ?? list.value[0]
	);
	const indexOf = (id: string) => list.value.findIndex((i) => i.id === id);
	// The row which takes the place of the edited or deleted entry, noted before
	// the store changes
	let neighbour: string | undefined;
	const neighbourOf = (id: string) => {
		const at = indexOf(id);
		if (at < 0) return undefined;
		return (list.value[at + 1] ?? list.value[at - 1])?.id ?? '';
	};
	const counted = useAnnounced(query, () =>
		searching.value
			? t('search.count', { n: list.value.length }, list.value.length)
			: ''
	);
	// The entry as it was when editing began: the form outlives a deletion
	// by another window
	const editing = ref<Entry>();
	const busy = ref(false);
	const shown = computed(() => editing.value ?? selected.value);
	// The detail follows: what no longer matches is not shown beside the results
	watch([query, tagKeys], () => {
		if (!editing.value && indexOf(selectedId.value ?? '') < 0)
			selectedId.value = null;
	});

	// Below 1060px the detail is a dialog. While editing, the layout stays:
	// moving the form would lose its input.
	const narrowNow = useMedia('(max-width: 1060px)');
	const narrow = ref(narrowNow.value);
	const detailOpen = ref(false);
	watch([narrowNow, editing], ([, now], [, before]) => {
		if (now) return;
		const wasColumn = !narrow.value;
		narrow.value = narrowNow.value;
		if (!narrow.value) detailOpen.value = false;
		// The column left with the end of editing: on to its row
		else if (wasColumn && before && selectedId.value && !detailOpen.value)
			void focusRow(selectedId.value);
	});
	// Searched for something else while editing: the detail follows as well
	watch(
		() => !!editing.value,
		(on) => {
			const id = selectedId.value;
			if (on || !id || !searching.value || detailOpen.value) return;
			if (indexOf(id) >= 0) return;
			selectedId.value = null;
			void focusRow(selected.value?.id ?? '');
		}
	);
	watch(detailOpen, (open) => {
		if (!open) editing.value = undefined;
	});
	watch(stored, () => {
		// Gone, or an entry which did not open and is a folder
		if (
			!editing.value &&
			!stored.value.some(
				(i) => i.id === selectedId.value && i.type !== 'folder'
			)
		)
			detailOpen.value = false;
	});

	const root = useTemplateRef<HTMLElement>('root');
	async function focus(selector: string) {
		await nextTick();
		(
			root.value?.querySelector<HTMLElement>(selector) ??
			root.value?.querySelector('h1')
		)?.focus();
	}
	const rowOf = (id: string) => `[data-row="${CSS.escape(id)}"]`;
	function focusRow(id: string) {
		reach(indexOf(id));
		return focus(rowOf(id));
	}
	// Its button may be gone with the last step: on to the first new row
	function showMore() {
		const first = list.value[limit.value]?.id ?? '';
		more();
		void focus(rowOf(first));
	}
	const focusSearch = () => focus('[role="search"] input');
	function clearSearch() {
		if (busy.value) return;
		clear();
		kind.value = 'all';
		void focusSearch();
	}

	const drawer = ref(false);

	// Whatever would drop changed input asks first. Locking does not: the page
	// unmounts, and the question with it.
	const editDirty = ref(false);
	watch(editing, () => (editDirty.value = false));
	const unsaved = () => !!editing.value && editDirty.value;
	const asking = ref(false);
	let pending: (() => void) | undefined;
	// Where the input was, to return to
	let lastField: HTMLElement | undefined;
	function rememberField({ target }: FocusEvent) {
		if (target instanceof HTMLElement && target.matches('form :read-write'))
			lastField = target;
	}
	// On the document: the dialogs are portaled out of this component
	document.addEventListener('focusin', rememberField);
	onUnmounted(() => document.removeEventListener('focusin', rememberField));
	// Closing or reloading the page would drop it too
	function warnUnsaved(event: BeforeUnloadEvent) {
		if (unsaved() || (newDialog.value && newDirty.value))
			event.preventDefault();
	}
	window.addEventListener('beforeunload', warnUnsaved);
	onUnmounted(() => window.removeEventListener('beforeunload', warnUnsaved));

	async function guard(dirty: boolean, action: () => void, after?: string) {
		if (!dirty) return action();
		pending = () => {
			action();
			if (after) void focus(after);
		};
		if (drawer.value) {
			drawer.value = false;
			await nextTick();
		}
		// The question returns the focus to where it was opened from
		if (lastField?.isConnected) lastField.focus();
		asking.value = true;
	}
	function discard() {
		asking.value = false;
		pending?.();
		pending = undefined;
	}

	function setView(value: Section, push = true) {
		section.value = value;
		if (hashSection() === value) return;
		const url = value ? `#${value}` : location.pathname;
		if (push) history.pushState(null, '', url);
		else history.replaceState(null, '', url);
	}

	function show(next: () => void, to: Section = null, push = true) {
		if (busy.value) return;
		void guard(
			unsaved(),
			() => {
				editing.value = undefined;
				selectedId.value = null;
				detailOpen.value = drawer.value = false;
				if (to) clear();
				setView(to, push);
				asked.value = undefined;
				next();
			},
			'h1'
		);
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
	const current = computed(() => {
		if (section.value === 'settings') return null;
		// It is reached from there
		if (section.value === 'duplicates') return 'transfer';
		if (section.value) return section.value;
		return folder.value?.id ?? vault.value?.id ?? kind.value;
	});
	const showSettings = () => show(() => {}, 'settings');
	const showTrash = () => show(() => {}, 'trash');
	const showTags = () => show(() => {}, 'tags');
	// The bookmarks of the browser, if it was asked on the way there
	const asked = shallowRef<ReturnType<typeof askBookmarks>>();
	const showTransfer = (nodes?: ReturnType<typeof askBookmarks>) =>
		show(() => {
			asked.value = nodes;
		}, 'transfer');
	async function finished(title: string, description?: string) {
		showKind('all');
		await focus('h1');
		if (gone) return;
		const n = duplicateGroups(items.value).length;
		notify({
			title,
			description: [description, n > 0 && t('duplicates.title', { n }, n)]
				.filter(Boolean)
				.join(' '),
			type: 'success',
			...(n > 0 && {
				// With an action it would stay until closed
				duration: 8000,
				action: {
					label: t('duplicates.show'),
					onClick: () => void openSection('duplicates'),
				},
			}),
		});
	}
	const imported = (added: number) =>
		finished(t('transfer.imported', { n: added }, added));
	const restored = (result: string) => finished(t('backup.restored'), result);
	// From what is not there any more then: a dialog, a message or a view
	async function openSection(to: Section) {
		// With changed input, the question takes the focus and returns it
		const dirty = unsaved();
		// The dialog holds the focus until it is gone
		await nextTick();
		show(() => {}, to);
		if (!dirty) void focus('h1');
	}
	// Back, forward, or the popup opening a section in this page
	function followHash() {
		const wanted = hashSection();
		if (wanted === section.value) return;
		// Until the change is allowed, the address says what shows. Keeping the
		// input after "back" can so leave an extra history entry.
		history.replaceState(
			null,
			'',
			section.value ? `#${section.value}` : location.pathname
		);
		show(() => {}, wanted, false);
	}
	window.addEventListener('hashchange', followHash);
	onUnmounted(() => window.removeEventListener('hashchange', followHash));

	function pick(item: Entry | Unreadable) {
		if (busy.value) return;
		if (item.id === editing.value?.id) {
			if (narrow.value) detailOpen.value = true;
			return;
		}
		void guard(
			unsaved(),
			() => {
				editing.value = undefined;
				selectedId.value = item.id;
				if (narrowNow.value) detailOpen.value = true;
			},
			rowOf(item.id)
		);
	}
	function closeDetail() {
		// The dialog returns the focus to its row
		reach(indexOf(shown.value?.id ?? ''));
		void guard(
			unsaved(),
			() => (detailOpen.value = false),
			rowOf(shown.value?.id ?? '')
		);
	}
	const isEditing = computed({
		get: () => !!editing.value,
		set: (value: boolean) => {
			const id = shown.value?.id ?? null;
			selectedId.value = id;
			if (value) neighbour = neighbourOf(id ?? '');
			editing.value = value ? (shown.value as Entry) : undefined;
			// Deleted meanwhile: the dialog must not move on to another entry
			if (
				!value &&
				detailOpen.value &&
				!stored.value.some((i) => i.id === id)
			) {
				detailOpen.value = false;
				void focus('h1');
			}
		},
	});

	async function saved(item: ReadableItem) {
		await load().catch(() => {});
		editing.value = undefined;
		selectedId.value = item.id;
		// It does not match the search any more
		if (searching.value && indexOf(item.id) < 0) {
			const next =
				neighbour && indexOf(neighbour) >= 0
					? neighbour
					: (list.value[0]?.id ?? '');
			selectedId.value = next;
			detailOpen.value = false;
			await focusRow(next);
		} else reach(indexOf(item.id));
	}
	async function created(item: ReadableItem) {
		await load().catch(() => {});
		// An import was started meanwhile: its view stays
		if (busy.value) return;
		setView(null);
		// Show where it went
		if (!list.value.some((i) => i.id === item.id)) {
			clear();
			kind.value = 'all';
			vaultId.value = null;
			trail.value = [];
		}
		selectedId.value = item.id;
		if (indexOf(item.id) < limit.value) return focusRow(item.id);
		// Its row stays out: every save would otherwise render the whole list.
		// The detail beside the list shows it; without one, or while it edits
		// another entry, a message says it.
		await focus('h1');
		if ((narrow.value || editing.value) && !gone)
			notify({
				title: t('entry.saved'),
				description: placeName(item as Entry),
				type: 'success',
			});
	}

	const open = (urls: string[]) => void openLinks(urls, 'tab', t);
	const confirmOpen = ref(false);

	// The dialogs which read the entries only exist while open
	const newDialog = ref(false);
	const newDirty = ref(false);
	function startNew() {
		if (busy.value) return;
		newDirty.value = false;
		newDialog.value = true;
	}
	function closeNew() {
		void guard(
			newDirty.value,
			() => (newDialog.value = false),
			'[data-new]'
		);
	}

	const folderDialog = ref(false);
	const editedFolder = ref<Folder>();
	async function leaveDrawer() {
		if (!drawer.value) return;
		drawer.value = false;
		// The dialog returns the focus to where it was opened from
		await focus('[data-menu]');
	}
	async function editFolder(target?: Folder) {
		editedFolder.value = target;
		await leaveDrawer();
		folderDialog.value = true;
	}

	const vaultDialog = ref(false);
	const deleteVaultDialog = ref(false);
	const editedVault = ref<Vault>();
	async function editVault(target?: Vault) {
		editedVault.value = target;
		await leaveDrawer();
		vaultDialog.value = true;
	}
	function vaultAction(action: string) {
		if (action === 'rename') return void editVault(vault.value);
		editedVault.value = vault.value;
		deleteVaultDialog.value = true;
	}

	const moveDialog = ref(false);
	const moving = ref<ReadableItem>();
	function askMove(item: ReadableItem) {
		moving.value = item;
		moveDialog.value = true;
	}

	const deleteDialog = ref(false);
	const deleting = ref<Item>();
	function askDelete(item: Item) {
		neighbour = neighbourOf(item.id);
		deleting.value = item;
		deleteDialog.value = true;
	}
	// Without an `id`: a vault
	async function deleted(id?: string, title?: string) {
		// What was opened while it was deleted stays, and keeps the focus
		const elsewhere = () =>
			!!editing.value ||
			newDialog.value ||
			(!!id && detailOpen.value && selectedId.value !== id);
		const next = id ? neighbour : undefined;
		if (!elsewhere()) {
			detailOpen.value = false;
			// Not the first entry: a second "delete" would take that one
			const chosen = selectedId.value;
			if (next !== undefined && (chosen === id || chosen === null))
				selectedId.value = next;
		}
		await load().catch(() => {});
		await nextTick();
		// Not left without the focus either, if what had it is gone
		if (!elsewhere() || document.activeElement === document.body)
			await (searching.value && next ? focusRow(next) : focus('h1'));
		if (id && title !== undefined && !gone)
			notifyTrashed(t, title, () => void undo(id));
	}
	async function undo(id: string) {
		try {
			await restore(id);
			await load();
			if (!editing.value && indexOf(id) >= 0) selectedId.value = id;
			await focusRow(id);
		} catch {
			if (!gone) notify({ title: t('settings.failed'), type: 'error' });
		}
	}

	// "Move" and "open trash" where the browser cloud is full. The dialogs
	// close on the way
	provide('toPage', (to: Section) => {
		void guard(
			unsaved() ||
				(newDialog.value && newDirty.value) ||
				folderDialog.value ||
				vaultDialog.value,
			() => {
				newDialog.value = folderDialog.value = false;
				moveDialog.value = vaultDialog.value = false;
				editing.value = undefined;
				show(() => {}, to);
				void focus('h1');
			},
			'h1'
		);
	});

	function folderAction(action: string) {
		if (action === 'open') {
			if (links.value.length < ASK_FROM) open(links.value);
			else confirmOpen.value = true;
		} else if (action === 'create') void editFolder();
		else if (action === 'rename') void editFolder(folder.value);
		else if (action === 'move') askMove(folder.value!);
		else askDelete(folder.value!);
	}
	// A moved folder has other parents
	watch(items, () => {
		if (folder.value)
			trail.value = folderPath(items.value, folder.value.id).map(
				(f) => f.id
			);
	});
</script>

<template>
	<div ref="root">
		<PageShell
			v-model:drawer="drawer"
			:saving-method="savingMethod"
			@lock="emit('lock')"
			@new="startNew"
		>
			<template #search>
				<SearchField
					v-model="query"
					as="div"
					:disabled="busy"
					:label="t('search.label')"
					:placeholder="t('search.placeholder')"
					:clear-label="t('search.empty')"
				/>
				<p role="status" class="sr-only">{{ counted }}</p>
			</template>
			<template #sidebar>
				<Sidebar
					v-model:filter="tagKeys"
					:busy="busy"
					:items="items"
					:unreadable="unreadable"
					:vaults="vaults"
					:current="current"
					:trashed="trashed"
					:tags="choices"
					:drag="drag"
					@kind="showKind"
					@vault="showVault"
					@folder="showFolder"
					@create-vault="editVault()"
					@create-folder="editFolder()"
					@settings="showSettings"
					@trash="showTrash"
					@tags="showTags"
					@transfer="showTransfer()"
				/>
				<!-- The drawer is modal: the one of the header is not heard -->
				<p v-if="drawer" role="status" class="sr-only">{{ counted }}</p>
			</template>

			<SettingsView
				v-if="section === 'settings'"
				:key="savingMethod"
				:saving-method="savingMethod"
				:entries="
					items.filter((i) => i.type !== 'folder').length +
					unreadable.length
				"
			/>
			<TrashView v-else-if="section === 'trash' && loaded" />
			<TagsView v-else-if="section === 'tags' && loaded" />
			<TransferView
				v-else-if="section === 'transfer' && loaded"
				v-model:busy="busy"
				:asked="asked"
				@imported="imported"
				@restored="restored"
				@duplicates="openSection('duplicates')"
			/>
			<DuplicatesView
				v-else-if="section === 'duplicates' && loaded"
				v-model:busy="busy"
			/>
			<section v-else :aria-label="t('page.list')">
				<div class="flex items-center gap-2.5 px-6 pt-5 pb-3">
					<h1
						tabindex="-1"
						class="min-w-0 truncate text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
					>
						{{ heading }}
					</h1>
					<span class="text-muted font-mono text-[13px]">
						{{ list.length }}
					</span>
					<span class="flex-1" />
					<FolderActions
						v-if="folder"
						:key="folder.id"
						class="shrink-0"
						:folder="folder"
						:links="links.length"
						@select="folderAction"
					/>
					<VaultActions
						v-else-if="vault"
						:key="vault.id"
						class="shrink-0"
						:vault="vault"
						@select="vaultAction"
					/>
				</div>

				<ActiveTags
					v-model="tagKeys"
					:choices="choices"
					:disabled="busy"
					class="px-6 pb-3"
					@cleared="focusSearch"
					@emptied="focus('h1')"
				/>

				<Alert v-if="failed" status="danger" class="mx-6">
					{{ t('start.error') }}
					<Button variant="link" @click="start">
						{{ t('start.retry') }}
					</Button>
				</Alert>
				<EmptyState
					v-else-if="loaded && stored.length === 0"
					:title="t('popup.emptyTitle')"
					:description="t('page.emptyText')"
					:heading-level="2"
					class="py-24"
				>
					<template #actions>
						<Button @click="showTransfer(askBookmarks())">
							{{ t('page.fromBrowser') }}
						</Button>
						<Button variant="outline" @click="startNew">
							{{ t('page.createEntry') }}
						</Button>
					</template>
				</EmptyState>
				<NothingFound
					v-else-if="loaded && searching && list.length === 0"
					:kind="kind"
					@clear="clearSearch"
				/>
				<p
					v-else-if="loaded && list.length === 0"
					class="text-muted px-6 py-12 text-center"
				>
					{{ t('page.emptyList') }}
				</p>
				<ul v-else class="flex flex-col gap-0.5 px-3 pb-4">
					<EntryRow
						v-for="item in list.slice(0, limit)"
						:key="item.id"
						:item="item"
						:items="items"
						:drag="drag"
						:selected="
							(!narrow || detailOpen) && selected?.id === item.id
						"
						:sub="
							item.type === 'bookmark'
								? shortUrl(item.url)
								: item.type === 'note'
									? previewOf(item)
									: undefined
						"
						@pick="pick(item)"
					>
						<template v-if="placeName(item)" #end>
							<span
								class="text-muted mr-2 max-w-[40%] truncate text-xs font-normal"
								:class="!searching && 'max-[760px]:hidden'"
							>
								{{ placeName(item) }}
							</span>
						</template>
					</EntryRow>
				</ul>
				<div v-if="list.length > limit" class="px-6 pb-4">
					<Button variant="soft" size="sm" @click="showMore">
						{{ t('search.more', { n: list.length - limit }) }}
					</Button>
				</div>
			</section>

			<template #aside>
				<aside
					v-if="!narrow && !section"
					:aria-label="t('entry.entry')"
					class="border-line w-[432px] shrink-0 overflow-y-auto border-l p-6"
				>
					<EntryDetail
						v-if="shown"
						:key="shown.id"
						v-model:editing="isEditing"
						v-model:busy="busy"
						v-model:dirty="editDirty"
						:item="shown"
						:vault="vaultName(shown.vaultId)"
						:folder="folderName(shown.parentId)"
						@open="open([$event])"
						@move="askMove(shown as Entry)"
						@delete="askDelete(shown)"
						@saved="saved"
					/>
				</aside>
			</template>
		</PageShell>

		<Dialog
			v-if="narrow"
			:open="detailOpen"
			:close-on-escape="!busy"
			:close-on-interact-outside="!busy && !editing"
			@update:open="!$event && closeDetail()"
		>
			<DialogContent
				:title="t('entry.entry')"
				:close-label="t('common.close')"
				:closable="!busy"
				size="lg"
			>
				<EntryDetail
					v-if="shown"
					:key="shown.id"
					v-model:editing="isEditing"
					v-model:busy="busy"
					v-model:dirty="editDirty"
					:item="shown"
					:vault="vaultName(shown.vaultId)"
					:folder="folderName(shown.parentId)"
					@open="open([$event])"
					@move="askMove(shown as Entry)"
					@delete="askDelete(shown)"
					@saved="saved"
				/>
			</DialogContent>
		</Dialog>

		<NewEntryDialog
			v-if="newDialog"
			v-model:open="newDialog"
			v-model:dirty="newDirty"
			:type="!folder && kind === 'note' ? 'note' : 'bookmark'"
			:place="newPlace"
			@saved="created"
			@close="closeNew"
		/>
		<FolderDialog
			v-if="folderDialog"
			v-model:open="folderDialog"
			:folder="editedFolder"
			:place="newPlace"
		/>
		<VaultDialog
			v-if="vaultDialog"
			v-model:open="vaultDialog"
			:vault="editedVault"
		/>
		<DeleteVaultDialog
			v-if="editedVault && deleteVaultDialog"
			v-model:open="deleteVaultDialog"
			:vault="editedVault"
			@deleted="deleted"
		/>
		<MoveDialog
			v-if="moving && moveDialog"
			v-model:open="moveDialog"
			:item="moving"
		/>
		<DeleteDialog
			v-if="deleting && deleteDialog"
			:key="deleting.id"
			v-model:open="deleteDialog"
			:item="deleting"
			@deleted="deleted"
			@open-trash="openSection('trash')"
		/>
		<OpenDialog
			v-model:open="confirmOpen"
			:count="links.length"
			@confirm="open(links)"
		/>
		<DiscardDialog v-model:open="asking" @discard="discard" />
		<Toaster :toaster="toaster" :close-label="t('common.close')" />
	</div>
</template>
