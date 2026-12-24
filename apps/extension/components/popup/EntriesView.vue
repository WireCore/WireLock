<script lang="ts" setup>
	import {
		computed,
		nextTick,
		onMounted,
		onUnmounted,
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
		FilePlus,
		FolderPlus,
		Info,
		Lock,
		Settings,
	} from '@lucide/vue';
	import {
		Alert,
		Button,
		IconButton,
		Menu,
		Toaster,
	} from '@wirecore/wirelayer-vue';
	import EntryTile from '@@/components/EntryTile.vue';
	import FolderDialog from '@@/components/FolderDialog.vue';
	import DeleteDialog from '@@/components/DeleteDialog.vue';
	import OpenMenu from '@@/components/OpenMenu.vue';
	import OpenDialog from '@@/components/OpenDialog.vue';
	import EntryView from '@@/components/popup/EntryView.vue';
	import NoteView from '@@/components/popup/NoteView.vue';
	import SaveView from '@@/components/popup/SaveView.vue';
	import SettingsView from '@@/components/SettingsView.vue';
	import { useItems } from '@@/composables/useItems';
	import { copyText } from '@@/utils/clipboard';
	import { vFocus } from '@@/utils/focus';
	import { openPage } from '@@/utils/pages';
	import { ASK_FROM, openLinks } from '@@/utils/links';
	import { notify, toast, toaster } from '@@/utils/toast';
	import {
		canMove,
		childrenOf,
		domainOf,
		folderLabel,
		folderPath,
		folderUrls,
		previewOf,
		shortUrl,
		titleOf,
	} from '@@/utils/items';
	import type {
		Bookmark,
		Folder,
		Item,
		Note,
		SavingMethod,
	} from '@@/types/items';

	defineProps<{ savingMethod: SavingMethod }>();
	const emit = defineEmits<{ lock: [] }>();

	const { t } = useI18n();
	const { items, load, save } = useItems();

	type View =
		| { name: 'list' | 'settings' }
		| { name: 'entry'; item: Bookmark; editing: boolean }
		| { name: 'note'; item?: Note }
		| { name: 'save'; preset: { title: string; url: string } };
	const view = ref<View>({ name: 'list' });
	const showList = () => (view.value = { name: 'list' });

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
		show(folder.value?.parentId ?? null);
	}

	const rows = computed(() => childrenOf(items.value, folderId.value));
	const links = computed(() =>
		folderId.value ? folderUrls(items.value, folderId.value) : []
	);
	const folderName = (id: string | null) =>
		folderLabel(items.value, id) || t('entry.noFolder');

	const loaded = ref(false);
	const failed = ref(false);
	// The page in front of the popup, if it can be saved
	const current = ref<{ title: string; url: string }>();

	async function start() {
		failed.value = false;
		try {
			await load();
			loaded.value = true;
		} catch {
			failed.value = true;
		}
	}

	async function findCurrentPage() {
		const [tab] = await browser.tabs.query({
			active: true,
			currentWindow: true,
		});
		const url = tab?.url;
		if (
			!url ||
			/^(chrome:\/\/newtab|about:(newtab|blank))/.test(url) ||
			// The full page itself
			url.startsWith(browser.runtime.getURL('/app.html'))
		)
			return;
		current.value = { title: tab.title ?? url, url };
	}

	onMounted(() => {
		void start();
		void findCurrentPage().catch(() => {});
	});
	// The toasts name entries and folders; none may follow after locking
	let gone = false;
	onUnmounted(() => {
		gone = true;
		// Not `dismiss`: without its Toaster a toast would stay in the store,
		// and with it the entry of its action
		toaster.remove();
	});

	const savePage = () =>
		current.value && (view.value = { name: 'save', preset: current.value });

	// What was opened or saved; on the way back the focus returns to its row
	let left = '';
	const root = useTemplateRef<HTMLElement>('root');
	watch([() => view.value.name, folderId], async ([name], [, before]) => {
		if (name !== 'list') return;
		// Into a folder: its back button takes the focus
		if (folderId.value && folderId.value !== before && !left) return;
		const id = left;
		left = '';
		await nextTick();
		const row = id
			? root.value?.querySelector<HTMLElement>(
					`[data-row="${CSS.escape(id)}"]`
				)
			: null;
		(row ?? root.value?.querySelector('h1'))?.focus();
	});

	function showItem(item: Item, editing = false) {
		left = item.type === 'folder' ? '' : item.id;
		if (item.type === 'folder') show(item.id);
		else if (item.type === 'note') view.value = { name: 'note', item };
		else view.value = { name: 'entry', item, editing };
	}

	// As stored now; another window may have changed or deleted it
	const latest = <T extends Item>(item: T) =>
		(items.value.find((i) => i.id === item.id) as T | undefined) ?? item;

	// Also when editing ends: the entry may be gone by then
	const editing = () => view.value.name === 'entry' && view.value.editing;
	watch([items, editing], () => {
		const shown = view.value;
		if (
			shown.name === 'entry' &&
			!shown.editing &&
			!items.value.some((i) => i.id === shown.item.id)
		)
			showList();
	});

	// A toast would cover the fields of the view which opens
	watch(
		() => view.value.name,
		() => toast.dismiss()
	);

	async function saved(item: Item) {
		await load().catch(() => {});
		const stored = latest(item);
		left = stored.id;
		if (view.value.name === 'entry')
			view.value = {
				name: 'entry',
				item: stored as Bookmark,
				editing: false,
			};
		else showList();
		// After the watcher which closes toasts
		await nextTick();
		if (gone) return;
		notify({
			title: t('entry.saved'),
			description: folderName(stored.parentId),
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
	const copyLink = (url: string) =>
		copyText(url, t('entry.linkCopied'), t('entry.copyFailed'));

	const confirmOpen = ref(false);

	const folderDialog = ref(false);
	const editedFolder = ref<Folder>();
	const newParent = ref<string | null>(null);
	function editFolder(target?: Folder) {
		editedFolder.value = target;
		newParent.value = folderId.value;
		folderDialog.value = true;
	}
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
		deleting.value = item;
		deleteDialog.value = true;
	}
	async function deleted() {
		await load().catch(() => {});
		left = '';
		showList();
	}

	// Drag and drop; by keyboard the folder field of the forms does the same
	const dragging = ref<string | null>(null);
	const dropTarget = ref<string | null>(null);

	function dragStart(event: DragEvent, id: string) {
		dragging.value = id;
		if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
	}
	function dragEnd() {
		dragging.value = dropTarget.value = null;
	}
	function dragOver(event: DragEvent, target: string | null) {
		if (!dragging.value || !canMove(items.value, dragging.value, target))
			return;
		event.preventDefault();
		dropTarget.value = target ?? '';
	}
	async function drop(event: DragEvent, target: string | null) {
		event.preventDefault();
		const item = items.value.find((i) => i.id === dragging.value);
		dragEnd();
		if (!item || item.parentId === target) return;
		if (!canMove(items.value, item.id, target)) return;
		try {
			await save({ ...item, parentId: target });
		} catch (error) {
			const cycle = error instanceof Error && error.message === 'CYCLE';
			notify({
				title: t(cycle ? 'folder.cycle' : 'entry.saveFailed'),
				type: 'error',
			});
		}
	}
</script>

<template>
	<div ref="root" class="flex h-full min-h-0 flex-col">
		<template v-if="view.name === 'settings'">
			<div class="overflow-y-auto p-6">
				<SettingsView :saving-method="savingMethod" @close="showList" />
			</div>
		</template>

		<EntryView
			v-else-if="view.name === 'entry'"
			v-model:editing="view.editing"
			:item="latest(view.item)"
			:folder="folderName(latest(view.item).parentId)"
			@back="showList"
			@open="open([latest(view.item).url])"
			@delete="askDelete(latest(view.item))"
			@saved="saved"
		/>

		<NoteView
			v-else-if="view.name === 'note'"
			:item="view.item && latest(view.item)"
			:parent-id="folderId"
			@back="showList"
			@delete="askDelete(latest(view.item!))"
			@saved="saved"
		/>

		<SaveView
			v-else-if="view.name === 'save'"
			:preset="view.preset"
			:parent-id="folderId"
			@back="showList"
			@saved="saved"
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
						'bg-line': dropTarget === (folder.parentId ?? ''),
					}"
					@click="goUp"
					@dragover="dragOver($event, folder.parentId)"
					@dragleave="dropTarget = null"
					@drop="drop($event, folder.parentId)"
				/>
				<div class="flex min-w-0 flex-1 flex-col">
					<h1
						tabindex="-1"
						class="truncate text-[15px] font-semibold"
					>
						{{ folder.name }}
					</h1>
					<span
						v-if="path.length > 1"
						class="text-muted truncate text-xs"
					>
						{{ folderLabel(items, folder.parentId) }}
					</span>
				</div>
				<Menu :items="folderActions" @select="folderAction">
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
				<h1 tabindex="-1" class="flex-1 text-[15px] font-bold">
					{{ t('appName') }}
				</h1>
				<IconButton
					:icon="FilePlus"
					:label="t('popup.newNote')"
					variant="text"
					size="sm"
					@click="view = { name: 'note' }"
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
					@click="view = { name: 'settings' }"
				/>
			</header>

			<div
				v-if="!folder && current && items.length > 0"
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
					@click="savePage"
				>
					{{ t('popup.savePage') }}
				</Button>
			</div>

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
					v-else-if="loaded && !folder && items.length === 0"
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
							@click="savePage"
						>
							{{ t('popup.saveThisPage') }}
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

				<template v-else-if="loaded">
					<p
						v-if="rows.length === 0"
						class="text-muted px-4 py-12 text-center"
					>
						{{ t('popup.emptyFolder') }}
					</p>
					<ul>
						<li
							v-for="item in rows"
							:key="item.id"
							class="rounded-[10px]"
							:class="{
								'opacity-40': dragging === item.id,
								'bg-line': dropTarget === item.id,
							}"
							draggable="true"
							@dragstart="dragStart($event, item.id)"
							@dragend="dragEnd"
							v-on="
								item.type === 'folder'
									? {
											dragover: (e: DragEvent) =>
												dragOver(e, item.id),
											dragleave: () =>
												(dropTarget = null),
											drop: (e: DragEvent) =>
												drop(e, item.id),
										}
									: {}
							"
						>
							<OpenMenu
								:urls="
									item.type === 'folder'
										? folderUrls(items, item.id)
										: item.type === 'bookmark'
											? [item.url]
											: []
								"
							>
								<div
									class="flex min-h-[52px] items-center gap-1 pr-0.5 pl-1.5"
								>
									<button
										type="button"
										:data-row="item.id"
										class="focus-visible:outline-fg flex h-[52px] min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-[10px] text-left focus-visible:outline-2"
										@click="
											item.type === 'bookmark'
												? open([item.url])
												: showItem(item)
										"
									>
										<EntryTile :item="item" />
										<span
											class="flex min-w-0 flex-1 flex-col"
										>
											<span
												class="truncate font-semibold"
											>
												{{ titleOf(item) }}
											</span>
											<span
												v-if="item.type !== 'folder'"
												class="text-muted truncate text-xs"
											>
												{{
													item.type === 'bookmark'
														? domainOf(item.url)
														: previewOf(item)
												}}
											</span>
										</span>
										<template v-if="item.type === 'folder'">
											<span
												class="text-muted font-mono text-[11px]"
											>
												{{
													childrenOf(items, item.id)
														.length
												}}
											</span>
											<ChevronRight
												class="text-muted mr-2 size-3.5"
												aria-hidden="true"
											/>
										</template>
									</button>
									<template v-if="item.type === 'bookmark'">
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
								</div>
							</OpenMenu>
						</li>
					</ul>
					<Button
						v-if="!folder"
						variant="text"
						size="sm"
						class="mt-1 self-start"
						:leading-icon="FolderPlus"
						@click="editFolder()"
					>
						{{ t('folder.new') }}
					</Button>
				</template>
			</main>

			<footer class="border-line flex shrink-0 border-t p-2.5">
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
					{{ t('popup.openAll', { n: links.length }, links.length) }}
				</Button>
				<Button
					v-else
					variant="text"
					size="sm"
					class="flex-1"
					:leading-icon="ExternalLink"
					@click="openPage()"
				>
					{{ t('page.open') }}
				</Button>
			</footer>
		</template>

		<FolderDialog
			v-model:open="folderDialog"
			:folder="editedFolder"
			:parent-id="newParent"
		/>
		<DeleteDialog
			v-if="deleting"
			:key="deleting.id"
			v-model:open="deleteDialog"
			:item="deleting"
			@deleted="deleted"
		/>
		<OpenDialog
			v-model:open="confirmOpen"
			:count="links.length"
			@confirm="open(links)"
		/>
		<Toaster :toaster="toaster" :close-label="t('common.close')" />
	</div>
</template>
