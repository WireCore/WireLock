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
		Dialog,
		DialogContent,
		SearchField,
		Toaster,
	} from '@wirecore/wirelayer-vue';
	import ConflictsView from '@@/components/page/ConflictsView.vue';
	import DiscardDialog from '@@/components/page/DiscardDialog.vue';
	import DuplicatesView from '@@/components/page/DuplicatesView.vue';
	import OpenDialog from '@@/components/OpenDialog.vue';
	import EntryList from '@@/components/page/EntryList.vue';
	import EntryDetail from '@@/components/page/EntryDetail.vue';
	import PageDialogs from '@@/components/page/PageDialogs.vue';
	import PageShell from '@@/components/page/PageShell.vue';
	import SettingsView from '@@/components/page/SettingsView.vue';
	import TagsView from '@@/components/page/TagsView.vue';
	import TransferView from '@@/components/page/TransferView.vue';
	import TrashView from '@@/components/page/TrashView.vue';
	import ExposedView from '@@/components/page/ExposedView.vue';
	import InvitesView from '@@/components/page/InvitesView.vue';
	import KeysView from '@@/components/page/KeysView.vue';
	import LinksView from '@@/components/page/LinksView.vue';
	import OrgView from '@@/components/page/OrgView.vue';
	import JoinDialog from '@@/components/page/org/JoinDialog.vue';
	import SignInDialog from '@@/components/page/server/SignInDialog.vue';
	import Sidebar from '@@/components/page/Sidebar.vue';
	import { useChosenEntry } from '@@/composables/useChosenEntry';
	import { useDragMove } from '@@/composables/useDragMove';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { usePageDialogs } from '@@/composables/usePageDialogs';
	import { usePageNavigation } from '@@/composables/usePageNavigation';
	import {
		hashSection,
		usePageView,
		type Entry,
		type Section,
	} from '@@/composables/usePageView';
	import { useAnnounced } from '@@/composables/useSearch';
	import { useServer } from '@@/composables/useServer';
	import { useUnsaved } from '@@/composables/useUnsaved';
	import { askBookmarks } from '@@/utils/browserBookmarks';
	import { ASK_FROM, openLinks } from '@@/utils/links';
	import { report } from '@@/utils/report';
	import { vNoSpellcheck } from '@@/utils/spellcheck';
	import {
		notify,
		notifyMoved,
		notifyTrashed,
		toaster,
	} from '@@/utils/toast';
	import { trashRoots } from '@@/utils/trash';
	import { duplicateGroups } from '@@/utils/url';
	import { readable, unreadableOf } from '@@/utils/items';
	import type {
		Item,
		ReadableItem,
		SavingMethod,
		Unreadable,
	} from '@@/types/items';

	const props = defineProps<{ savingMethod: SavingMethod }>();
	const emit = defineEmits<{ lock: [] }>();

	const { t } = useI18n();
	const {
		items: stored,
		writableItems,
		trash,
		tags,
		vaults,
		closedVaults,
		load,
		restore,
	} = useItems();
	const sharedIds = computed(() =>
		vaults.value.filter((v) => v.shared).map(({ id }) => id)
	);
	const trashed = computed(() => trashRoots(trash.value).length);
	const items = computed(() => readable(stored.value));
	const unreadable = computed(() => unreadableOf(stored.value));
	const drag = useDragMove(items, (item, to) => askMove(item, to));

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

	const view = usePageView(items, unreadable, tags, vaults);
	const {
		section,
		kind,
		vaultId,
		trail,
		folder,
		vault,
		query,
		tagKeys,
		choices,
		searching,
		clear,
		limit,
		more,
		reach,
		list,
		links,
		folderName,
		vaultName,
		placeName,
		newPlace,
		current,
		setView,
	} = view;

	const {
		selectedId,
		selected,
		shown,
		editing,
		narrow,
		narrowNow,
		detailOpen,
		indexOf,
	} = useChosenEntry(stored, view, focusRow);
	const busy = ref(false);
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

	const dialogs = usePageDialogs(drawer, focus);
	const {
		newDialog,
		newDirty,
		folderDialog,
		editFolder,
		vaultDialog,
		editVault,
		askDeleteVault,
		shareVault,
		moveDialog,
		askMove,
		deleteDialog,
		deleting,
	} = dialogs;

	const editDirty = ref(false);
	watch(editing, () => (editDirty.value = false));
	const unsaved = () => !!editing.value && editDirty.value;
	const { asking, guard, discard } = useUnsaved(
		drawer,
		() => unsaved() || (newDialog.value && newDirty.value),
		focus
	);

	const {
		state: serverState,
		status,
		login,
		start: startServer,
	} = useServer();
	const signInOpen = ref(false);
	// From the notice, whose button is gone afterwards, or from the popup
	async function askToSignIn() {
		await startServer();
		if (
			props.savingMethod === 'server' &&
			serverState.value === 'signedOut'
		)
			signInOpen.value = true;
	}
	watch(signInOpen, async (open) => {
		if (open) return;
		await nextTick();
		if (
			!document.activeElement?.isConnected ||
			document.activeElement === document.body
		)
			await focus('h1');
	});

	// Only a server has them, and invitations only one with its own accounts
	watch(
		[section, () => props.savingMethod, () => login.value?.cloud],
		([now, method, cloud]) => {
			if (now === 'invites' && (cloud || method !== 'server'))
				setView('settings', false);
			if (method === 'server') return;
			if (['conflicts', 'org', 'keys', 'exposed'].includes(now ?? ''))
				setView(null, false);
		},
		{ immediate: true }
	);

	const { orgs, warnings, start: startOrgs, takeCode } = useOrg();
	const helpWanted = computed(() =>
		orgs.value.reduce((n, org) => n + (org.recoveryRequests ?? 0), 0)
	);
	// Typed at the sign-up, before there was a vault
	const joinCode = ref<string>();
	onMounted(async () => {
		await startOrgs().catch(report);
		await offerCode();
	});
	const offerCode = async () => {
		joinCode.value ??= (await takeCode().catch(report)) ?? undefined;
	};
	// If the server did not answer before
	watch(() => status.value.syncedAt, offerCode);

	function leave(next: () => void) {
		if (busy.value) return;
		void guard(
			unsaved(),
			() => {
				editing.value = undefined;
				selectedId.value = null;
				detailOpen.value = drawer.value = false;
				next();
			},
			'h1'
		);
	}
	const { show, showKind, showVault, showFolder, asked, showTransfer } =
		usePageNavigation(
			items,
			view,
			leave,
			() => void askToSignIn().catch(report)
		);

	async function finished(title: string, description?: string) {
		showKind('all');
		await focus('h1');
		if (gone) return;
		const n = duplicateGroups(
			readable(writableItems.value),
			sharedIds.value
		).length;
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
	// In its vault, from another view
	function showEntry({ id, vaultId: place }: Entry, edit = false) {
		show(() => {
			clear();
			kind.value = 'all';
			vaultId.value = place;
			trail.value = [];
			selectedId.value = id;
			if (narrowNow.value) detailOpen.value = true;
			if (edit) isEditing.value = true;
			else void focusRow(id);
		});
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

	// Whether the user has gone on since: to another section or place, to a search,
	// to another entry or a new one. `closes`: it was deleted, so if it is what shows, that
	// ends by itself.
	function watchUser(closes?: string | null) {
		const place = current.value;
		const seen = () => [
			section.value,
			query.value,
			tagKeys.value.join('\n'),
			selectedId.value,
			editing.value,
			newDialog.value,
		];
		const before = seen();
		return () =>
			// "Back" or the popup: the page hears of the new address a little later
			hashSection() !== section.value ||
			(current.value !== place && place !== closes) ||
			seen().some((value, i) => value !== before.at(i));
	}

	async function saved(item: ReadableItem) {
		// It is in the list already. What the user does while that is read again
		// has to stay.
		void load().catch(() => {});
		const before = editing.value;
		editing.value = undefined;
		selectedId.value = item.id;
		if (before && before.id !== item.id) {
			// Without the old one here, nothing moves: it is a copy
			if (items.value.some((i) => i.id === before.id)) notifyMoved(t);
			else
				notify({
					title: t('entry.saved'),
					description: placeName(item as Entry),
					type: 'success',
				});
		}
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
		const hasGoneOn = watchUser();
		await load().catch(() => {});
		// Or started an import: that view stays
		if (busy.value || hasGoneOn()) return;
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

	// Out of or into a vault of an organisation: the copy shows, and the entry goes
	// once the server has it
	async function moved(id: string) {
		if (!editing.value) selectedId.value = id;
		await load().catch(() => {});
		await focus('h1');
		if (!gone) notifyMoved(t);
	}

	const open = (urls: string[]) => void openLinks(urls, 'tab', t);
	const confirmOpen = ref(false);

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

	function vaultAction(action: string) {
		if (action === 'rename') return void editVault(vault.value);
		if (action === 'share') return shareVault(vault.value);
		askDeleteVault(vault.value);
	}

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
		// A vault has no `id` here
		const hasGoneOn = watchUser(id ?? current.value);
		await load().catch(() => {});
		await nextTick();
		// Not left without the focus either, if what had it is gone
		if (
			(!elsewhere() && !hasGoneOn()) ||
			document.activeElement === document.body
		)
			await (searching.value && next ? focusRow(next) : focus('h1'));
		if (id && title !== undefined && !gone)
			notifyTrashed(t, title, () => void undo(id));
	}
	async function undo(id: string) {
		try {
			const hasGoneOn = watchUser();
			await restore(id);
			await load();
			await nextTick();
			const stays = !hasGoneOn();
			if (stays && !editing.value && indexOf(id) >= 0)
				selectedId.value = id;
			if (stays || document.activeElement === document.body)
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
</script>

<template>
	<div ref="root">
		<PageShell
			v-model:drawer="drawer"
			:saving-method="savingMethod"
			:settings="section === 'settings'"
			:choosing="section === 'conflicts'"
			:checking="section === 'keys'"
			:links="section === 'links'"
			@lock="emit('lock')"
			@new="startNew"
			@sign-in="askToSignIn"
			@settings="openSection('settings')"
			@conflicts="openSection('conflicts')"
			@keys="openSection('keys')"
			@delete-vault="dialogs.askDeleteVault"
			@left="focus('h1')"
		>
			<template #search>
				<SearchField
					v-model="query"
					v-no-spellcheck
					autocomplete="off"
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
					:has-org="
						savingMethod === 'server' &&
						(orgs.length > 0 || warnings.length > 0)
					"
					:to-check="warnings.length"
					:locked="closedVaults.length"
					:asking="helpWanted"
					@kind="showKind"
					@vault="showVault"
					@folder="showFolder"
					@create-vault="editVault()"
					@create-folder="editFolder()"
					@settings="show(() => {}, 'settings')"
					@trash="show(() => {}, 'trash')"
					@tags="show(() => {}, 'tags')"
					@transfer="showTransfer()"
					@links="show(() => {}, 'links')"
					@org="show(() => {}, 'org')"
					@keys="show(() => {}, 'keys')"
				/>
				<!-- The drawer is modal: the one of the header is not heard -->
				<p v-if="drawer" role="status" class="sr-only">{{ counted }}</p>
			</template>

			<SettingsView
				v-if="section === 'settings'"
				:key="savingMethod"
				:saving-method="savingMethod"
				:entries="
					stored.filter(
						(i) =>
							i.type !== 'folder' &&
							!sharedIds.includes(i.vaultId)
					).length
				"
				@sign-in="askToSignIn"
				@invites="openSection('invites')"
				@org="openSection('org')"
			/>
			<InvitesView
				v-else-if="section === 'invites'"
				@leave="openSection('settings')"
			/>
			<ConflictsView
				v-else-if="section === 'conflicts'"
				@leave="openSection(null)"
			/>
			<OrgView v-else-if="section === 'org'" />
			<KeysView v-else-if="section === 'keys'" />
			<ExposedView
				v-else-if="section === 'exposed' && loaded"
				@show="showEntry"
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
			<LinksView
				v-else-if="section === 'links' && loaded"
				@edit="showEntry($event, true)"
				@delete="askDelete"
			/>
			<EntryList
				v-else
				:view="view"
				:drag="drag"
				:selected-id="!narrow || detailOpen ? selected?.id : undefined"
				:loaded="loaded"
				:failed="failed"
				:empty="stored.length === 0"
				:busy="busy"
				@pick="pick"
				@more="showMore"
				@new="startNew"
				@import="showTransfer(askBookmarks())"
				@retry="start"
				@folder-action="folderAction"
				@vault-action="vaultAction"
				@clear-search="clearSearch"
				@focus-search="focusSearch"
				@focus-heading="focus('h1')"
			/>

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

		<PageDialogs
			:dialogs="dialogs"
			:type="!folder && kind === 'note' ? 'note' : 'bookmark'"
			:place="newPlace"
			@created="created"
			@close-new="closeNew"
			@deleted="deleted"
			@open-trash="openSection('trash')"
			@moved="moved"
		/>
		<OpenDialog
			v-model:open="confirmOpen"
			:count="links.length"
			@confirm="open(links)"
		/>
		<SignInDialog v-if="signInOpen" v-model:open="signInOpen" />
		<JoinDialog
			v-if="joinCode"
			:code="joinCode"
			open
			@update:open="!$event && (joinCode = undefined)"
			@joined="openSection('org')"
		/>
		<DiscardDialog v-model:open="asking" @discard="discard" />
		<Toaster :toaster="toaster" :close-label="t('common.close')" />
	</div>
</template>
